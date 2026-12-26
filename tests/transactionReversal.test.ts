import { describe, expect, it } from 'vitest';
import {
  buildReversalDocId,
  buildReversalTxId,
  computeDeltaReversal,
  getReversedTransactionIds,
  isReversibleTransaction,
  previewReversalTarget,
} from '../src/utils/transactionReversal';
import { buildDailyTransactionVolumeSeries } from '../src/utils/analytics';
import { buildCustomerLedgerCsv } from '../src/utils/csvExport';
import { buildSalesAndOrdersReport } from '../src/utils/operationsReports';
import type { Customer, LedgerTransaction } from '../src/types';

function makeTx(overrides: Partial<LedgerTransaction>): LedgerTransaction {
  return {
    id: overrides.id ?? 'doc_1',
    tx_id: overrides.tx_id ?? 'TX-1001',
    customer_id: overrides.customer_id ?? 'cust_sharma',
    customer_name: overrides.customer_name ?? 'Sharma Kirana',
    item_sku: overrides.item_sku ?? 'ATTA-10KG',
    item_name: overrides.item_name ?? 'Aashirvaad Chakki Atta',
    unit: overrides.unit ?? 'bori',
    qty: overrides.qty ?? 10,
    unit_price: overrides.unit_price ?? 500,
    total_amount: overrides.total_amount ?? 5000,
    type: overrides.type ?? 'UDHAAR',
    status: overrides.status ?? 'COMPLETED',
    previous_balance: overrides.previous_balance ?? 0,
    previous_stock: overrides.previous_stock ?? 50,
    note: overrides.note ?? '',
    ownerId: overrides.ownerId ?? 'owner_1',
    createdAt: overrides.createdAt ?? new Date('2026-12-25T10:00:00Z'),
    ...(overrides.reversed_tx_id !== undefined ? { reversed_tx_id: overrides.reversed_tx_id } : {}),
    ...(overrides.reversed_tx_type !== undefined
      ? { reversed_tx_type: overrides.reversed_tx_type }
      : {}),
    ...(overrides.updatedAt !== undefined ? { updatedAt: overrides.updatedAt } : {}),
  };
}

