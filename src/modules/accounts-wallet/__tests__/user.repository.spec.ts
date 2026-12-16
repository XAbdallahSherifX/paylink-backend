import { vi } from 'vitest';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type { User } from '../../../database/schema/index.js';
import { UserRepository } from '../repositories/user.repository.js';

function makeUser(userId: string, overrides: Partial<User> = {}): User {
  return {
    userId,
    fullName: `User ${userId}`,
    phoneNumber: `+20100000000${userId.slice(-1)}`,
    email: `user-${userId}@paylink.eg`,
    passwordHash: 'hashed-secret',
    role: 'Customer',
    verificationLevel: 'Basic',
    isBlocked: false,
    blockedUntil: null,
    createdAt: new Date('2026-12-16T10:00:00.000Z'),
    ...overrides,
  };
}

describe('UserRepository locking extensions (unit)', () => {
  const idA = '00000000-0000-4000-8000-000000000001';
  const idB = '00000000-0000-4000-8000-000000000002';

  describe('findForUpdate', () => {
    it('throws when called without an active transaction', async () => {
      const repo = new UserRepository({} as unknown as DrizzleDb);

      await expect(
        repo.findForUpdate(idA, undefined as unknown as DrizzleTx),
      ).rejects.toThrow(/active database transaction/i);
    });

    it('acquires a row lock via .for("no key update") on tx and returns user or null', async () => {
      const user = makeUser(idA);
      const forFn = vi
        .fn()
        .mockResolvedValueOnce([user])
        .mockResolvedValueOnce([]);
      const whereFn = vi.fn().mockReturnValue({ for: forFn });
      const fromFn = vi.fn().mockReturnValue({ where: whereFn });
      const txSelectFn = vi.fn().mockReturnValue({ from: fromFn });
      const dbSelectFn = vi.fn();

      const repo = new UserRepository({
        select: dbSelectFn,
      } as unknown as DrizzleDb);
      const mockTx = { select: txSelectFn } as unknown as DrizzleTx;

      await expect(repo.findForUpdate(idA, mockTx)).resolves.toEqual(user);
      await expect(repo.findForUpdate(idB, mockTx)).resolves.toBeNull();

      expect(forFn).toHaveBeenNthCalledWith(1, 'no key update');
      expect(forFn).toHaveBeenNthCalledWith(2, 'no key update');
      expect(dbSelectFn).not.toHaveBeenCalled();
    });
  });

  describe('findManyForUpdate', () => {
    it('throws when called without an active transaction', async () => {
      const repo = new UserRepository({} as unknown as DrizzleDb);

      await expect(
        repo.findManyForUpdate([idA, idB], undefined as unknown as DrizzleTx),
      ).rejects.toThrow(/active database transaction/i);
    });

    it('returns [] immediately on empty input without querying DB', async () => {
      const dbSelectFn = vi.fn();
      const txSelectFn = vi.fn();
      const repo = new UserRepository({
        select: dbSelectFn,
      } as unknown as DrizzleDb);
      const mockTx = { select: txSelectFn } as unknown as DrizzleTx;

      await expect(repo.findManyForUpdate([], mockTx)).resolves.toEqual([]);
      expect(txSelectFn).not.toHaveBeenCalled();
      expect(dbSelectFn).not.toHaveBeenCalled();
    });

    it('deduplicates, orders ascending, and locks with ORDER BY user_id ASC FOR NO KEY UPDATE', async () => {
      const userA = makeUser(idA);
      const userB = makeUser(idB);
      const forFn = vi.fn().mockResolvedValue([userA, userB]);
      const orderByFn = vi.fn().mockReturnValue({ for: forFn });
      const whereFn = vi.fn().mockReturnValue({ orderBy: orderByFn });
      const fromFn = vi.fn().mockReturnValue({ where: whereFn });
      const txSelectFn = vi.fn().mockReturnValue({ from: fromFn });
      const dbSelectFn = vi.fn();

      const repo = new UserRepository({
        select: dbSelectFn,
      } as unknown as DrizzleDb);
      const mockTx = { select: txSelectFn } as unknown as DrizzleTx;

      const result = await repo.findManyForUpdate([idB, idA, idB], mockTx);

      expect(result).toEqual([userA, userB]);
      expect(txSelectFn).toHaveBeenCalledTimes(1);
      expect(orderByFn).toHaveBeenCalledTimes(1);
      expect(forFn).toHaveBeenCalledWith('no key update');
      expect(dbSelectFn).not.toHaveBeenCalled();
    });
  });
});
