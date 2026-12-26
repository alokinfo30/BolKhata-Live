import type { LedgerTransaction, OriginalTxType } from '../types';
import { extractTimestampMs } from './analytics';

export interface ReversalTargetFilter {
  target_tx_id?: string;
  customer_name?: string;
  item_name?: string;
  amount?: number;
}

export interface ReversalCandidateSummary {
  id: string;
  tx_id: string;
  customer_id: string;
  customer_name: string;
  item_sku: string;
  item_name: string;
  unit: string;
  qty: number;
  total_amount: number;
  type: OriginalTxType;
  time_label: string;
  created_ms: number;
}

export interface ReversalPreviewResult {
  status: 'READY_FOR_CONFIRMATION' | 'AMBIGUOUS' | 'NOT_FOUND';
  target: ReversalCandidateSummary | null;
  candidates: ReversalCandidateSummary[];
  newer_entries_count: number;
  newer_different_customer_warning: boolean;
  newer_customer_names: string[];
  balance_impact_delta: number;
  stock_impact_delta: number;
  readback_prompt_hinglish: string;
  reason?: string;
}

export interface DeltaReversalCalculation {
  newBalance: number;
  newStock: number;
  balanceDelta: number;
  stockDelta: number;
}

/**
 * Deterministic reversal document ID so Firestore atomically prevents
 * double-reversing the same transaction WITHOUT mutating the original document.
 */
export function buildReversalDocId(originalDocId: string): string {
  const safe = originalDocId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return `rev_${safe}`.slice(0, 128);
}

export function buildReversalTxId(originalTxId: string): string {
  const safe = originalTxId
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .toUpperCase()
    .slice(-18);
  return `REV-${safe || Date.now().toString(36).toUpperCase()}`.slice(0, 48);
}

/**
 * Collects all original transaction IDs (`tx_id`) that have already been reversed
 * via a separate immutable `REVERSAL` ledger entry.
 */
export function getReversedTransactionIds(
  transactions: ReadonlyArray<Pick<LedgerTransaction, 'type' | 'status' | 'reversed_tx_id'>>
): Set<string> {
  const reversed = new Set<string>();
  for (const tx of transactions) {
    if (!tx) continue;
    if (tx.type === 'REVERSAL' && tx.status === 'COMPLETED' && tx.reversed_tx_id) {
      reversed.add(tx.reversed_tx_id.trim());
    }
  }
  return reversed;
}

export function isReversibleTransaction(
  tx: LedgerTransaction,
  reversedIds: Set<string>
): boolean {
  if (!tx) return false;
  if (tx.status !== 'COMPLETED') return false;
  if (tx.type === 'REVERSAL') return false;
  if (reversedIds.has(tx.tx_id)) return false;
  return true;
}