describe('transactionReversal helpers', () => {
  it('builds deterministic, rules-safe reversal doc IDs and TX IDs', () => {
    const docId = buildReversalDocId('tx/bad id!@#2026');
    expect(docId).toBe('rev_tx_bad_id___2026');
    expect(docId.length).toBeLessThanOrEqual(128);
    expect(/^[a-zA-Z0-9_-]+$/.test(docId)).toBe(true);

    const longDocId = buildReversalDocId('a'.repeat(200));
    expect(longDocId.startsWith('rev_')).toBe(true);
    expect(longDocId.length).toBeLessThanOrEqual(128);

    const revTxId = buildReversalTxId('TX-88991');
    expect(revTxId).toBe('REV-TX-88991');
    expect(revTxId.length).toBeLessThanOrEqual(48);
  });

  it('identifies reversed originals and blocks reversing reversals, undone, or already-reversed entries', () => {
    const orig = makeTx({ id: 'doc_1', tx_id: 'TX-1001', status: 'COMPLETED', type: 'UDHAAR' });
    const rev = makeTx({
      id: 'rev_doc_1',
      tx_id: 'REV-TX-1001',
      status: 'COMPLETED',
      type: 'REVERSAL',
      reversed_tx_id: 'TX-1001',
      reversed_tx_type: 'UDHAAR',
    });
    const undone = makeTx({ id: 'doc_2', tx_id: 'TX-1002', status: 'UNDONE', type: 'UDHAAR' });
    const open = makeTx({ id: 'doc_3', tx_id: 'TX-1003', status: 'COMPLETED', type: 'JAMA' });

    const reversedSet = getReversedTransactionIds([orig, rev, undone, open]);
    expect(reversedSet.has('TX-1001')).toBe(true);
    expect(reversedSet.has('TX-1003')).toBe(false);

    expect(isReversibleTransaction(orig, reversedSet)).toBe(false);
    expect(isReversibleTransaction(rev, reversedSet)).toBe(false);
    expect(isReversibleTransaction(undone, reversedSet)).toBe(false);
    expect(isReversibleTransaction(open, reversedSet)).toBe(true);
  });

  it('computes pure delta reversals without clobbering intervening orders', () => {
    // Busy counter scenario:
    // Sharma ₹5k Udhaar (prev bal ₹0, prev stock 50 -> bal ₹5k, stock 40)
    // Verma  ₹3k Udhaar (intervening order -> stock 34)
    // Sharma ₹2k Udhaar (intervening order -> Sharma bal ₹7k, stock 30)
    // Now reverse Sharma's FIRST ₹5k entry:
    // Expected: Sharma live balance ₹7k - ₹5k = ₹2k (NOT ₹0!), live stock 30 + 10 = 40 (NOT 50!).
    const udhaarDelta = computeDeltaReversal({
      txType: 'UDHAAR',
      txAmount: 5000,
      txQty: 10,
      hasInventoryItem: true,
      liveCustomerBalance: 7000,
      liveStockQty: 30,
    });
    expect(udhaarDelta).toEqual({
      newBalance: 2000,
      newStock: 40,
      balanceDelta: -5000,
      stockDelta: 10,
    });

    // Clamps UDHAAR reversal at 0 if customer already paid down balance
    const clampedUdhaar = computeDeltaReversal({
      txType: 'UDHAAR',
      txAmount: 5000,
      txQty: 5,
      hasInventoryItem: true,
      liveCustomerBalance: 1200,
      liveStockQty: 15,
    });
    expect(clampedUdhaar).toEqual({
      newBalance: 0,
      newStock: 20,
      balanceDelta: -1200,
      stockDelta: 5,
    });

    // JAMA reversal adds money back to customer udhaar and leaves stock untouched
    const jamaDelta = computeDeltaReversal({
      txType: 'JAMA',
      txAmount: 3000,
      txQty: 0,
      hasInventoryItem: false,
      liveCustomerBalance: 2000,
      liveStockQty: 25,
    });
    expect(jamaDelta).toEqual({
      newBalance: 5000,
      newStock: 25,
      balanceDelta: 3000,
      stockDelta: 0,
    });

    // CASH_SALE reversal restores stock without touching customer udhaar balance
    const cashDelta = computeDeltaReversal({
      txType: 'CASH_SALE',
      txAmount: 1800,
      txQty: 3,
      hasInventoryItem: true,
      liveCustomerBalance: 4000,
      liveStockQty: 17,
    });
    expect(cashDelta).toEqual({
      newBalance: 4000,
      newStock: 20,
      balanceDelta: 0,
      stockDelta: 3,
    });
  });

  it('returns exact READY_FOR_CONFIRMATION for target_tx_id and warns about newer cross-customer entries', () => {
    const t1 = makeTx({
      id: 'd1',
      tx_id: 'TX-1001',
      customer_id: 'c_sharma',
      customer_name: 'Sharma Kirana',
      total_amount: 5000,
      createdAt: new Date('2026-12-25T10:00:00Z'),
    });
    const t2 = makeTx({
      id: 'd2',
      tx_id: 'TX-1002',
      customer_id: 'c_verma',
      customer_name: 'Verma Traders',
      total_amount: 3200,
      createdAt: new Date('2026-12-25T10:03:00Z'),
    });

    const preview = previewReversalTarget([t1, t2], { target_tx_id: 'TX-1001' });
    expect(preview.status).toBe('READY_FOR_CONFIRMATION');
    expect(preview.target?.tx_id).toBe('TX-1001');
    expect(preview.newer_entries_count).toBe(1);
    expect(preview.newer_different_customer_warning).toBe(true);
    expect(preview.newer_customer_names).toContain('Verma Traders');
    expect(preview.balance_impact_delta).toBe(-5000);
    expect(preview.stock_impact_delta).toBe(10);
    expect(preview.readback_prompt_hinglish).toContain('Sharma Kirana');
    expect(preview.readback_prompt_hinglish).toContain('5,000');
    expect(preview.readback_prompt_hinglish).toContain('TX-1001');
  });

  it('returns AMBIGUOUS when a broad customer-only filter matches multiple entries', () => {
    const t1 = makeTx({
      id: 'd1',
      tx_id: 'TX-1001',
      customer_name: 'Sharma Kirana',
      total_amount: 5000,
      createdAt: new Date('2026-12-25T10:00:00Z'),
    });
    const t2 = makeTx({
      id: 'd2',
      tx_id: 'TX-1002',
      customer_name: 'Sharma Kirana',
      total_amount: 2000,
      createdAt: new Date('2026-12-25T10:05:00Z'),
    });

    const preview = previewReversalTarget([t1, t2], { customer_name: 'Sharma' });
    expect(preview.status).toBe('AMBIGUOUS');
    expect(preview.target).toBeNull();
    expect(preview.candidates.map((c) => c.tx_id)).toEqual(['TX-1002', 'TX-1001']);
    expect(preview.readback_prompt_hinglish).toContain('TX-1001');
    expect(preview.readback_prompt_hinglish).toContain('TX-1002');
  });

  it('flags busy-counter 10-minute cross-customer warning on bare undo', () => {
    const t1 = makeTx({
      id: 'd1',
      tx_id: 'TX-1001',
      customer_id: 'c_sharma',
      customer_name: 'Sharma Kirana',
      total_amount: 5000,
      createdAt: new Date('2026-12-25T10:00:00Z'),
    });
    const t2 = makeTx({
      id: 'd2',
      tx_id: 'TX-1002',
      customer_id: 'c_verma',
      customer_name: 'Verma Traders',
      total_amount: 1200,
      createdAt: new Date('2026-12-25T10:04:00Z'),
    });

    const preview = previewReversalTarget([t1, t2], {});
    expect(preview.status).toBe('READY_FOR_CONFIRMATION');
    expect(preview.target?.tx_id).toBe('TX-1002');
    expect(preview.newer_different_customer_warning).toBe(true);
    expect(preview.newer_customer_names).toContain('Sharma Kirana');
    expect(preview.readback_prompt_hinglish).toContain('10 minute');
  });

  it('returns NOT_FOUND when no eligible unreversed transactions remain', () => {
    const orig = makeTx({ id: 'd1', tx_id: 'TX-1001', status: 'COMPLETED' });
    const rev = makeTx({
      id: 'rev_d1',
      tx_id: 'REV-TX-1001',
      type: 'REVERSAL',
      status: 'COMPLETED',
      reversed_tx_id: 'TX-1001',
      reversed_tx_type: 'UDHAAR',
    });

    const preview = previewReversalTarget([orig, rev], {});
    expect(preview.status).toBe('NOT_FOUND');
    expect(preview.target).toBeNull();
  });
});

