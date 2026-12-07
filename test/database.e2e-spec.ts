import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { AppModule } from '../src/app.module.js';
import type { DrizzleDb, DrizzleTx } from '../src/database/db.types.js';
import {
  auditLogs,
  ledgerEntries,
  notifications,
  wallets,
} from '../src/database/schema/index.js';
import { LedgerEntryRepository } from '../src/modules/accounts-wallet/repositories/ledger-entry.repository.js';
import { UserRepository } from '../src/modules/accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../src/modules/accounts-wallet/repositories/wallet.repository.js';
import { AuditLogRepository } from '../src/modules/audit/repositories/audit-log.repository.js';
import { BillerServiceRepository } from '../src/modules/biller-catalog/repositories/biller-service.repository.js';
import { BillerRepository } from '../src/modules/biller-catalog/repositories/biller.repository.js';
import { PaymentRepository } from '../src/modules/payment-processing/repositories/payment.repository.js';

class RollbackSentinel extends Error {}

function getErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  const cause = (err as { cause?: unknown }).cause;
  const causeMsg = cause instanceof Error ? cause.message : '';
  return `${err.message} ${causeMsg}`.trim();
}

async function withRollback(
  db: DrizzleDb,
  fn: (tx: DrizzleTx) => Promise<void>,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await fn(tx);
      throw new RollbackSentinel();
    });
  } catch (err) {
    if (err instanceof RollbackSentinel) {
      return;
    }
    throw err;
  }
}

