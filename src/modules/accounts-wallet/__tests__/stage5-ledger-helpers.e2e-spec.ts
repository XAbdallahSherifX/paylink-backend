import { randomInt, randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { ConflictException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, eq, sql } from 'drizzle-orm';
import { vi } from 'vitest';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import { subtractMoney } from '../../../common/utils/money.util.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import {
  auditLogs,
  ledgerEntries,
  platformLedgerEntries,
  type User,
} from '../../../database/schema/index.js';
import { AuditService } from '../../audit/audit.service.js';
import { AUDIT_TARGET_ENTITIES } from '../../audit/constants/audit.constants.js';
import { InsufficientFundsException } from '../exceptions/accounts-wallet.exceptions.js';
import { LedgerEntryRepository } from '../repositories/ledger-entry.repository.js';
import { PlatformLedgerRepository } from '../repositories/platform-ledger.repository.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WalletRepository } from '../repositories/wallet.repository.js';
import { WalletsService } from '../services/wallets.service.js';

function nextTestEmail(prefix: string): string {
  return `${prefix}.${randomUUID()}@paylink.eg`.toLowerCase();
}

function nextTestPhone(): string {
  const digits = randomInt(0, 100_000_000).toString().padStart(8, '0');
  return `+2012${digits}`;
}

class CallerAbortSentinel extends Error {}

