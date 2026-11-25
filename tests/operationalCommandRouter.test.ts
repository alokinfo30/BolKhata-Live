import { describe, expect, it } from 'vitest';
import {
  detectOperationalCommand,
  formatBridgedToolAnnouncementPrompt,
} from '../src/utils/operationalCommandRouter';

const KNOWN_CUSTOMERS = ['Sharma General Store', 'Verma Traders', 'Patel Provision Store'];

describe('operationalCommandRouter', () => {
  it('detects Hinglish, Hindi, and English sales & orders report commands from live transcripts', () => {
    expect(detectOperationalCommand('Aaj ki sales ka summary batao.', KNOWN_CUSTOMERS)).toEqual({
      toolName: 'get_sales_and_orders_report',
      args: { period: 'today' },
    });

    expect(detectOperationalCommand('आज की सेल्स का समरी बताओ जरा।', KNOWN_CUSTOMERS)).toEqual({
      toolName: 'get_sales_and_orders_report',
      args: { period: 'today' },
    });

    expect(
      detectOperationalCommand('आज की कुल बिक्री और बकाया उधार का विवरण बताइए।', KNOWN_CUSTOMERS)
    ).toEqual({
      toolName: 'get_sales_and_orders_report',
      args: { period: 'today' },
    });

    expect(detectOperationalCommand('कल के ऑर्डर्स का रिपोर्ट बना दो जरा।', KNOWN_CUSTOMERS)).toEqual({
      toolName: 'get_sales_and_orders_report',
      args: { period: 'yesterday' },
    });

    expect(detectOperationalCommand('Kal ke orders ka report bana do.', KNOWN_CUSTOMERS)).toEqual({
      toolName: 'get_sales_and_orders_report',
      args: { period: 'yesterday' },
    });

    expect(
      detectOperationalCommand('Generate the last 7 days sales and collections report.', KNOWN_CUSTOMERS)
    ).toEqual({
      toolName: 'get_sales_and_orders_report',
      args: { period: 'last_7_days' },
    });
  });

  it('detects Hinglish, Hindi, and Marathi delivery tracking commands', () => {
    const rahulHinglish = detectOperationalCommand(
      'Rahul ki delivery pending mark kar do.',
      KNOWN_CUSTOMERS
    );
    expect(rahulHinglish?.toolName).toBe('manage_delivery_status');
    expect(rahulHinglish?.args.customer_name).toBe('Rahul');
    expect(rahulHinglish?.args.status).toBe('PENDING');

    const marathiDelivery = detectOperationalCommand(
      'राहुलची डिलिव्हरी पेंडिंग मार्क करा.',
      KNOWN_CUSTOMERS
    );
    expect(marathiDelivery?.toolName).toBe('manage_delivery_status');
    expect(marathiDelivery?.args.customer_name).toBe('Rahul');
    expect(marathiDelivery?.args.status).toBe('PENDING');

    const genericHindiDelivery = detectOperationalCommand(
      'किसी एक कस्टमर का डिलीवरी पेंडिंग मार्क कर दो। हो जाएगा?',
      KNOWN_CUSTOMERS,
      'Sharma General Store'
    );
    expect(genericHindiDelivery?.toolName).toBe('manage_delivery_status');
    expect(genericHindiDelivery?.args.customer_name).toBe('Sharma General Store');
    expect(genericHindiDelivery?.args.status).toBe('PENDING');
  });

  it('detects Hinglish, Hindi, and Tamil customer complaint registration commands', () => {
    const amitComplaint = detectOperationalCommand(
      'Ek customer ki complaint aayi hai, register kar do. Amit naam ka hai customer.',
      KNOWN_CUSTOMERS
    );
    expect(amitComplaint?.toolName).toBe('register_customer_complaint');
    expect(amitComplaint?.args.customer_name).toBe('Amit');

    const sharmaHindi = detectOperationalCommand(
      'शर्मा जनरल स्टोर की खराब बोरी की शिकायत दर्ज कर दीजिए।',
      KNOWN_CUSTOMERS
    );
    expect(sharmaHindi?.toolName).toBe('register_customer_complaint');
    expect(sharmaHindi?.args.customer_name).toBe('Sharma General Store');
    expect(sharmaHindi?.args.category).toBe('QUALITY');
    expect(sharmaHindi?.args.severity).toBe('HIGH');

    const tamilComplaint = detectOperationalCommand(
      'இந்த வாடிக்கையாளரின் புகாரை பதிவு செய்யவும்.',
      KNOWN_CUSTOMERS,
      'Verma Traders'
    );
    expect(tamilComplaint?.toolName).toBe('register_customer_complaint');
    expect(tamilComplaint?.args.customer_name).toBe('Verma Traders');
  });

  it('detects receipt and broadcast store notification commands', () => {
    const broadcastCmd = detectOperationalCommand(
      'Sabhi stores ko aaj ki parchi aur balance notification bhej do.',
      KNOWN_CUSTOMERS
    );
    expect(broadcastCmd?.toolName).toBe('create_receipt_and_notify_store');
    expect(broadcastCmd?.args.notify_all_stores).toBe(true);
    expect(broadcastCmd?.args.channel).toBe('BROADCAST');
  });

  it('does NOT intercept standard inventory lookup, udhaar booking, restock, or undo commands', () => {
    expect(
      detectOperationalCommand('Stock mein kitna paneer bacha hai?', KNOWN_CUSTOMERS)
    ).toBeNull();
    expect(
      detectOperationalCommand(
        'Sharma General Store ke khate mein 15 bori Basmati chawal udhaar likh do, check karo stock kitna hai.',
        KNOWN_CUSTOMERS
      )
    ).toBeNull();
    expect(
      detectOperationalCommand('Verma Traders ko 50 peti refined oil udhaar pe bhej do.', KNOWN_CUSTOMERS)
    ).toBeNull();
    expect(
      detectOperationalCommand('Galti ho gayi, pichli entry cancel karo.', KNOWN_CUSTOMERS)
    ).toBeNull();
  });

  it('formats a non-refusal system completion announcement prompt', () => {
    const prompt = formatBridgedToolAnnouncementPrompt(
      'get_sales_and_orders_report',
      'Aaj ki sales ka summary batao.',
      { period_label: 'Today', total_sales_inr: 18000, completed_orders_count: 1 }
    );
    expect(prompt).toContain('SYSTEM ACTION COMPLETED (get_sales_and_orders_report)');
    expect(prompt).toContain('DO NOT say you cannot do this');
    expect(prompt).toContain('18000');
  });
});
