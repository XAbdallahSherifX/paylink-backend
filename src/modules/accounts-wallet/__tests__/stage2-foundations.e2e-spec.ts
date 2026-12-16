import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import { ledgerEntries } from '../../../database/schema/index.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import { LedgerEntryRepository } from '../repositories/ledger-entry.repository.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WalletTopUpRepository } from '../repositories/wallet-topup.repository.js';
import { WalletRepository } from '../repositories/wallet.repository.js';

class RollbackSentinel extends Error {}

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

describe('Stage 2 PostgreSQL Repository Foundations (e2e)', () => {
  let moduleRef: TestingModule;
  let db: DrizzleDb;
  let userRepo: UserRepository;
  let walletRepo: WalletRepository;
  let ledgerRepo: LedgerEntryRepository;
  let topUpRepo: WalletTopUpRepository;
  let billerRepo: BillerRepository;
  let serviceRepo: BillerServiceRepository;
  let paymentRepo: PaymentRepository;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await moduleRef.init();

    db = moduleRef.get<DrizzleDb>(getDrizzleToken());
    userRepo = moduleRef.get(UserRepository);
    walletRepo = moduleRef.get(WalletRepository);
    ledgerRepo = moduleRef.get(LedgerEntryRepository);
    topUpRepo = moduleRef.get(WalletTopUpRepository);
    billerRepo = moduleRef.get(BillerRepository);
    serviceRepo = moduleRef.get(BillerServiceRepository);
    paymentRepo = moduleRef.get(PaymentRepository);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('locks single and multiple user rows in deterministic ascending userId order', async () => {
    await withRollback(db, async (tx) => {
      const idHigh = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      const idLow = '00000000-0000-4000-8000-000000000901';
      const missingId = '00000000-0000-4000-8000-000000000999';

      const userHigh = await userRepo.save(
        {
          userId: idHigh,
          fullName: 'High UUID User',
          phoneNumber: '+201008880001',
          email: 'high.lock@paylink.eg',
          passwordHash: 'hash',
          role: Role.Agent,
        },
        tx,
      );
      const userLow = await userRepo.save(
        {
          userId: idLow,
          fullName: 'Low UUID User',
          phoneNumber: '+201008880002',
          email: 'low.lock@paylink.eg',
          passwordHash: 'hash',
          role: Role.Customer,
        },
        tx,
      );

      const lockedSingle = await userRepo.findForUpdate(userLow.userId, tx);
      expect(lockedSingle?.userId).toBe(userLow.userId);
      await expect(userRepo.findForUpdate(missingId, tx)).resolves.toBeNull();

      const lockedMany = await userRepo.findManyForUpdate(
        [userHigh.userId, userLow.userId, userHigh.userId],
        tx,
      );
      expect(lockedMany.map((u) => u.userId)).toEqual([
        userLow.userId,
        userHigh.userId,
      ]);
      await expect(userRepo.findManyForUpdate([], tx)).resolves.toEqual([]);
    });
  });

  it('detects ledger duplicates and orders identical-timestamp ledger entries deterministically by entryId DESC', async () => {
    await withRollback(db, async (tx) => {
      const user = await userRepo.save(
        {
          fullName: 'Deterministic Order User',
          phoneNumber: '+201008880003',
          email: 'order.test@paylink.eg',
          passwordHash: 'hash',
        },
        tx,
      );
      const wallet = await walletRepo.save({ userId: user.userId }, tx);
      const triggerId = '00000000-0000-4000-8000-000000001111';
      const sameTime = new Date('2026-12-16T10:00:00.000Z');

      const entryLowId = '00000000-0000-4000-8000-000000002001';
      const entryMidId = '00000000-0000-4000-8000-000000002002';
      const entryHighId = '00000000-0000-4000-8000-000000002003';

      await ledgerRepo.append(
        {
          entryId: entryLowId,
          walletId: wallet.walletId,
          triggerId,
          entryType: 'TopUp',
          amount: '100.00',
          referenceCode: 'TOP-1',
          createdAt: sameTime,
        },
        tx,
      );
      await ledgerRepo.append(
        {
          entryId: entryHighId,
          walletId: wallet.walletId,
          triggerId,
          entryType: 'Hold',
          amount: '-50.00',
          referenceCode: 'PAY-1',
          createdAt: sameTime,
        },
        tx,
      );
      await ledgerRepo.append(
        {
          entryId: entryMidId,
          walletId: wallet.walletId,
          triggerId,
          entryType: 'Release',
          amount: '50.00',
          referenceCode: 'PAY-1',
          createdAt: sameTime,
        },
        tx,
      );

      expect(
        await ledgerRepo.existsByTriggerAndType(
          wallet.walletId,
          triggerId,
          'Hold',
          tx,
        ),
      ).toBe(true);
      expect(
        await ledgerRepo.existsByTriggerAndType(
          wallet.walletId,
          triggerId,
          'Debit',
          tx,
        ),
      ).toBe(false);

      const page1 = await ledgerRepo.findByWalletId(wallet.walletId, 1, 2, tx);
      const page2 = await ledgerRepo.findByWalletId(wallet.walletId, 2, 2, tx);

      expect(page1.map((e) => e.entryId)).toEqual([entryHighId, entryMidId]);
      expect(page2.map((e) => e.entryId)).toEqual([entryLowId]);
    });
  });

  it('returns unified transaction history with empty wallets, top-ups, payments, rejected payments (zero synthetic rows), and agent/customer attribution', async () => {
    await withRollback(db, async (tx) => {
      const customer = await userRepo.save(
        {
          fullName: 'History Customer',
          phoneNumber: '+201008880004',
          email: 'history.customer@paylink.eg',
          passwordHash: 'hash',
          role: Role.Customer,
        },
        tx,
      );
      const customerWallet = await walletRepo.save(
        { userId: customer.userId },
        tx,
      );

      const agent = await userRepo.save(
        {
          fullName: 'History Agent',
          phoneNumber: '+201008880005',
          email: 'history.agent@paylink.eg',
          passwordHash: 'hash',
          role: Role.Agent,
        },
        tx,
      );
      const agentWallet = await walletRepo.save({ userId: agent.userId }, tx);

      // 1. Empty history check
      expect(
        await ledgerRepo.countUnifiedHistoryByWalletId(
          customerWallet.walletId,
          customer.userId,
          tx,
        ),
      ).toBe(0);
      expect(
        await ledgerRepo.findUnifiedHistoryByWalletId(
          customerWallet.walletId,
          customer.userId,
          1,
          20,
          tx,
        ),
      ).toEqual([]);

      const biller = await billerRepo.save(
        { name: 'ElectroCo-Stage2-E2E', category: 'Electricity', isActive: true },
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

      const t1 = new Date('2026-12-16T09:00:00.000Z');
      const t2 = new Date('2026-12-16T10:00:00.000Z'); // shared timestamp tie-breaker test

      // 2. Top-up at t1
      const topUp = await topUpRepo.save(
        {
          walletId: customerWallet.walletId,
          sourceType: 'SimulatedCard',
          amount: '1000.00',
          status: 'Completed',
          externalReference: 'SIM-OK-1',
          createdAt: t1,
        },
        tx,
      );
      const topUpEntry = await ledgerRepo.append(
        {
          entryId: '00000000-0000-4000-8000-000000003001',
          walletId: customerWallet.walletId,
          triggerId: topUp.topupId,
          entryType: 'TopUp',
          amount: '1000.00',
          referenceCode: 'TOP-20261216-0001',
          createdAt: t1,
        },
        tx,
      );

      // 3. Completed customer payment at t2 (higher UUID)
      const completedPayment = await paymentRepo.save(
        {
          paymentId: '00000000-0000-4000-8000-000000004002',
          idempotencyKey: 'stage2-hist-1',
          paymentReference: 'PAY-20261216-0001',
          customerId: customer.userId,
          serviceId: service.serviceId,
          customerIdentifier: 'MTR-1001',
          billAmount: '350.00',
          serviceFee: '2.50',
          totalAmount: '352.50',
          status: 'Completed',
          createdAt: t2,
        },
        tx,
      );
      const debitEntry = await ledgerRepo.append(
        {
          entryId: '00000000-0000-4000-8000-000000003003',
          walletId: customerWallet.walletId,
          triggerId: completedPayment.paymentId,
          entryType: 'Debit',
          amount: '-350.00',
          referenceCode: 'PAY-20261216-0001',
          createdAt: t2,
        },
        tx,
      );

      // 4. Direct customer Rejected payment at t2 (lower UUID, zero ledger entries)
      const customerRejected = await paymentRepo.save(
        {
          paymentId: '00000000-0000-4000-8000-000000004001',
          idempotencyKey: 'stage2-hist-2',
          paymentReference: 'PAY-20261216-0002',
          customerId: customer.userId,
          serviceId: service.serviceId,
          customerIdentifier: 'MTR-1001',
          billAmount: '900.00',
          serviceFee: '2.50',
          totalAmount: '902.50',
          status: 'Rejected',
          failureReason: 'Insufficient available balance',
          createdAt: t2,
        },
        tx,
      );

      // 5. Agent-assisted Rejected payment for same customer at t2 (must belong to Agent, NOT Customer)
      const agentRejected = await paymentRepo.save(
        {
          paymentId: '00000000-0000-4000-8000-000000004003',
          idempotencyKey: 'stage2-hist-3',
          paymentReference: 'PAY-20261216-0003',
          customerId: customer.userId,
          agentId: agent.userId,
          serviceId: service.serviceId,
          customerIdentifier: 'MTR-1002',
          billAmount: '200.00',
          serviceFee: '2.50',
          totalAmount: '202.50',
          status: 'Rejected',
          failureReason: 'Daily limit exceeded',
          createdAt: t2,
        },
        tx,
      );

      // Confirm zero synthetic ledger entries exist for rejected payments
      const rejectedLedgerRows = await tx
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.triggerId, customerRejected.paymentId));
      expect(rejectedLedgerRows).toEqual([]);

      // Customer unified count & deterministic pagination (pageSize=2)
      expect(
        await ledgerRepo.countUnifiedHistoryByWalletId(
          customerWallet.walletId,
          customer.userId,
          tx,
        ),
      ).toBe(3);

      const custPage1 = await ledgerRepo.findUnifiedHistoryByWalletId(
        customerWallet.walletId,
        customer.userId,
        1,
        2,
        tx,
      );
      const custPage2 = await ledgerRepo.findUnifiedHistoryByWalletId(
        customerWallet.walletId,
        customer.userId,
        2,
        2,
        tx,
      );

      expect(custPage1).toHaveLength(2);
      expect(custPage2).toHaveLength(1);

      // Tie-break at t2: customerRejected (sort_id 4001) > debitEntry (sort_id 3003)
      expect(custPage1[0]).toMatchObject({
        recordType: 'RejectedPayment',
        entryId: null,
        triggerId: customerRejected.paymentId,
        referenceCode: 'PAY-20261216-0002',
        transactionType: 'Payment',
        ledgerAmount: null,
        billerName: 'ElectroCo-Stage2-E2E',
        billAmount: '900.00',
        serviceFee: '2.50',
        totalAmount: '902.50',
        status: 'Rejected',
        failureReason: 'Insufficient available balance',
        sourceType: null,
      });

      expect(custPage1[1]).toMatchObject({
        recordType: 'LedgerEntry',
        entryId: debitEntry.entryId,
        triggerId: completedPayment.paymentId,
        referenceCode: 'PAY-20261216-0001',
        transactionType: 'Debit',
        ledgerAmount: '-350.00',
        billerName: 'ElectroCo-Stage2-E2E',
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
        status: 'Completed',
      });

      expect(custPage2[0]).toMatchObject({
        recordType: 'LedgerEntry',
        entryId: topUpEntry.entryId,
        triggerId: topUp.topupId,
        referenceCode: 'TOP-20261216-0001',
        transactionType: 'TopUp',
        ledgerAmount: '1000.00',
        billerName: null,
        totalAmount: '1000.00',
        status: 'Completed',
        sourceType: 'SimulatedCard',
      });

      // Agent history includes the agent-assisted rejected payment exclusively
      expect(
        await ledgerRepo.countUnifiedHistoryByWalletId(
          agentWallet.walletId,
          agent.userId,
          tx,
        ),
      ).toBe(1);

      const agentItems = await ledgerRepo.findUnifiedHistoryByWalletId(
        agentWallet.walletId,
        agent.userId,
        1,
        20,
        tx,
      );
      expect(agentItems).toHaveLength(1);
      expect(agentItems[0]).toMatchObject({
        recordType: 'RejectedPayment',
        triggerId: agentRejected.paymentId,
        referenceCode: 'PAY-20261216-0003',
        status: 'Rejected',
        failureReason: 'Daily limit exceeded',
      });
    });
  });
});
