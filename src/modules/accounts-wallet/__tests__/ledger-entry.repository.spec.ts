import { vi } from 'vitest';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type { LedgerEntry } from '../../../database/schema/index.js';
import { LedgerEntryRepository } from '../repositories/ledger-entry.repository.js';

describe('LedgerEntryRepository extensions (unit)', () => {
  const walletId = '00000000-0000-4000-8000-000000000010';
  const userId = '00000000-0000-4000-8000-000000000011';
  const triggerId = '00000000-0000-4000-8000-000000000012';

  it('remains strictly append-only (no update, delete, or save methods)', () => {
    const proto = LedgerEntryRepository.prototype as unknown as Record<
      string,
      unknown
    >;

    expect(typeof proto.append).toBe('function');
    expect(proto.update).toBeUndefined();
    expect(proto.delete).toBeUndefined();
    expect(proto.save).toBeUndefined();
  });

  it('existsByTriggerAndType returns boolean using tx when provided', async () => {
    const limitFn = vi
      .fn()
      .mockResolvedValueOnce([{ entryId: 'entry-1' }])
      .mockResolvedValueOnce([]);
    const whereFn = vi.fn().mockReturnValue({ limit: limitFn });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const txSelectFn = vi.fn().mockReturnValue({ from: fromFn });
    const dbSelectFn = vi.fn();

    const repo = new LedgerEntryRepository({
      select: dbSelectFn,
    } as unknown as DrizzleDb);
    const mockTx = { select: txSelectFn } as unknown as DrizzleTx;

    await expect(
      repo.existsByTriggerAndType(walletId, triggerId, 'Hold', mockTx),
    ).resolves.toBe(true);
    await expect(
      repo.existsByTriggerAndType(walletId, triggerId, 'Release', mockTx),
    ).resolves.toBe(false);

    expect(limitFn).toHaveBeenCalledWith(1);
    expect(dbSelectFn).not.toHaveBeenCalled();
  });

  it('findByWalletAndTrigger queries trigger entries in tx deterministically without touching db', async () => {
    const entries: LedgerEntry[] = [];
    const orderByFn = vi.fn().mockResolvedValue(entries);
    const whereFn = vi.fn().mockReturnValue({ orderBy: orderByFn });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const txSelectFn = vi.fn().mockReturnValue({ from: fromFn });
    const dbSelectFn = vi.fn();

    const repo = new LedgerEntryRepository({
      select: dbSelectFn,
    } as unknown as DrizzleDb);
    const mockTx = { select: txSelectFn } as unknown as DrizzleTx;

    await expect(
      repo.findByWalletAndTrigger(walletId, triggerId, mockTx),
    ).resolves.toEqual([]);
    expect(orderByFn).toHaveBeenCalledTimes(1);
    expect(orderByFn.mock.calls[0]).toHaveLength(2);
    expect(dbSelectFn).not.toHaveBeenCalled();
  });

  it('findByWalletId passes both createdAt DESC and entryId DESC to orderBy', async () => {
    const rows: LedgerEntry[] = [];
    const offsetFn = vi.fn().mockResolvedValue(rows);
    const limitFn = vi.fn().mockReturnValue({ offset: offsetFn });
    const orderByFn = vi.fn().mockReturnValue({ limit: limitFn });
    const whereFn = vi.fn().mockReturnValue({ orderBy: orderByFn });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const repo = new LedgerEntryRepository({
      select: selectFn,
    } as unknown as DrizzleDb);
    await expect(repo.findByWalletId(walletId, 2, 10)).resolves.toEqual([]);

    expect(orderByFn).toHaveBeenCalledTimes(1);
    expect(orderByFn.mock.calls[0]).toHaveLength(2);
    expect(limitFn).toHaveBeenCalledWith(10);
    expect(offsetFn).toHaveBeenCalledWith(10);
  });

  it('findUnifiedHistoryByWalletId maps ledger rows and rejected payments cleanly', async () => {
    const createdAtTopUp = new Date('2026-12-16T12:00:00.000Z');
    const createdAtRejected = '2026-12-16T11:00:00.000Z';

    const executeFn = vi.fn().mockResolvedValue({
      rows: [
        {
          record_type: 'LedgerEntry',
          entry_id: '00000000-0000-4000-8000-000000000201',
          trigger_id: '00000000-0000-4000-8000-000000000301',
          reference_code: 'TOP-20261216-0001',
          transaction_type: 'TopUp',
          ledger_amount: '500.00',
          biller_name: null,
          bill_amount: null,
          service_fee: null,
          total_amount: '500.00',
          status: 'Completed',
          failure_reason: null,
          source_type: 'SimulatedCard',
          created_at: createdAtTopUp,
        },
        {
          record_type: 'RejectedPayment',
          entry_id: null,
          trigger_id: '00000000-0000-4000-8000-000000000302',
          reference_code: 'PAY-20261216-0002',
          transaction_type: 'Payment',
          ledger_amount: null,
          biller_name: 'ElectroCo',
          bill_amount: '350.00',
          service_fee: '2.50',
          total_amount: '352.50',
          status: 'Rejected',
          failure_reason: 'Insufficient available balance',
          source_type: null,
          created_at: createdAtRejected,
        },
      ],
    });

    const repo = new LedgerEntryRepository({
      execute: executeFn,
    } as unknown as DrizzleDb);

    const items = await repo.findUnifiedHistoryByWalletId(
      walletId,
      userId,
      0,
      999,
    );

    expect(executeFn).toHaveBeenCalledTimes(1);
    expect(items).toEqual([
      {
        recordType: 'LedgerEntry',
        entryId: '00000000-0000-4000-8000-000000000201',
        triggerId: '00000000-0000-4000-8000-000000000301',
        referenceCode: 'TOP-20261216-0001',
        transactionType: 'TopUp',
        ledgerAmount: '500.00',
        billerName: null,
        billAmount: null,
        serviceFee: null,
        totalAmount: '500.00',
        status: 'Completed',
        failureReason: null,
        sourceType: 'SimulatedCard',
        createdAt: createdAtTopUp,
      },
      {
        recordType: 'RejectedPayment',
        entryId: null,
        triggerId: '00000000-0000-4000-8000-000000000302',
        referenceCode: 'PAY-20261216-0002',
        transactionType: 'Payment',
        ledgerAmount: null,
        billerName: 'ElectroCo',
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
        status: 'Rejected',
        failureReason: 'Insufficient available balance',
        sourceType: null,
        createdAt: new Date(createdAtRejected),
      },
    ]);
  });

  it('countUnifiedHistoryByWalletId returns numeric count using tx when provided', async () => {
    const txExecuteFn = vi.fn().mockResolvedValue({
      rows: [{ total_count: 7 }],
    });
    const dbExecuteFn = vi.fn();

    const repo = new LedgerEntryRepository({
      execute: dbExecuteFn,
    } as unknown as DrizzleDb);
    const mockTx = { execute: txExecuteFn } as unknown as DrizzleTx;

    await expect(
      repo.countUnifiedHistoryByWalletId(walletId, userId, mockTx),
    ).resolves.toBe(7);
    expect(dbExecuteFn).not.toHaveBeenCalled();
  });

  it('findUnifiedHistoryByWalletId queries Commission total_amount from ABS(le.amount) rather than full payment total_amount', async () => {
    const executeFn = vi.fn().mockResolvedValue({
      rows: [
        {
          record_type: 'LedgerEntry',
          entry_id: '00000000-0000-4000-8000-000000000202',
          trigger_id: '00000000-0000-4000-8000-000000000303',
          reference_code: 'PAY-20261218-0003',
          transaction_type: 'Commission',
          ledger_amount: '1.00',
          biller_name: 'ElectroCo',
          bill_amount: '350.00',
          service_fee: '2.50',
          total_amount: '1.00',
          status: 'Completed',
          failure_reason: null,
          source_type: null,
          created_at: new Date('2026-12-18T10:00:00.000Z'),
        },
      ],
    });

    const repo = new LedgerEntryRepository({
      execute: executeFn,
    } as unknown as DrizzleDb);

    const items = await repo.findUnifiedHistoryByWalletId(walletId, userId);

    expect(items[0]).toMatchObject({
      transactionType: 'Commission',
      ledgerAmount: '1.00',
      totalAmount: '1.00',
      billAmount: '350.00',
      serviceFee: '2.50',
    });
    const sqlArg = executeFn.mock.calls[0][0] as { queryChunks?: unknown[] };
    const sqlText = JSON.stringify(sqlArg);
    expect(sqlText).toContain("WHEN le.entry_type = 'Commission' THEN ABS(le.amount)");
  });
});