async function waitUntilBlockedByPid(
  db: DrizzleDb,
  blockingPid: number,
  timeoutMs = 3000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await db.execute(sql`
      SELECT COUNT(*)::int AS waiting
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND ${blockingPid}::int = ANY(pg_blocking_pids(pid))
    `);
    if (Number(result.rows[0]?.waiting ?? 0) > 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return false;
}

describe('Stage 5 Transactional Ledger Helpers & Hard Case 4 (e2e)', () => {
  let moduleRef: TestingModule;
  let db: DrizzleDb;
  let userRepo: UserRepository;
  let walletRepo: WalletRepository;
  let ledgerRepo: LedgerEntryRepository;
  let platformLedgerRepo: PlatformLedgerRepository;
  let auditService: AuditService;
  let walletsService: WalletsService;

  async function seedFundedWallet(
    initialAvailable: string,
    role: Role = Role.Customer,
  ): Promise<{ user: User; walletId: string }> {
    const user = await userRepo.save({
      userId: randomUUID(),
      fullName: `Stage5 ${role}`,
      email: nextTestEmail('stage5'),
      phoneNumber: nextTestPhone(),
      passwordHash: 'argon2id-test-hash',
      role,
      verificationLevel: role === Role.Agent ? 'Verified' : 'Basic',
      isBlocked: false,
      blockedUntil: null,
    });

    const wallet = await walletRepo.save({
      walletId: randomUUID(),
      userId: user.userId,
      currency: 'EGP',
      availableBalance: initialAvailable,
      heldBalance: '0.00',
    });

    if (initialAvailable !== '0.00') {
      await ledgerRepo.append({
        walletId: wallet.walletId,
        triggerId: randomUUID(),
        entryType: 'TopUp',
        amount: initialAvailable,
        referenceCode: `SEED-${randomUUID().slice(0, 8)}`,
      });
    }

    return { user, walletId: wallet.walletId };
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await moduleRef.init();

    db = moduleRef.get<DrizzleDb>(getDrizzleToken());
    userRepo = moduleRef.get(UserRepository);
    walletRepo = moduleRef.get(WalletRepository);
    ledgerRepo = moduleRef.get(LedgerEntryRepository);
    platformLedgerRepo = moduleRef.get(PlatformLedgerRepository);
    auditService = moduleRef.get(AuditService);
    walletsService = moduleRef.get(WalletsService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  describe('Hard Case 4 — Mandatory Real PostgreSQL Concurrency', () => {
    it('allows exactly one 352.50 EGP hold out of 400.00 EGP under simultaneous transactions, leaving 47.50 available and 352.50 held', async () => {
      const { user, walletId } = await seedFundedWallet('400.00');
      const triggerA = randomUUID();
      const triggerB = randomUUID();

      const results = await Promise.allSettled([
        db.transaction((txA) =>
          walletsService.placeHold(walletId, '352.50', triggerA, txA, {
            referenceCode: 'HC4-PAY-A',
            actor: { actorRole: Role.Customer, actorId: user.userId },
          }),
        ),
        db.transaction((txB) =>
          walletsService.placeHold(walletId, '352.50', triggerB, txB, {
            referenceCode: 'HC4-PAY-B',
            actor: { actorRole: Role.Customer, actorId: user.userId },
          }),
        ),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toBeInstanceOf(InsufficientFundsException);

      const computed = await ledgerRepo.computeBalances(walletId);
      expect(computed).toEqual({
        availableBalance: '47.50',
        heldBalance: '352.50',
      });

      const materialized = await walletRepo.findById(walletId);
      expect(materialized?.availableBalance).toBe('47.50');
      expect(materialized?.heldBalance).toBe('352.50');

      const entries = await db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.walletId, walletId));
      const holdRows = entries.filter((e) => e.entryType === 'Hold');
      expect(holdRows).toHaveLength(1);
      expect(holdRows[0]?.amount).toBe('-352.50');

      const walletAudits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, walletId));
      expect(walletAudits).toHaveLength(1);
    });

    it('proves second transaction blocks on PostgreSQL FOR UPDATE lock and observes committed 47.50 balance before failing', async () => {
      const { walletId } = await seedFundedWallet('400.00');
      const triggerA = randomUUID();
      const triggerB = randomUUID();

      let signalTxAHeld!: () => void;
      const txAHeld = new Promise<void>((resolve) => {
        signalTxAHeld = resolve;
      });

      const txAPromise = db.transaction(async (txA) => {
        await walletsService.placeHold(walletId, '352.50', triggerA, txA);
        signalTxAHeld();
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      await txAHeld;

      const txBPromise = db.transaction((txB) =>
        walletsService.placeHold(walletId, '352.50', triggerB, txB),
      );

      const [resA, resB] = await Promise.allSettled([txAPromise, txBPromise]);
      expect(resA.status).toBe('fulfilled');
      expect(resB.status).toBe('rejected');
      if (resB.status === 'rejected') {
        expect(resB.reason).toBeInstanceOf(InsufficientFundsException);
      }

      expect(await ledgerRepo.computeBalances(walletId)).toEqual({
        availableBalance: '47.50',
        heldBalance: '352.50',
      });
    });
  });

  describe('Concurrent Duplicate Operations & Lock Serialization (Real PostgreSQL)', () => {
    it('serializes concurrent duplicate placeHold, finalizeCharge, releaseHold, finalize-vs-release, and creditCommission', async () => {
      // 1. Concurrent duplicate placeHold -> 1 x success, 1 x 409
      const { walletId: walletHoldDup } = await seedFundedWallet('500.00');
      const dupHoldTrigger = randomUUID();
      const holdRace = await Promise.allSettled([
        db.transaction((tx) =>
          walletsService.placeHold(walletHoldDup, '100.00', dupHoldTrigger, tx),
        ),
        db.transaction((tx) =>
          walletsService.placeHold(walletHoldDup, '100.00', dupHoldTrigger, tx),
        ),
      ]);
      expect(holdRace.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const holdRejected = holdRace.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(holdRejected).toHaveLength(1);
      expect(holdRejected[0]?.reason).toBeInstanceOf(ConflictException);

      // 2. Concurrent duplicate finalizeCharge on the 100.00 hold -> 1 x success, 1 x 409
      const finalizeRace = await Promise.allSettled([
        db.transaction((tx) =>
          walletsService.finalizeCharge(
            walletHoldDup,
            '100.00',
            '2.00',
            dupHoldTrigger,
            tx,
          ),
        ),
        db.transaction((tx) =>
          walletsService.finalizeCharge(
            walletHoldDup,
            '100.00',
            '2.00',
            dupHoldTrigger,
            tx,
          ),
        ),
      ]);
      expect(
        finalizeRace.filter((r) => r.status === 'fulfilled'),
      ).toHaveLength(1);
      const finalizeRejected = finalizeRace.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(finalizeRejected).toHaveLength(1);
      expect(finalizeRejected[0]?.reason).toBeInstanceOf(ConflictException);

      // 3. Concurrent duplicate releaseHold -> 1 x success, 1 x 409
      const { walletId: walletRelease } = await seedFundedWallet('300.00');
      const releaseTrigger = randomUUID();
      await db.transaction((tx) =>
        walletsService.placeHold(walletRelease, '120.00', releaseTrigger, tx),
      );
      const releaseRace = await Promise.allSettled([
        db.transaction((tx) =>
          walletsService.releaseHold(walletRelease, '120.00', releaseTrigger, tx),
        ),
        db.transaction((tx) =>
          walletsService.releaseHold(walletRelease, '120.00', releaseTrigger, tx),
        ),
      ]);
      expect(releaseRace.filter((r) => r.status === 'fulfilled')).toHaveLength(
        1,
      );
      const releaseRejected = releaseRace.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(releaseRejected).toHaveLength(1);
      expect(releaseRejected[0]?.reason).toBeInstanceOf(ConflictException);

      // 4. Concurrent finalizeCharge vs releaseHold on same hold -> 1 x success, 1 x 409
      const raceTrigger = randomUUID();
      await db.transaction((tx) =>
        walletsService.placeHold(walletRelease, '150.00', raceTrigger, tx),
      );
      const mixedRace = await Promise.allSettled([
        db.transaction((tx) =>
          walletsService.finalizeCharge(
            walletRelease,
            '150.00',
            '5.00',
            raceTrigger,
            tx,
          ),
        ),
        db.transaction((tx) =>
          walletsService.releaseHold(walletRelease, '150.00', raceTrigger, tx),
        ),
      ]);
      expect(mixedRace.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const mixedRejected = mixedRace.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(mixedRejected).toHaveLength(1);
      expect(mixedRejected[0]?.reason).toBeInstanceOf(ConflictException);

      // 5. Concurrent duplicate creditCommission -> 1 x success, 1 x 409
      const { walletId: agentWalletId } = await seedFundedWallet(
        '0.00',
        Role.Agent,
      );
      const commTrigger = randomUUID();
      const commRace = await Promise.allSettled([
        db.transaction((tx) =>
          walletsService.creditCommission(agentWalletId, '15.00', commTrigger, tx),
        ),
        db.transaction((tx) =>
          walletsService.creditCommission(agentWalletId, '15.00', commTrigger, tx),
        ),
      ]);
      expect(commRace.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const commRejected = commRace.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(commRejected).toHaveLength(1);
      expect(commRejected[0]?.reason).toBeInstanceOf(ConflictException);
      expect(await ledgerRepo.computeBalances(agentWalletId)).toEqual({
        availableBalance: '15.00',
        heldBalance: '0.00',
      });
    });
  });

  describe('Accounting Accuracy, Platform Fee Income, Hold Ownership & Rollbacks', () => {
    it('finalizes principal + fee into FEE_INCOME platform account, supports zero-fee promos, and records required audit logs', async () => {
      const feeAccountBefore =
        await platformLedgerRepo.computeBalance('FEE_INCOME');
      const feeAccount =
        await platformLedgerRepo.findAccountByCode('FEE_INCOME');
      expect(feeAccount).not.toBeNull();

      const { user: customer, walletId } = await seedFundedWallet('400.00');
      const payTrigger = randomUUID();

      await db.transaction((tx) =>
        walletsService.placeHold(walletId, '352.50', payTrigger, tx, {
          referenceCode: `PAY-${payTrigger.slice(0, 8)}`,
          actor: { actorRole: Role.Customer, actorId: customer.userId },
        }),
      );

      const finalized = await db.transaction((tx) =>
        walletsService.finalizeCharge(
          walletId,
          '352.50',
          '2.50',
          payTrigger,
          tx,
          { referenceCode: `PAY-${payTrigger.slice(0, 8)}` },
        ),
      );

      expect(finalized.debitEntry.amount).toBe('-350.00');
      expect(finalized.feeEntry?.amount).toBe('-2.50');
      expect(finalized.platformFeeEntry?.amount).toBe('2.50');
      expect(finalized.balances).toEqual({
        availableBalance: '47.50',
        heldBalance: '0.00',
      });

      const feeAccountAfter =
        await platformLedgerRepo.computeBalance('FEE_INCOME');
      expect(subtractMoney(feeAccountAfter, feeAccountBefore)).toBe('2.50');

      const platformAudits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetEntity, AUDIT_TARGET_ENTITIES.PlatformAccount),
            eq(auditLogs.targetId, feeAccount!.accountId),
          ),
        );
      expect(
        platformAudits.some(
          (a) =>
            (a.newValue as Record<string, unknown> | null)?.triggerId ===
            payTrigger,
        ),
      ).toBe(true);

      // Zero-fee payment on remaining funds (totalAmount = 40.00, feeAmount = 0.00)
      const zeroFeeTrigger = randomUUID();
      await db.transaction((tx) =>
        walletsService.placeHold(walletId, '40.00', zeroFeeTrigger, tx),
      );
      const zeroFeeResult = await db.transaction((tx) =>
        walletsService.finalizeCharge(
          walletId,
          '40.00',
          '0.00',
          zeroFeeTrigger,
          tx,
        ),
      );
      expect(zeroFeeResult.debitEntry.amount).toBe('-40.00');
      expect(zeroFeeResult.feeEntry).toBeNull();
      expect(zeroFeeResult.platformFeeEntry).toBeNull();
      expect(zeroFeeResult.balances).toEqual({
        availableBalance: '7.50',
        heldBalance: '0.00',
      });
      expect(
        await db
          .select()
          .from(platformLedgerEntries)
          .where(eq(platformLedgerEntries.triggerId, zeroFeeTrigger)),
      ).toHaveLength(0);
      expect(await platformLedgerRepo.computeBalance('FEE_INCOME')).toBe(
        feeAccountAfter,
      );
    });

    it('enforces trigger-specific hold ownership when multiple holds coexist on one wallet', async () => {
      const { walletId } = await seedFundedWallet('500.00');
      const triggerA = randomUUID();
      const triggerB = randomUUID();
      const unrelatedTrigger = randomUUID();

      await db.transaction(async (tx) => {
        await walletsService.placeHold(walletId, '100.00', triggerA, tx);
        await walletsService.placeHold(walletId, '200.00', triggerB, tx);
      });

      // Payment A must NOT finalize or release Payment B's 200.00 amount
      await expect(
        db.transaction((tx) =>
          walletsService.finalizeCharge(walletId, '200.00', '0.00', triggerA, tx),
        ),
      ).rejects.toThrow(ConflictException);

      await expect(
        db.transaction((tx) =>
          walletsService.releaseHold(walletId, '200.00', triggerA, tx),
        ),
      ).rejects.toThrow(ConflictException);

      // Unrelated trigger C must NOT finalize against aggregate held funds
      await expect(
        db.transaction((tx) =>
          walletsService.finalizeCharge(
            walletId,
            '100.00',
            '0.00',
            unrelatedTrigger,
            tx,
          ),
        ),
      ).rejects.toThrow(ConflictException);

      // Payment A finalizes its own 100.00; Payment B can still release its own 200.00
      await db.transaction((tx) =>
        walletsService.finalizeCharge(walletId, '100.00', '0.00', triggerA, tx),
      );
      await db.transaction((tx) =>
        walletsService.releaseHold(walletId, '200.00', triggerB, tx),
      );

      expect(await ledgerRepo.computeBalances(walletId)).toEqual({
        availableBalance: '400.00',
        heldBalance: '0.00',
      });
    });

    it('handles releaseHold and creditCommission (including zero-commission audit without ledger row) and rolls back atomically on caller abort', async () => {
      const { walletId: customerWallet } = await seedFundedWallet('400.00');
      const relTrigger = randomUUID();

      await db.transaction((tx) =>
        walletsService.placeHold(customerWallet, '352.50', relTrigger, tx),
      );
      await db.transaction((tx) =>
        walletsService.releaseHold(customerWallet, '352.50', relTrigger, tx),
      );

      expect(await ledgerRepo.computeBalances(customerWallet)).toEqual({
        availableBalance: '400.00',
        heldBalance: '0.00',
      });
      await expect(
        db.transaction((tx) =>
          walletsService.releaseHold(customerWallet, '352.50', relTrigger, tx),
        ),
      ).rejects.toThrow(ConflictException);
      await expect(
        db.transaction((tx) =>
          walletsService.finalizeCharge(
            customerWallet,
            '352.50',
            '2.50',
            relTrigger,
            tx,
          ),
        ),
      ).rejects.toThrow(ConflictException);

      // Agent commission: positive + zero promotional commission
      const { walletId: agentWallet } = await seedFundedWallet(
        '0.00',
        Role.Agent,
      );
      const posCommTrigger = randomUUID();
      const zeroCommTrigger = randomUUID();

      const commEntry = await db.transaction((tx) =>
        walletsService.creditCommission(
          agentWallet,
          '12.25',
          posCommTrigger,
          tx,
        ),
      );
      expect(commEntry?.amount).toBe('12.25');

      const zeroCommEntry = await db.transaction((tx) =>
        walletsService.creditCommission(
          agentWallet,
          '0.00',
          zeroCommTrigger,
          tx,
          { reason: 'Promotional 0.00 commission biller payment' },
        ),
      );
      expect(zeroCommEntry).toBeNull();
      expect(await ledgerRepo.computeBalances(agentWallet)).toEqual({
        availableBalance: '12.25',
        heldBalance: '0.00',
      });
      expect(
        await ledgerRepo.findByWalletAndTrigger(agentWallet, zeroCommTrigger),
      ).toHaveLength(0);

      const agentAudits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, agentWallet));
      expect(agentAudits).toHaveLength(2);

      // Atomic caller rollback across wallet ledger, platform ledger, materialized wallet, and audits
      const rollbackTrigger = randomUUID();
      await db.transaction((tx) =>
        walletsService.placeHold(customerWallet, '102.50', rollbackTrigger, tx),
      );
      const feeBeforeRollback =
        await platformLedgerRepo.computeBalance('FEE_INCOME');

      await expect(
        db.transaction(async (tx) => {
          await walletsService.finalizeCharge(
            customerWallet,
            '102.50',
            '2.50',
            rollbackTrigger,
            tx,
          );
          throw new CallerAbortSentinel('Rollback everything');
        }),
      ).rejects.toThrow(CallerAbortSentinel);

      expect(await ledgerRepo.computeBalances(customerWallet)).toEqual({
        availableBalance: '297.50',
        heldBalance: '102.50',
      });
      expect((await walletRepo.findById(customerWallet))?.heldBalance).toBe(
        '102.50',
      );
      expect(
        await ledgerRepo.existsByTriggerAndType(
          customerWallet,
          rollbackTrigger,
          'Debit',
        ),
      ).toBe(false);
      expect(
        await db
          .select()
          .from(platformLedgerEntries)
          .where(eq(platformLedgerEntries.triggerId, rollbackTrigger)),
      ).toHaveLength(0);
      expect(await platformLedgerRepo.computeBalance('FEE_INCOME')).toBe(
        feeBeforeRollback,
      );
    });
  });

  describe('F-03 Lock-Inversion Deadlock Regression (Real PostgreSQL)', () => {
    it('completes overlapping user->wallet (topUpByCard / findForUpdate) and wallet->audit->users(FK KEY SHARE) (placeHold) without 40P01 deadlock', async () => {
      const { user, walletId } = await seedFundedWallet('500.00');
      const holdTriggerId = randomUUID();

      let signalTxALockedUser!: () => void;
      const txALockedUser = new Promise<void>((resolve) => {
        signalTxALockedUser = resolve;
      });

      let signalTxBReadyForAudit!: (pid: number) => void;
      const txBReadyForAudit = new Promise<number>((resolve) => {
        signalTxBReadyForAudit = resolve;
      });

      let signalAllowTxBAudit!: () => void;
      const allowTxBAudit = new Promise<void>((resolve) => {
        signalAllowTxBAudit = resolve;
      });

      const originalFindForUpdate = userRepo.findForUpdate.bind(userRepo);
      let userLockIntercepted = false;
      vi.spyOn(userRepo, 'findForUpdate').mockImplementation(
        async (userId, tx) => {
          const locked = await originalFindForUpdate(userId, tx);
          if (!userLockIntercepted && userId === user.userId) {
            userLockIntercepted = true;
            signalTxALockedUser();
            await txBReadyForAudit;
          }
          return locked;
        },
      );

      const originalLogAction = auditService.logAction.bind(auditService);
      let auditIntercepted = false;
      vi.spyOn(auditService, 'logAction').mockImplementation(
        async (input, tx) => {
          if (
            !auditIntercepted &&
            tx &&
            (input.newValue as Record<string, unknown> | null)?.operation ===
              'placeHold'
          ) {
            auditIntercepted = true;
            const pidRes = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
            const txBPid = Number(pidRes.rows[0]?.pid);
            signalTxBReadyForAudit(txBPid);
            await allowTxBAudit;
          }
          return originalLogAction(input, tx);
        },
      );

      const txAPromise = walletsService.topUpByCard(user.userId, {
        amount: '200.00',
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: '123',
      });

      await txALockedUser;

      const txBPromise = db.transaction((txB) =>
        walletsService.placeHold(walletId, '150.00', holdTriggerId, txB, {
          referenceCode: 'F03-HOLD-CARD',
          actor: { actorRole: Role.Customer, actorId: user.userId },
        }),
      );

      try {
        const txBPid = await txBReadyForAudit;
        const txABlocked = await waitUntilBlockedByPid(db, txBPid);
        expect(txABlocked).toBe(true);
      } finally {
        signalAllowTxBAudit();
      }

      const [topUpRes, holdEntry] = await Promise.all([txAPromise, txBPromise]);
      expect(topUpRes.status).toBe('Completed');
      expect(holdEntry.entryType).toBe('Hold');

      const computed = await ledgerRepo.computeBalances(walletId);
      expect(computed).toEqual({
        availableBalance: '550.00',
        heldBalance: '150.00',
      });

      const materialized = await walletRepo.findById(walletId);
      expect(materialized?.availableBalance).toBe('550.00');
      expect(materialized?.heldBalance).toBe('150.00');

      const entries = await db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.walletId, walletId));
      expect(entries).toHaveLength(3);
      expect(entries.filter((e) => e.entryType === 'TopUp')).toHaveLength(2);
      expect(entries.filter((e) => e.entryType === 'Hold')).toHaveLength(1);

      const audits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, walletId));
      expect(audits).toHaveLength(2);
    });

    it('completes overlapping multi-user->wallet (topUpByAgentCash / findManyForUpdate) and wallet->audit->users(FK KEY SHARE) (placeHold) without 40P01 deadlock', async () => {
      const { user: agent } = await seedFundedWallet('0.00', Role.Agent);
      const { user: customer, walletId: customerWalletId } =
        await seedFundedWallet('500.00', Role.Customer);
      const holdTriggerId = randomUUID();

      let signalTxALockedUsers!: () => void;
      const txALockedUsers = new Promise<void>((resolve) => {
        signalTxALockedUsers = resolve;
      });

      let signalTxBReadyForAudit!: (pid: number) => void;
      const txBReadyForAudit = new Promise<number>((resolve) => {
        signalTxBReadyForAudit = resolve;
      });

      let signalAllowTxBAudit!: () => void;
      const allowTxBAudit = new Promise<void>((resolve) => {
        signalAllowTxBAudit = resolve;
      });

      const originalFindManyForUpdate =
        userRepo.findManyForUpdate.bind(userRepo);
      let usersLockIntercepted = false;
      vi.spyOn(userRepo, 'findManyForUpdate').mockImplementation(
        async (userIds, tx) => {
          const locked = await originalFindManyForUpdate(userIds, tx);
          if (!usersLockIntercepted && userIds.includes(customer.userId)) {
            usersLockIntercepted = true;
            signalTxALockedUsers();
            await txBReadyForAudit;
          }
          return locked;
        },
      );

      const originalLogAction = auditService.logAction.bind(auditService);
      let auditIntercepted = false;
      vi.spyOn(auditService, 'logAction').mockImplementation(
        async (input, tx) => {
          if (
            !auditIntercepted &&
            tx &&
            (input.newValue as Record<string, unknown> | null)?.operation ===
              'placeHold'
          ) {
            auditIntercepted = true;
            const pidRes = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
            const txBPid = Number(pidRes.rows[0]?.pid);
            signalTxBReadyForAudit(txBPid);
            await allowTxBAudit;
          }
          return originalLogAction(input, tx);
        },
      );

      const txAPromise = walletsService.topUpByAgentCash(agent.userId, {
        targetUserId: customer.userId,
        amount: '100.00',
      });

      await txALockedUsers;

      const txBPromise = db.transaction((txB) =>
        walletsService.placeHold(
          customerWalletId,
          '150.00',
          holdTriggerId,
          txB,
          {
            referenceCode: 'F03-HOLD-CASH',
            actor: { actorRole: Role.Customer, actorId: customer.userId },
          },
        ),
      );

      try {
        const txBPid = await txBReadyForAudit;
        const txABlocked = await waitUntilBlockedByPid(db, txBPid);
        expect(txABlocked).toBe(true);
      } finally {
        signalAllowTxBAudit();
      }

      const [cashRes, holdEntry] = await Promise.all([txAPromise, txBPromise]);
      expect(cashRes.status).toBe('Completed');
      expect(holdEntry.entryType).toBe('Hold');

      const computed = await ledgerRepo.computeBalances(customerWalletId);
      expect(computed).toEqual({
        availableBalance: '450.00',
        heldBalance: '150.00',
      });

      const materialized = await walletRepo.findById(customerWalletId);
      expect(materialized?.availableBalance).toBe('450.00');
      expect(materialized?.heldBalance).toBe('150.00');

      const entries = await db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.walletId, customerWalletId));
      expect(entries).toHaveLength(3);
      expect(entries.filter((e) => e.entryType === 'TopUp')).toHaveLength(2);
      expect(entries.filter((e) => e.entryType === 'Hold')).toHaveLength(1);

      const audits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, customerWalletId));
      expect(audits).toHaveLength(2);
    });
  });
});