function normalizeQuery(value?: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097F\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatTimeLabel(ms: number): string {
  if (ms <= 0) return '—';
  return new Date(ms).toLocaleTimeString('en-IN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
}

function toCandidateSummary(tx: LedgerTransaction): ReversalCandidateSummary {
  const createdMs = extractTimestampMs(tx.createdAt);
  const originalType: OriginalTxType =
    tx.type === 'JAMA' || tx.type === 'CASH_SALE' ? tx.type : 'UDHAAR';
  return {
    id: tx.id,
    tx_id: tx.tx_id,
    customer_id: tx.customer_id,
    customer_name: tx.customer_name,
    item_sku: tx.item_sku,
    item_name: tx.item_name,
    unit: tx.unit,
    qty: Number(tx.qty) || 0,
    total_amount: Math.max(0, Number(tx.total_amount) || 0),
    type: originalType,
    time_label: formatTimeLabel(createdMs),
    created_ms: createdMs,
  };
}

/**
 * Pure delta adjustment for reversing a transaction against LIVE balance and stock.
 * Never overwrites live state with stale `previous_balance` / `previous_stock` snapshots.
 */
export function computeDeltaReversal(params: {
  txType: OriginalTxType;
  txAmount: number;
  txQty: number;
  hasInventoryItem: boolean;
  liveCustomerBalance: number;
  liveStockQty: number;
}): DeltaReversalCalculation {
  const amount = Math.max(0, Number(params.txAmount) || 0);
  const qty = Math.max(0, Number(params.txQty) || 0);
  const liveBal = Math.max(0, Number(params.liveCustomerBalance) || 0);
  const liveStock = Math.max(0, Number(params.liveStockQty) || 0);

  let balanceDelta = 0;
  let newBalance = liveBal;

  if (params.txType === 'UDHAAR') {
    balanceDelta = -Math.min(liveBal, amount);
    newBalance = Math.max(0, Math.round((liveBal - amount) * 100) / 100);
  } else if (params.txType === 'JAMA') {
    balanceDelta = amount;
    newBalance = Math.round((liveBal + amount) * 100) / 100;
  }

  let stockDelta = 0;
  let newStock = liveStock;
  if (params.hasInventoryItem && params.txType !== 'JAMA' && qty > 0) {
    stockDelta = qty;
    newStock = Math.round((liveStock + qty) * 100) / 100;
  }

  return { newBalance, newStock, balanceDelta, stockDelta };
}

/**
 * Resolves the exact reversal target and flags busy-counter ambiguity or newer intervening entries.
 */
export function previewReversalTarget(
  transactions: LedgerTransaction[],
  filter: ReversalTargetFilter = {}
): ReversalPreviewResult {
  const reversedIds = getReversedTransactionIds(transactions);
  const eligible = transactions
    .filter((tx) => isReversibleTransaction(tx, reversedIds))
    .sort((a, b) => extractTimestampMs(b.createdAt) - extractTimestampMs(a.createdAt));

  if (eligible.length === 0) {
    return {
      status: 'NOT_FOUND',
      target: null,
      candidates: [],
      newer_entries_count: 0,
      newer_different_customer_warning: false,
      newer_customer_names: [],
      balance_impact_delta: 0,
      stock_impact_delta: 0,
      readback_prompt_hinglish:
        'Abhi reverse karne ke liye koi eligible completed entry nahi mili.',
      reason: 'No unreversed COMPLETED transactions found.',
    };
  }

  const targetId = String(filter.target_tx_id || '').trim();
  const custQuery = normalizeQuery(filter.customer_name);
  const itemQuery = normalizeQuery(filter.item_name);
  const hasAmountFilter =
    filter.amount !== undefined &&
    filter.amount !== null &&
    Number.isFinite(Number(filter.amount)) &&
    Number(filter.amount) > 0;
  const amountVal = hasAmountFilter ? Number(filter.amount) : 0;

  let matched: LedgerTransaction[] = eligible;
  if (targetId) {
    matched = eligible.filter(
      (tx) =>
        tx.tx_id.toUpperCase() === targetId.toUpperCase() ||
        tx.id === targetId
    );
  } else {
    if (custQuery) {
      matched = matched.filter((tx) => normalizeQuery(tx.customer_name).includes(custQuery));
    }
    if (itemQuery) {
      matched = matched.filter(
        (tx) =>
          normalizeQuery(tx.item_name).includes(itemQuery) ||
          normalizeQuery(tx.item_sku).includes(itemQuery)
      );
    }
    if (hasAmountFilter) {
      matched = matched.filter((tx) => Math.abs((Number(tx.total_amount) || 0) - amountVal) < 0.01);
    }
  }

  if (matched.length === 0) {
    return {
      status: 'NOT_FOUND',
      target: null,
      candidates: eligible.slice(0, 5).map(toCandidateSummary),
      newer_entries_count: 0,
      newer_different_customer_warning: false,
      newer_customer_names: [],
      balance_impact_delta: 0,
      stock_impact_delta: 0,
      readback_prompt_hinglish:
        'Is customer ya amount se match hone wali koi unreversed entry nahi mili. Kripya customer ka naam ya exact TX ID batayein.',
      reason: 'No eligible transaction matched the provided filter.',
    };
  }

  const hasExplicitFilter = Boolean(targetId || custQuery || itemQuery || hasAmountFilter);

  // If the user gave a broad filter (e.g. customer name only) and multiple entries match,
  // refuse to guess and surface candidates for explicit confirmation.
  if (!targetId && matched.length > 1 && hasExplicitFilter) {
    const candidates = matched.slice(0, 5).map(toCandidateSummary);
    const listText = candidates
      .map(
        (c) =>
          `${c.tx_id}: ${c.customer_name} ₹${c.total_amount.toLocaleString('en-IN')} (${c.type})`
      )
      .join(', ');
    return {
      status: 'AMBIGUOUS',
      target: null,
      candidates,
      newer_entries_count: 0,
      newer_different_customer_warning: true,
      newer_customer_names: Array.from(new Set(candidates.map((c) => c.customer_name))),
      balance_impact_delta: 0,
      stock_impact_delta: 0,
      readback_prompt_hinglish: `Multiple entries mil rahi hain: ${listText}. Kripya confirm kijiye kaunsi TX ID ya amount reverse karni hai?`,
      reason: `Matched ${matched.length} eligible entries; explicit target_tx_id required.`,
    };
  }

  // If no filter was supplied ("pichli entry"), check if multiple recent entries from different
  // customers occurred close together (10 min window) so we can warn explicitly!
  const targetTx = matched[0];
  const targetSummary = toCandidateSummary(targetTx);
  const targetIndexInAll = eligible.findIndex((t) => t.id === targetTx.id);
  const newerEntries = targetIndexInAll > 0 ? eligible.slice(0, targetIndexInAll) : [];
  const newerCustomerNames = Array.from(new Set(newerEntries.map((t) => t.customer_name)));
  const newerDiffCust = newerEntries.some(
    (t) => t.customer_id !== targetTx.customer_id || t.customer_name !== targetTx.customer_name
  );

  // Also flag recent busy-counter cross-customer entries within 10 min even when target is newest
  const recentOtherCustomers = !hasExplicitFilter
    ? eligible
        .slice(1, 4)
        .filter(
          (t) =>
            t.customer_id !== targetTx.customer_id &&
            targetSummary.created_ms > 0 &&
            Math.abs(targetSummary.created_ms - extractTimestampMs(t.createdAt)) <= 10 * 60 * 1000
        )
        .map((t) => t.customer_name)
    : [];

  const balanceImpact =
    targetSummary.type === 'UDHAAR'
      ? -targetSummary.total_amount
      : targetSummary.type === 'JAMA'
      ? targetSummary.total_amount
      : 0;
  const stockImpact =
    targetSummary.type !== 'JAMA' && targetSummary.qty > 0 ? targetSummary.qty : 0;

  let warningClause = '';
  if (newerDiffCust) {
    warningClause = ` Dhyan dijiye: is entry ke baad ${newerEntries.length} aur entry (${newerCustomerNames.join(
      ', '
    )}) record ho chuki hain, par hum sirf isi entry par delta reversal lagayenge.`;
  } else if (recentOtherCustomers.length > 0) {
    warningClause = ` Dhyan dijiye: pichle 10 minute mein ${Array.from(
      new Set(recentOtherCustomers)
    ).join(', ')} ki entry bhi hui thi, isliye customer naam aur amount zaroor verify kar lein.`;
  }

  const itemDesc =
    targetSummary.qty > 0
      ? `${targetSummary.qty} ${targetSummary.unit} ${targetSummary.item_name}`
      : targetSummary.item_name;

  const readback = `Kripya confirm kijiye: ${targetSummary.customer_name} ki ${itemDesc} (${targetSummary.type}) entry — ₹${targetSummary.total_amount.toLocaleString(
    'en-IN'
  )} (TX ID: ${targetSummary.tx_id}).${warningClause} Kya main original entry surakshit rakhte hue iska naya reversal entry post karun?`;

  return {
    status: 'READY_FOR_CONFIRMATION',
    target: targetSummary,
    candidates: eligible.slice(0, 5).map(toCandidateSummary),
    newer_entries_count: newerEntries.length,
    newer_different_customer_warning: newerDiffCust || recentOtherCustomers.length > 0,
    newer_customer_names: newerDiffCust ? newerCustomerNames : Array.from(new Set(recentOtherCustomers)),
    balance_impact_delta: balanceImpact,
    stock_impact_delta: stockImpact,
    readback_prompt_hinglish: readback,
  };
}
