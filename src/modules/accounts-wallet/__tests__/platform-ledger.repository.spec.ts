import { vi } from 'vitest';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  PlatformAccount,
  PlatformLedgerEntry,
} from '../../../database/schema/index.js';
import { PlatformLedgerRepository } from '../repositories/platform-ledger.repository.js';

describe('PlatformLedgerRepository (unit)', () => {
  const account: PlatformAccount = {
    accountId: '00000000-0000-4000-8000-000000000111',
    accountCode: 'FEE_INCOME',
    currency: 'EGP',
    createdAt: new Date('2026-12-16T10:00:00.000Z'),
  };

  const entry: PlatformLedgerEntry = {
    entryId: '00000000-0000-4000-8000-000000000222',
    accountId: account.accountId,
    triggerId: '00000000-0000-4000-8000-000000000333',
    entryType: 'FeeIncome',
    amount: '2.50',
    referenceCode: 'PAY-20261216-0001',
    createdAt: new Date('2026-12-16T10:01:00.000Z'),
  };

  it('is strictly append-only (no update, delete, or save methods)', () => {
    const proto = PlatformLedgerRepository.prototype as unknown as Record<
      string,
      unknown
    >;

    expect(typeof proto.append).toBe('function');
    expect(proto.update).toBeUndefined();
    expect(proto.delete).toBeUndefined();
    expect(proto.save).toBeUndefined();
  });

  it('findAccountByCode returns matching account or null using tx when provided', async () => {
    const limitFn = vi
      .fn()
      .mockResolvedValueOnce([account])
      .mockResolvedValueOnce([]);
    const whereFn = vi.fn().mockReturnValue({ limit: limitFn });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const dbSelect = vi.fn();
    const mockDb = { select: dbSelect } as unknown as DrizzleDb;
    const mockTx = { select: selectFn } as unknown as DrizzleTx;

    const repo = new PlatformLedgerRepository(mockDb);

    await expect(repo.findAccountByCode('FEE_INCOME', mockTx)).resolves.toEqual(
      account,
    );
    await expect(repo.findAccountByCode('FEE_INCOME', mockTx)).resolves.toBeNull();
    expect(dbSelect).not.toHaveBeenCalled();
  });

  it('findAccountById returns matching account or null', async () => {
    const limitFn = vi
      .fn()
      .mockResolvedValueOnce([account])
      .mockResolvedValueOnce([]);
    const whereFn = vi.fn().mockReturnValue({ limit: limitFn });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const mockDb = { select: selectFn } as unknown as DrizzleDb;

    const repo = new PlatformLedgerRepository(mockDb);

    await expect(repo.findAccountById(account.accountId)).resolves.toEqual(
      account,
    );
    await expect(repo.findAccountById('missing-id')).resolves.toBeNull();
  });

  it('append inserts a platform ledger entry using tx when provided', async () => {
    const returningFn = vi.fn().mockResolvedValue([entry]);
    const valuesFn = vi.fn().mockReturnValue({ returning: returningFn });
    const insertFn = vi.fn().mockReturnValue({ values: valuesFn });
    const dbInsert = vi.fn();
    const mockDb = { insert: dbInsert } as unknown as DrizzleDb;
    const mockTx = { insert: insertFn } as unknown as DrizzleTx;

    const repo = new PlatformLedgerRepository(mockDb);
    const created = await repo.append(
      {
        accountId: account.accountId,
        triggerId: entry.triggerId,
        entryType: 'FeeIncome',
        amount: '2.50',
        referenceCode: entry.referenceCode,
      },
      mockTx,
    );

    expect(created).toEqual(entry);
    expect(dbInsert).not.toHaveBeenCalled();
    expect(valuesFn).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: account.accountId,
        triggerId: entry.triggerId,
        entryType: 'FeeIncome',
        amount: '2.50',
        referenceCode: entry.referenceCode,
      }),
    );
  });

  it('existsByTriggerAndType checks presence of (accountId, triggerId, entryType)', async () => {
    const limitFn = vi
      .fn()
      .mockResolvedValueOnce([{ entryId: entry.entryId }])
      .mockResolvedValueOnce([]);
    const whereFn = vi.fn().mockReturnValue({ limit: limitFn });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const mockDb = { select: selectFn } as unknown as DrizzleDb;

    const repo = new PlatformLedgerRepository(mockDb);

    await expect(
      repo.existsByTriggerAndType(
        account.accountId,
        entry.triggerId,
        'FeeIncome',
      ),
    ).resolves.toBe(true);
    await expect(
      repo.existsByTriggerAndType(
        account.accountId,
        entry.triggerId,
        'FeeReversal',
      ),
    ).resolves.toBe(false);
  });

  it('computeBalance and computeBalanceByAccountId return exact string balances with 0.00 fallback', async () => {
    const whereByCodeFn = vi
      .fn()
      .mockResolvedValueOnce([{ balance: '12.50' }])
      .mockResolvedValueOnce([]);
    const leftJoinFn = vi.fn().mockReturnValue({ where: whereByCodeFn });
    const fromAccountsFn = vi.fn().mockReturnValue({ leftJoin: leftJoinFn });

    const whereByIdFn = vi
      .fn()
      .mockResolvedValueOnce([{ balance: '7.25' }])
      .mockResolvedValueOnce([]);
    const fromEntriesFn = vi.fn().mockReturnValue({ where: whereByIdFn });

    const selectFn = vi
      .fn()
      .mockReturnValueOnce({ from: fromAccountsFn })
      .mockReturnValueOnce({ from: fromAccountsFn })
      .mockReturnValueOnce({ from: fromEntriesFn })
      .mockReturnValueOnce({ from: fromEntriesFn });
    const mockDb = { select: selectFn } as unknown as DrizzleDb;

    const repo = new PlatformLedgerRepository(mockDb);

    await expect(repo.computeBalance('FEE_INCOME')).resolves.toBe('12.50');
    await expect(repo.computeBalance('FEE_INCOME')).resolves.toBe('0.00');
    await expect(
      repo.computeBalanceByAccountId(account.accountId),
    ).resolves.toBe('7.25');
    await expect(
      repo.computeBalanceByAccountId(account.accountId),
    ).resolves.toBe('0.00');
  });

  it('findEntriesByAccountId clamps pagination bounds to >= 1 and returns ordered entries', async () => {
    const offsetFn = vi.fn().mockResolvedValue([entry]);
    const limitFn = vi.fn().mockReturnValue({ offset: offsetFn });
    const orderByFn = vi.fn().mockReturnValue({ limit: limitFn });
    const whereFn = vi.fn().mockReturnValue({ orderBy: orderByFn });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const mockDb = { select: selectFn } as unknown as DrizzleDb;

    const repo = new PlatformLedgerRepository(mockDb);
    const rows = await repo.findEntriesByAccountId(account.accountId, 0, 0);

    expect(rows).toEqual([entry]);
    expect(limitFn).toHaveBeenCalledWith(1);
    expect(offsetFn).toHaveBeenCalledWith(0);
  });
});
