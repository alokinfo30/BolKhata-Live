export interface DetectedOperationalCommand {
  toolName:
    | 'get_sales_and_orders_report'
    | 'manage_delivery_status'
    | 'register_customer_complaint'
    | 'create_receipt_and_notify_store';
  args: Record<string, unknown>;
}

const REPORT_KEYWORDS = [
  /sales?\s*(ka|ki)?\s*(summary|report|hisab|batao|bata)/i,
  /(aaj|kal|today|yesterday|hafta|hafte|week|7\s*days?|30\s*days?|mahina|month).*(sales?|orders?|report|summary|collection|bikri|hisab)/i,
  /(orders?|collections?)\s*(ka|ki)?\s*(report|summary)/i,
  /generate.*(sales?|orders?|collections?).*(report|summary)/i,
  /(आज|कल).*(सेल्स|बिक्री|ऑर्डर|ऑर्डर्स|रिपोर्ट|समरी|विवरण|उधार)/u,
  /(सेल्स|ऑर्डर्स|ऑर्डर).*(समरी|रिपोर्ट)/u,
  /(આજના|વેચાણ|હિસાબ)/u,
  /(विक्रीचा|ऑर्डर्सचा|रिपोर्ट)/u,
  /(ਅੱਜ\s*ਦੀ\s*ਵਿਕਰੀ|ਰਿਪੋਰਟ)/u,
];

const DELIVERY_KEYWORDS = [
  /delivery/i,
  /डिलीवरी/u,
  /डिलिव्हरी/u,
  /डिलेवरी/u,
  /டெலிவரி/u,
];

const COMPLAINT_KEYWORDS = [
  /complaint/i,
  /shikayat/i,
  /शिकायत/u,
  /कंप्लेंट/u,
  /तक्रार/u,
  /புகாரை|புகார்/u,
  /ફરિયાદ/u,
  /ਸ਼ਿਕਾਇਤ/u,
];

const RECEIPT_NOTIFY_KEYWORDS = [
  /(parchi|receipt|रसीद|पर्ची)/iu,
  /(sabhi|all|every|सभी|हर)\s*(stores?|traders?|customers?|दुकान)/iu,
  /balance\s*notification/i,
  /notify\s*(all|every|store|trader)/i,
];

function detectReportPeriod(text: string): string {
  const lower = text.toLowerCase();
  if (/yesterday|\bkal\b|कल|काल|ગઈકાલ/iu.test(text)) return 'yesterday';
  if (/7\s*days?|last\s*week|this\s*week|hafta|hafte|weekly|हफ्ते|सप्ताह/iu.test(lower)) {
    return 'last_7_days';
  }
  if (/30\s*days?|last\s*month|this\s*month|mahina|monthly|महीने/iu.test(lower)) {
    return 'last_30_days';
  }
  if (/all\s*time|poora\s*hisab|total\s*history/i.test(lower)) {
    return 'all';
  }
  return 'today';
}

function detectDeliveryStatus(text: string): 'PENDING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED' {
  if (/delivered|complete|ho\s*gayi|pahunch|पहुंच|हो\s*गई|डिलीवर\s*हो/iu.test(text)) {
    return 'DELIVERED';
  }
  if (/out\s*for\s*delivery|dispatch|nikal|रवाना|भेज\s*दी/iu.test(text)) {
    return 'OUT_FOR_DELIVERY';
  }
  if (/cancel|radd|कैंसल|रद्द/iu.test(text)) {
    return 'CANCELLED';
  }
  return 'PENDING';
}