describe('analytics, CSV export, and reports with REVERSAL audit entries', () => {
  const refDate = new Date('2026-12-25T12:00:00');
  const reversedOrig = makeTx({
    id: 'd1',
    tx_id: 'TX-2001',
    customer_id: 'c_sharma',
    customer_name: 'Sharma Kirana',
    type: 'UDHAAR',
    total_amount: 5000,
    createdAt: new Date('2026-12-25T09:00:00'),
  });
  const reversalEntry = makeTx({
    id: 'rev_d1',
    tx_id: 'REV-TX-2001',
    customer_id: 'c_sharma',
    customer_name: 'Sharma Kirana',
    type: 'REVERSAL',
    reversed_tx_id: 'TX-2001',
    reversed_tx_type: 'UDHAAR',
    total_amount: 5000,
    createdAt: new Date('2026-12-25T09:15:00'),
  });
  const activeSale = makeTx({
    id: 'd2',
    tx_id: 'TX-2002',
    customer_id: 'c_sharma',
    customer_name: 'Sharma Kirana',
    type: 'UDHAAR',
    total_amount: 2000,
    createdAt: new Date('2026-12-25T10:00:00'),
  });
  const customer: Customer = {
    id: 'c_sharma',
    name: 'Sharma Kirana',
    phone: '9876543210',
    location: 'Main Market',
    credit_limit: 20000,
    current_udhaar_balance: 2000,
    ownerId: 'owner_1',
    updatedAt: refDate,
  };

  it('nets out reversed original and excludes REVERSAL row from 30-day volume chart', () => {
    const summary = buildDailyTransactionVolumeSeries(
      [reversedOrig, reversalEntry, activeSale],
      30,
      refDate
    );
    expect(summary.totalVolumeInr).toBe(2000);
    expect(summary.totalTxCount).toBe(1);
  });

  it('excludes reversed original and REVERSAL row from customer CSV completed totals', () => {
    const csv = buildCustomerLedgerCsv([customer], [reversedOrig, reversalEntry, activeSale], {
      includeBom: false,
    });
    const rows = csv.split('\r\n');
    expect(rows).toHaveLength(2);
    // Completed Transactions = 1, Total Udhaar Issued = 2000
    expect(rows[1]).toContain(',1,2000,0,');
  });

  it('counts reversed originals under undone_orders_count in operational reports', () => {
    const report = buildSalesAndOrdersReport({
      period: 'today',
      transactions: [reversedOrig, reversalEntry, activeSale],
      customers: [customer],
      inventory: [],
      deliveries: [],
      complaints: [],
      now: refDate,
    });
    expect(report.completed_orders_count).toBe(1);
    expect(report.undone_orders_count).toBe(1);
    expect(report.total_sales_inr).toBe(2000);
    expect(report.udhaar_issued_inr).toBe(2000);
  });
});