async function expectPgFailure(
  tx: DrizzleTx,
  fn: (sp: DrizzleTx) => Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let caught: unknown;
  try {
    await tx.transaction(async (sp) => {
      await fn(sp);
    });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  expect(getErrorMessage(caught)).toMatch(pattern);
}

describe('PostgreSQL Repositories & Constraints (e2e)', () => {
  let moduleRef: TestingModule;
  let db: DrizzleDb;
  let userRepo: UserRepository;
  let walletRepo: WalletRepository;
  let ledgerRepo: LedgerEntryRepository;
  let billerRepo: BillerRepository;
  let serviceRepo: BillerServiceRepository;
  let paymentRepo: PaymentRepository;
  let auditRepo: AuditLogRepository;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await moduleRef.init();

    db = moduleRef.get<DrizzleDb>(getDrizzleToken());
    userRepo = moduleRef.get(UserRepository);
    walletRepo = moduleRef.get(WalletRepository);
    ledgerRepo = moduleRef.get(LedgerEntryRepository);
    billerRepo = moduleRef.get(BillerRepository);
    serviceRepo = moduleRef.get(BillerServiceRepository);
    paymentRepo = moduleRef.get(PaymentRepository);
    auditRepo = moduleRef.get(AuditLogRepository);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('persists users & wallets, performs case-insensitive email lookup, locks wallet row, and enforces non-negative CHECK', async () => {
    await withRollback(db, async (tx) => {
      const user = await userRepo.save(
        {
          fullName: 'Sara Ahmed',
          phoneNumber: '+201009998877',
          email: 'Sara.Test@Example.com',
          passwordHash: 'hashed-secret',
          role: 'Customer',
        },
        tx,
      );

      const found = await userRepo.findByEmailOrPhone(
        'sara.test@example.com',
        '+201000000000',
        tx,
      );
      expect(found?.userId).toBe(user.userId);

      const wallet = await walletRepo.save({ userId: user.userId }, tx);
      expect(wallet.currency).toBe('EGP');
      expect(wallet.availableBalance).toBe('0.00');

      const byUser = await walletRepo.findByUserId(user.userId, tx);
      expect(byUser?.walletId).toBe(wallet.walletId);

      const locked = await walletRepo.findForUpdate(wallet.walletId, tx);
      expect(locked?.walletId).toBe(wallet.walletId);

      await expectPgFailure(
        tx,
        (sp) =>
          sp
            .update(wallets)
            .set({ availableBalance: '-1.00' })
            .where(eq(wallets.walletId, wallet.walletId)),
        /wallets_available_balance_non_negative|check constraint/i,
      );
    });
  });

  it('computes exact decimal available and held balances across all ledger entry types', async () => {
    await withRollback(db, async (tx) => {
      const user = await userRepo.save(
        {
          fullName: 'Ledger User',
          phoneNumber: '+201001112233',
          email: 'ledger@example.com',
          passwordHash: 'hash',
        },
        tx,
      );
      const wallet = await walletRepo.save({ userId: user.userId }, tx);
      const triggerId = '00000000-0000-4000-8000-000000000001';

      await ledgerRepo.append(
        {
          walletId: wallet.walletId,
          triggerId,
          entryType: 'TopUp',
          amount: '1000.00',
          referenceCode: 'TOP-1',
        },
        tx,
      );
      await ledgerRepo.append(
        {
          walletId: wallet.walletId,
          triggerId,
          entryType: 'Hold',
          amount: '-352.50',
          referenceCode: 'PAY-1',
        },
        tx,
      );

      expect(await ledgerRepo.computeBalances(wallet.walletId, tx)).toEqual({
        availableBalance: '647.50',
        heldBalance: '352.50',
      });

      await ledgerRepo.append(
        {
          walletId: wallet.walletId,
          triggerId,
          entryType: 'Debit',
          amount: '-350.00',
          referenceCode: 'PAY-1',
        },
        tx,
      );
      await ledgerRepo.append(
        {
          walletId: wallet.walletId,
          triggerId,
          entryType: 'Fee',
          amount: '-2.50',
          referenceCode: 'PAY-1',
        },
        tx,
      );

      expect(await ledgerRepo.computeBalances(wallet.walletId, tx)).toEqual({
        availableBalance: '647.50',
        heldBalance: '0.00',
      });

      await ledgerRepo.append(
        {
          walletId: wallet.walletId,
          triggerId,
          entryType: 'Hold',
          amount: '-100.00',
          referenceCode: 'PAY-2',
        },
        tx,
      );
      await ledgerRepo.append(
        {
          walletId: wallet.walletId,
          triggerId,
          entryType: 'Release',
          amount: '100.00',
          referenceCode: 'PAY-2',
        },
        tx,
      );

      expect(await ledgerRepo.computeBalances(wallet.walletId, tx)).toEqual({
        availableBalance: '647.50',
        heldBalance: '0.00',
      });

      await ledgerRepo.append(
        {
          walletId: wallet.walletId,
          triggerId,
          entryType: 'Commission',
          amount: '1.00',
          referenceCode: 'COM-1',
        },
        tx,
      );
      await ledgerRepo.append(
        {
          walletId: wallet.walletId,
          triggerId,
          entryType: 'Refund',
          amount: '50.00',
          referenceCode: 'REF-1',
        },
        tx,
      );

      expect(await ledgerRepo.computeBalances(wallet.walletId, tx)).toEqual({
        availableBalance: '698.50',
        heldBalance: '0.00',
      });
    });
  });

  it('executes PaymentRepository queries (reference lookup, Cairo daily sum, attempt count, optimistic lock, row lock)', async () => {
    await withRollback(db, async (tx) => {
      const user = await userRepo.save(
        {
          fullName: 'Payer One',
          phoneNumber: '+201002223344',
          email: 'payer@example.com',
          passwordHash: 'hash',
        },
        tx,
      );
      const biller = await billerRepo.save(
        { name: 'ElectroCo-E2E', category: 'Electricity', isActive: true },
        tx,
      );
      const service = await serviceRepo.save(
        {
          billerId: biller.billerId,
          serviceName: 'Electricity bills',
          requiredFieldsSchema: { meter_number: 'string' },
          isActive: true,
        },
        tx,
      );

      const createdAt = new Date('2026-12-08T10:00:00.000Z');
      const p1 = await paymentRepo.save(
        {
          idempotencyKey: 'idem-e2e-1',
          paymentReference: 'PAY-TEST-001',
          customerId: user.userId,
          serviceId: service.serviceId,
          customerIdentifier: 'MTR-1',
          billAmount: '350.00',
          serviceFee: '2.50',
          totalAmount: '352.50',
          status: 'Completed',
          createdAt,
        },
        tx,
      );
      await paymentRepo.save(
        {
          idempotencyKey: 'idem-e2e-2',
          paymentReference: 'PAY-TEST-002',
          customerId: user.userId,
          serviceId: service.serviceId,
          customerIdentifier: 'MTR-2',
          billAmount: '125.50',
          serviceFee: '2.50',
          totalAmount: '128.00',
          status: 'FundsHeld',
          createdAt,
        },
        tx,
      );
      await paymentRepo.save(
        {
          idempotencyKey: 'idem-e2e-3',
          paymentReference: 'PAY-TEST-003',
          customerId: user.userId,
          serviceId: service.serviceId,
          customerIdentifier: 'MTR-3',
          billAmount: '999.00',
          serviceFee: '2.50',
          totalAmount: '1001.50',
          status: 'Rejected',
          createdAt,
        },
        tx,
      );

      const byRef = await paymentRepo.findByReference('  pay-test-001  ', tx);
      expect(byRef?.paymentId).toBe(p1.paymentId);

      const locked = await paymentRepo.findForUpdate(p1.paymentId, tx);
      expect(locked?.paymentId).toBe(p1.paymentId);

      expect(
        await paymentRepo.sumDailyAmount(user.userId, '2026-12-08', tx),
      ).toBe('475.50');

      expect(
        await paymentRepo.countRecentAttempts(
          user.userId,
          new Date('2026-12-08T09:00:00.000Z'),
          tx,
        ),
      ).toBe(3);

      const updated = await paymentRepo.updateWithVersion(
        p1.paymentId,
        1,
        { status: 'SentToBiller' },
        tx,
      );
      expect(updated?.version).toBe(2);
      expect(updated?.status).toBe('SentToBiller');

      const stale = await paymentRepo.updateWithVersion(
        p1.paymentId,
        1,
        { status: 'Completed' },
        tx,
      );
      expect(stale).toBeNull();
    });
  });

  it('filters out inactive billers and billers with zero active services in findActiveWithServices', async () => {
    await withRollback(db, async (tx) => {
      const activeBiller = await billerRepo.save(
        { name: 'ActiveCo-E2E', category: 'Water', isActive: true },
        tx,
      );
      await serviceRepo.save(
        {
          billerId: activeBiller.billerId,
          serviceName: 'Active Water',
          requiredFieldsSchema: { account_number: 'string' },
          isActive: true,
        },
        tx,
      );
      await serviceRepo.save(
        {
          billerId: activeBiller.billerId,
          serviceName: 'Disabled Water',
          requiredFieldsSchema: { account_number: 'string' },
          isActive: false,
        },
        tx,
      );

      const noActiveServicesBiller = await billerRepo.save(
        { name: 'EmptyCo-E2E', category: 'Internet', isActive: true },
        tx,
      );
      await serviceRepo.save(
        {
          billerId: noActiveServicesBiller.billerId,
          serviceName: 'Disabled Net',
          requiredFieldsSchema: { line: 'string' },
          isActive: false,
        },
        tx,
      );

      const inactiveBiller = await billerRepo.save(
        { name: 'InactiveCo-E2E', category: 'Mobile', isActive: false },
        tx,
      );
      await serviceRepo.save(
        {
          billerId: inactiveBiller.billerId,
          serviceName: 'Active TopUp',
          requiredFieldsSchema: { phone: 'string' },
          isActive: true,
        },
        tx,
      );

      const activeList = await billerRepo.findActiveWithServices(tx);
      const matched = activeList.find(
        (b) => b.billerId === activeBiller.billerId,
      );
      expect(matched).toBeDefined();
      expect(matched?.services).toHaveLength(1);
      expect(matched?.services[0]?.serviceName).toBe('Active Water');

      expect(
        activeList.some((b) => b.billerId === noActiveServicesBiller.billerId),
      ).toBe(false);
      expect(
        activeList.some((b) => b.billerId === inactiveBiller.billerId),
      ).toBe(false);
    });
  });

  it('enforces append-only triggers on ledger_entries & audit_logs and retry_count CHECK on notifications', async () => {
    await withRollback(db, async (tx) => {
      const user = await userRepo.save(
        {
          fullName: 'Audit User',
          phoneNumber: '+201003334455',
          email: 'audit@example.com',
          passwordHash: 'hash',
        },
        tx,
      );
      const wallet = await walletRepo.save({ userId: user.userId }, tx);

      const entry = await ledgerRepo.append(
        {
          walletId: wallet.walletId,
          triggerId: '00000000-0000-4000-8000-000000000002',
          entryType: 'TopUp',
          amount: '50.00',
          referenceCode: 'TOP-2',
        },
        tx,
      );
      const audit = await auditRepo.append(
        {
          actorId: user.userId,
          actorRole: 'Customer',
          actionType: 'MoneyMovement',
          targetEntity: 'wallet',
          targetId: wallet.walletId,
          reason: 'Top-up test',
        },
        tx,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          sp
            .update(ledgerEntries)
            .set({ amount: '999.00' })
            .where(eq(ledgerEntries.entryId, entry.entryId)),
        /append-only/i,
      );
      await expectPgFailure(
        tx,
        (sp) =>
          sp
            .delete(ledgerEntries)
            .where(eq(ledgerEntries.entryId, entry.entryId)),
        /append-only/i,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          sp
            .update(auditLogs)
            .set({ reason: 'tampered' })
            .where(eq(auditLogs.auditId, audit.auditId)),
        /append-only/i,
      );
      await expectPgFailure(
        tx,
        (sp) => sp.delete(auditLogs).where(eq(auditLogs.auditId, audit.auditId)),
        /append-only/i,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          sp.insert(notifications).values({
            userId: user.userId,
            channel: 'SMS',
            recipientAddress: '+201003334455',
            messageBody: 'Test',
            status: 'Pending',
            retryCount: 4,
          }),
        /notifications_retry_count_range|check constraint/i,
      );
    });
  });
});