function extractPartyName(
  text: string,
  knownCustomerNames: string[],
  fallbackName?: string
): string {
  const lower = text.toLowerCase();

  // 1. Direct match against known customer list
  for (const name of knownCustomerNames) {
    const norm = name.trim().toLowerCase();
    if (norm.length >= 3 && lower.includes(norm)) {
      return name;
    }
    const firstWord = norm.split(/\s+/)[0];
    if (firstWord && firstWord.length >= 4 && lower.includes(firstWord)) {
      return name;
    }
  }

  // 2. Common Hindi/Marathi transliterations of seeded/common names
  if (/शर्मा|sharma/iu.test(text)) {
    const found = knownCustomerNames.find((n) => n.toLowerCase().includes('sharma'));
    return found || 'Sharma General Store';
  }
  if (/वर्मा|verma/iu.test(text)) {
    const found = knownCustomerNames.find((n) => n.toLowerCase().includes('verma'));
    return found || 'Verma Traders';
  }
  if (/राहुल|rahul/iu.test(text)) {
    return 'Rahul';
  }
  if (/अमित|amit/iu.test(text)) {
    return 'Amit';
  }

  // 3. Pattern: "<Name> ki/ka/ke delivery" or "<Name> naam ka"
  const naamMatch = text.match(/([A-Za-z][A-Za-z\s]{1,28}?)\s+(?:naam\s+ka|name\s+is)/i);
  if (naamMatch?.[1]) {
    return naamMatch[1].trim();
  }

  const possessiveMatch = text.match(
    /^([A-Za-z][A-Za-z\s]{1,28}?)\s+(?:ki|ka|ke|chi|'s)\s+(?:delivery|complaint|shikayat|parchi|receipt)/i
  );
  if (possessiveMatch?.[1]) {
    const candidate = possessiveMatch[1].trim();
    if (!/^(is|this|ek|a|one|kisi|current|customer|kisi ek)$/i.test(candidate)) {
      return candidate;
    }
  }

  return fallbackName || '';
}

function detectComplaintCategory(text: string): string {
  if (/damage|kharab|खराब|फटी|torn|quality|bad|sada/iu.test(text)) return 'QUALITY';
  if (/kam|short|missing|कम|ghat|shortage/iu.test(text)) return 'QUANTITY_SHORTAGE';
  if (/late|delay|deri|देरी|delivery/iu.test(text)) return 'DELIVERY_DELAY';
  if (/bill|rate|price|overcharge|zyada|बिल/iu.test(text)) return 'BILLING';
  return 'OTHER';
}

/**
 * Recognizes multilingual operational commands across Hindi, Hinglish, English, Marathi,
 * Gujarati, Tamil, and Punjabi so they can be executed reliably even if a remote WebSocket
 * server is running an older build without the newer Gemini Live tool declarations.
 */
export function detectOperationalCommand(
  rawText: string,
  knownCustomerNames: string[] = [],
  lastCustomerName?: string
): DetectedOperationalCommand | null {
  const text = rawText.trim();
  if (!text || text.length < 4) return null;

  // 1. Sales & Orders Reports
  if (REPORT_KEYWORDS.some((re) => re.test(text))) {
    return {
      toolName: 'get_sales_and_orders_report',
      args: { period: detectReportPeriod(text) },
    };
  }

  // 2. Customer Complaints
  if (COMPLAINT_KEYWORDS.some((re) => re.test(text))) {
    const customerName = extractPartyName(text, knownCustomerNames, lastCustomerName);
    const category = detectComplaintCategory(text);
    const severity = /urgent|high|bahut|खराब|damaged|torn/iu.test(text) ? 'HIGH' : 'MEDIUM';
    return {
      toolName: 'register_customer_complaint',
      args: {
        customer_name: customerName || undefined,
        description: text.slice(0, 480),
        category,
        severity,
      },
    };
  }

  // 3. Delivery Status Tracking
  if (DELIVERY_KEYWORDS.some((re) => re.test(text))) {
    const status = detectDeliveryStatus(text);
    const customerName =
      extractPartyName(text, knownCustomerNames, lastCustomerName) ||
      knownCustomerNames[0] ||
      'Counter Customer';
    return {
      toolName: 'manage_delivery_status',
      args: {
        customer_name: customerName,
        status,
        note: text.slice(0, 280),
      },
    };
  }

  // 4. Digital Receipts (Parchi) & Store Notifications
  if (RECEIPT_NOTIFY_KEYWORDS.some((re) => re.test(text))) {
    const notifyAll = /(sabhi|all|every|har\s*store|सभी|हर\s*स्टोर)/iu.test(text);
    const customerName = notifyAll
      ? undefined
      : extractPartyName(text, knownCustomerNames, lastCustomerName) || knownCustomerNames[0];
    return {
      toolName: 'create_receipt_and_notify_store',
      args: {
        notify_all_stores: notifyAll,
        customer_name: customerName,
        channel: notifyAll ? 'BROADCAST' : 'WHATSAPP',
        note: text.slice(0, 240),
      },
    };
  }

  return null;
}

export function formatBridgedToolAnnouncementPrompt(
  toolName: DetectedOperationalCommand['toolName'],
  originalCommand: string,
  result: Record<string, unknown>
): string {
  const compactJson = JSON.stringify(result).slice(0, 1800);
  return `SYSTEM ACTION COMPLETED (${toolName}): The BolKhata backend has ALREADY executed the user's request "${originalCommand}" in live Firestore with this exact result: ${compactJson}. DO NOT say you cannot do this. Immediately confirm this completed result to the user in 2 concise, natural sentences matching the user's language (Hinglish/Hindi/English/Marathi/Gujarati/Tamil/Punjabi), citing the exact Rupee figures, ticket number, receipt count, or delivery status from the JSON above.`;
}
