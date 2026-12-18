import { getDrizzleToken } from '@nestjs/drizzle';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAYMENT_EVENTS,
  RECONCILIATION_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
  type ReconciliationDiscrepancyDetectedEvent,
  type ReconciliationPaymentConfirmedEvent,
  type ReconciliationPaymentMissingEvent,
} from '../../../common/constants/events.js';
import {
  addMoney,
  subtractMoney,
  toMoney,
} from '../../../common/utils/money.util.js';
import type { DrizzleTx } from '../../../database/db.types.js';
import type {
  Payment,
  PaymentStatus,
  Wallet,
} from '../../../database/schema/index.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { PaymentProcessingModule } from '../payment-processing.module.js';
import { PaymentRepository } from '../repositories/payment.repository.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';

const FILE_ID = '00000000-0000-4000-8000-000000008001';
const RECON_ITEM_ID = '00000000-0000-4000-8000-000000008002';
const PAYMENT_ID = '00000000-0000-4000-8000-000000009101';
const MISSING_PAYMENT_ID = '00000000-0000-4000-8000-000000009999';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000003101';
const CUSTOMER_WALLET_ID = '00000000-0000-4000-8000-000000004101';
const AGENT_ID = '00000000-0000-4000-8000-000000003102';
const AGENT_WALLET_ID = '00000000-0000-4000-8000-000000004102';
const SERVICE_ID = '00000000-0000-4000-8000-000000002101';
const BASE_TIME = new Date('2026-04-15T23:00:00.000Z');

function createUnknownPayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: PAYMENT_ID,
    idempotencyKey: 'idem-recon-001',
    paymentReference: 'PAY-20260415-RECON01',
    customerId: CUSTOMER_ID,
    agentId: null,
    serviceId: SERVICE_ID,
    customerIdentifier: 'MTR-1001',
    billAmount: '250.00',
    serviceFee: '2.50',
    totalAmount: '252.50',
    agentCommission: '0.00',
    status: 'Unknown',
    failureReason: null,
    retryCount: 3,
    nextRetryAt: null,
    version: 5,
    createdAt: new Date('2026-04-15T12:00:00.000Z'),
    updatedAt: new Date('2026-04-15T12:15:10.000Z'),
    ...overrides,
  };
}

interface ReconHarnessOptions {
  readonly initialPayment?: Payment | null;
  readonly failOnCommitTxNumber?: number;
}

async function createReconciliationHarness(options: ReconHarnessOptions = {}) {
  const initialPayment =
    options.initialPayment !== undefined
      ? options.initialPayment
      : createUnknownPayment();

  const paymentsStore = new Map<string, Payment>();
  if (initialPayment) {
    paymentsStore.set(initialPayment.paymentId, { ...initialPayment });
  }

  const initialHeld = initialPayment
    ? toMoney(initialPayment.totalAmount)
    : '0.00';

  const walletsById = new Map<string, Wallet>([
    [
      CUSTOMER_WALLET_ID,
      {
        walletId: CUSTOMER_WALLET_ID,
        userId: CUSTOMER_ID,
        currency: 'EGP',
        availableBalance: '747.50',
        heldBalance: initialHeld,
        updatedAt: BASE_TIME,
      },
    ],
    [
      AGENT_WALLET_ID,
      {
        walletId: AGENT_WALLET_ID,
        userId: AGENT_ID,
        currency: 'EGP',
        availableBalance: '747.50',
        heldBalance: initialHeld,
        updatedAt: BASE_TIME,
      },
    ],
  ]);

  const timeline: string[] = [];
  const completedEvents: PaymentCompletedEvent[] = [];
  const failedEvents: PaymentFailedEvent[] = [];

  let txCounter = 0;

  const mockDrizzle = {
    transaction: vi.fn(async <T>(work: (tx: DrizzleTx) => Promise<T>) => {
      txCounter += 1;
      const currentTxNumber = txCounter;
      const fakeTx = { __txNumber: currentTxNumber } as unknown as DrizzleTx;

      const paymentsSnapshot = new Map(
        [...paymentsStore.entries()].map(([k, v]) => [k, { ...v }]),
      );
      const walletsSnapshot = new Map(
        [...walletsById.entries()].map(([k, v]) => [k, { ...v }]),
      );

      timeline.push(`tx#${currentTxNumber}:start`);
      try {
        const result = await work(fakeTx);
        if (options.failOnCommitTxNumber === currentTxNumber) {
          throw new Error(
            `Simulated DB commit failure on tx#${currentTxNumber}`,
          );
        }
        timeline.push(`tx#${currentTxNumber}:commit`);
        return result;
      } catch (error) {
        paymentsStore.clear();
        for (const [k, v] of paymentsSnapshot) paymentsStore.set(k, v);
        walletsById.clear();
        for (const [k, v] of walletsSnapshot) walletsById.set(k, v);
        timeline.push(`tx#${currentTxNumber}:rollback`);
        throw error;
      }
    }),
  };

  const paymentRepository = {
    findById: vi.fn(async (paymentId: string) => {
      const found = paymentsStore.get(paymentId);
      return found ? { ...found } : null;
    }),
    findForUpdate: vi.fn(async (paymentId: string, tx: DrizzleTx) => {
      const txNum = (tx as unknown as { __txNumber?: number }).__txNumber;
      timeline.push(`tx#${txNum ?? 'ext'}:findForUpdate`);
      const found = paymentsStore.get(paymentId);
      return found ? { ...found } : null;
    }),
    updateWithVersion: vi.fn(
      async (
        paymentId: string,
        expectedVersion: number,
        patch: Partial<Payment>,
      ): Promise<Payment | null> => {
        const existing = paymentsStore.get(paymentId);
        if (!existing || existing.version !== expectedVersion) {
          return null;
        }
        const updated: Payment = {
          ...existing,
          ...patch,
          version: expectedVersion + 1,
          updatedAt: BASE_TIME,
        };
        paymentsStore.set(paymentId, updated);
        return { ...updated };
      },
    ),
  };

  const walletRepository = {
    findByUserId: vi.fn(async (userId: string) => {
      for (const wallet of walletsById.values()) {
        if (wallet.userId === userId) {
          return { ...wallet };
        }
      }
      return null;
    }),
  };

  const walletsService = {
    finalizeCharge: vi.fn(
      async (
        walletId: string,
        totalAmount: string,
        _feeAmount: string,
        _triggerId: string,
        tx: DrizzleTx,
      ) => {
        const txNum = (tx as unknown as { __txNumber?: number }).__txNumber;
        timeline.push(`tx#${txNum ?? 'ext'}:wallet:finalizeCharge`);
        const wallet = walletsById.get(walletId)!;
        walletsById.set(walletId, {
          ...wallet,
          heldBalance: subtractMoney(wallet.heldBalance, totalAmount),
        });
        return {};
      },
    ),
    creditCommission: vi.fn(
      async (
        walletId: string,
        commissionAmount: string,
        _triggerId: string,
        tx: DrizzleTx,
      ) => {
        const txNum = (tx as unknown as { __txNumber?: number }).__txNumber;
        timeline.push(`tx#${txNum ?? 'ext'}:wallet:creditCommission`);
        const wallet = walletsById.get(walletId)!;
        walletsById.set(walletId, {
          ...wallet,
          availableBalance: addMoney(wallet.availableBalance, commissionAmount),
        });
        return {};
      },
    ),
    releaseHold: vi.fn(
      async (
        walletId: string,
        amount: string,
        _triggerId: string,
        tx: DrizzleTx,
      ) => {
        const txNum = (tx as unknown as { __txNumber?: number }).__txNumber;
        timeline.push(`tx#${txNum ?? 'ext'}:wallet:releaseHold`);
        const wallet = walletsById.get(walletId)!;
        walletsById.set(walletId, {
          ...wallet,
          heldBalance: subtractMoney(wallet.heldBalance, amount),
          availableBalance: addMoney(wallet.availableBalance, amount),
        });
        return {};
      },
    ),
  };

  const stateMachine = new PaymentStateMachine();
  const transitionSpy = vi.spyOn(stateMachine, 'transition');

  const moduleRef: TestingModule = await Test.createTestingModule({
    imports: [EventEmitterModule.forRoot(), PaymentProcessingModule],
  })
    .useMocker((token) => {
      if (token === getDrizzleToken()) {
        return mockDrizzle;
      }
      return undefined;
    })
    .overrideProvider(PaymentRepository)
    .useValue(paymentRepository)
    .overrideProvider(WalletRepository)
    .useValue(walletRepository)
    .overrideProvider(WalletsService)
    .useValue(walletsService)
    .overrideProvider(PaymentStateMachine)
    .useValue(stateMachine)
    .compile();

  // init() triggers EventEmitterModule discovery of @OnEvent listeners
  await moduleRef.init();

  const eventEmitter = moduleRef.get(EventEmitter2);
  eventEmitter.on(
    PAYMENT_EVENTS.COMPLETED,
    (payload: PaymentCompletedEvent) => {
      timeline.push(`event:${PAYMENT_EVENTS.COMPLETED}`);
      completedEvents.push(payload);
    },
  );
  eventEmitter.on(PAYMENT_EVENTS.FAILED, (payload: PaymentFailedEvent) => {
    timeline.push(`event:${PAYMENT_EVENTS.FAILED}`);
    failedEvents.push(payload);
  });

  return {
    moduleRef,
    eventEmitter,
    mockDrizzle,
    paymentRepository,
    walletsService,
    transitionSpy,
    paymentsStore,
    walletsById,
    timeline,
    completedEvents,
    failedEvents,
  };
}

describe('RECONCILIATION_EVENTS Listeners (FR-26)', () => {
  const activeModules: TestingModule[] = [];

  afterEach(async () => {
    while (activeModules.length > 0) {
      const mod = activeModules.pop();
      if (mod) {
        await mod.close();
      }
    }
  });

  describe('1. Listener registration', () => {
    it('registers @OnEvent listeners for RECONCILIATION_EVENTS.PAYMENT_CONFIRMED and PAYMENT_MISSING', async () => {
      const harness = await createReconciliationHarness();
      activeModules.push(harness.moduleRef);

      expect(
        harness.eventEmitter.listenerCount(
          RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
        ),
      ).toBeGreaterThanOrEqual(1);
      expect(
        harness.eventEmitter.listenerCount(
          RECONCILIATION_EVENTS.PAYMENT_MISSING,
        ),
      ).toBeGreaterThanOrEqual(1);
    });
  });

  describe('2. RECONCILIATION_EVENTS.PAYMENT_CONFIRMED while Unknown', () => {
    it('resolves Customer Unknown -> Completed, finalizes wallet charge under row lock, clears nextRetryAt, and emits COMPLETED post-commit', async () => {
      const harness = await createReconciliationHarness({
        initialPayment: createUnknownPayment({
          status: 'Unknown',
          nextRetryAt: new Date('2026-04-15T12:15:00.000Z'),
        }),
      });
      activeModules.push(harness.moduleRef);

      const event: ReconciliationPaymentConfirmedEvent = {
        fileId: FILE_ID,
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-RECON01',
        billerReference: 'ELC-SETTLE-7001',
        billerAmount: '250.00',
      };

      await harness.eventEmitter.emitAsync(
        RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
        event,
      );

      const updated = harness.paymentsStore.get(PAYMENT_ID)!;
      expect(updated.status).toBe('Completed');
      expect(updated.nextRetryAt).toBeNull();
      expect(harness.paymentRepository.findForUpdate).toHaveBeenCalledWith(
        PAYMENT_ID,
        expect.anything(),
      );
      expect(harness.transitionSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'Unknown' }),
        'Completed',
      );
      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledWith(
        CUSTOMER_WALLET_ID,
        '252.50',
        '2.50',
        PAYMENT_ID,
        expect.anything(),
        expect.objectContaining({ referenceCode: 'PAY-20260415-RECON01' }),
      );
      expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();

      const wallet = harness.walletsById.get(CUSTOMER_WALLET_ID)!;
      expect(wallet.heldBalance).toBe('0.00');

      expect(harness.completedEvents).toHaveLength(1);
      expect(harness.completedEvents[0]).toMatchObject({
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-RECON01',
        customerId: CUSTOMER_ID,
        agentId: null,
        billAmount: '250.00',
        serviceFee: '2.50',
        totalAmount: '252.50',
      });
      expect(harness.failedEvents).toHaveLength(0);

      const commitIdx = harness.timeline.indexOf('tx#1:commit');
      const eventIdx = harness.timeline.indexOf(
        `event:${PAYMENT_EVENTS.COMPLETED}`,
      );
      expect(commitIdx).toBeGreaterThan(-1);
      expect(eventIdx).toBeGreaterThan(commitIdx);
    });

    it('resolves Agent Unknown -> Completed and credits positive agentCommission in the same transaction', async () => {
      const harness = await createReconciliationHarness({
        initialPayment: createUnknownPayment({
          status: 'Unknown',
          customerId: AGENT_ID,
          agentId: AGENT_ID,
          billAmount: '250.00',
          serviceFee: '2.50',
          totalAmount: '252.50',
          agentCommission: '1.00',
        }),
      });
      activeModules.push(harness.moduleRef);

      const event: ReconciliationPaymentConfirmedEvent = {
        fileId: FILE_ID,
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-RECON01',
        billerReference: 'ELC-SETTLE-7002',
        billerAmount: '250.00',
      };

      await harness.eventEmitter.emitAsync(
        RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
        event,
      );

      expect(harness.paymentsStore.get(PAYMENT_ID)!.status).toBe('Completed');
      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledWith(
        AGENT_WALLET_ID,
        '252.50',
        '2.50',
        PAYMENT_ID,
        expect.anything(),
        expect.anything(),
      );
      expect(harness.walletsService.creditCommission).toHaveBeenCalledWith(
        AGENT_WALLET_ID,
        '1.00',
        PAYMENT_ID,
        expect.anything(),
        expect.anything(),
      );

      const agentWallet = harness.walletsById.get(AGENT_WALLET_ID)!;
      expect(agentWallet.heldBalance).toBe('0.00');
      expect(agentWallet.availableBalance).toBe('748.50');
      expect(harness.completedEvents).toHaveLength(1);
    });

    it('emits zero PAYMENT_EVENTS.COMPLETED if the reconciliation confirmation transaction rolls back', async () => {
      const harness = await createReconciliationHarness({
        failOnCommitTxNumber: 1,
      });
      activeModules.push(harness.moduleRef);

      const event: ReconciliationPaymentConfirmedEvent = {
        fileId: FILE_ID,
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-RECON01',
        billerReference: 'ELC-SETTLE-ROLLBACK',
        billerAmount: '250.00',
      };

      await expect(
        harness.eventEmitter.emitAsync(
          RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
          event,
        ),
      ).rejects.toThrow(/Simulated DB commit failure/);

      expect(harness.mockDrizzle.transaction).toHaveBeenCalledTimes(1);
      expect(harness.timeline).toContain('tx#1:rollback');
      expect(harness.completedEvents).toHaveLength(0);
      expect(harness.failedEvents).toHaveLength(0);
    });
  });

  describe('3. RECONCILIATION_EVENTS.PAYMENT_MISSING while Unknown', () => {
    it('resolves Unknown -> Failed -> Refunded, releases held funds in the same transaction, and emits FAILED post-commit', async () => {
      const harness = await createReconciliationHarness({
        initialPayment: createUnknownPayment({
          status: 'Unknown',
          nextRetryAt: new Date('2026-04-15T12:15:00.000Z'),
        }),
      });
      activeModules.push(harness.moduleRef);

      const event: ReconciliationPaymentMissingEvent = {
        fileId: FILE_ID,
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-RECON01',
      };

      await harness.eventEmitter.emitAsync(
        RECONCILIATION_EVENTS.PAYMENT_MISSING,
        event,
      );

      const updated = harness.paymentsStore.get(PAYMENT_ID)!;
      expect(updated.status).toBe('Refunded');
      expect(updated.nextRetryAt).toBeNull();
      expect(updated.failureReason).toBeTruthy();

      expect(harness.paymentRepository.findForUpdate).toHaveBeenCalledWith(
        PAYMENT_ID,
        expect.anything(),
      );
      expect(harness.transitionSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ status: 'Unknown' }),
        'Failed',
      );
      expect(harness.transitionSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ status: 'Failed' }),
        'Refunded',
      );
      expect(harness.walletsService.releaseHold).toHaveBeenCalledWith(
        CUSTOMER_WALLET_ID,
        '252.50',
        PAYMENT_ID,
        expect.anything(),
        expect.objectContaining({ referenceCode: 'PAY-20260415-RECON01' }),
      );
      expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();

      const wallet = harness.walletsById.get(CUSTOMER_WALLET_ID)!;
      expect(wallet.availableBalance).toBe('1000.00');
      expect(wallet.heldBalance).toBe('0.00');

      expect(harness.completedEvents).toHaveLength(0);
      expect(harness.failedEvents).toHaveLength(1);
      expect(harness.failedEvents[0]).toMatchObject({
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-RECON01',
        customerId: CUSTOMER_ID,
        totalAmount: '252.50',
      });

      const commitIdx = harness.timeline.indexOf('tx#1:commit');
      const eventIdx = harness.timeline.indexOf(
        `event:${PAYMENT_EVENTS.FAILED}`,
      );
      expect(commitIdx).toBeGreaterThan(-1);
      expect(eventIdx).toBeGreaterThan(commitIdx);
    });

    it('emits zero PAYMENT_EVENTS.FAILED if the reconciliation missing-payment refund transaction rolls back', async () => {
      const harness = await createReconciliationHarness({
        failOnCommitTxNumber: 1,
      });
      activeModules.push(harness.moduleRef);

      const event: ReconciliationPaymentMissingEvent = {
        fileId: FILE_ID,
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-RECON01',
      };

      await expect(
        harness.eventEmitter.emitAsync(
          RECONCILIATION_EVENTS.PAYMENT_MISSING,
          event,
        ),
      ).rejects.toThrow(/Simulated DB commit failure/);

      expect(harness.mockDrizzle.transaction).toHaveBeenCalledTimes(1);
      expect(harness.timeline).toContain('tx#1:rollback');
      expect(harness.failedEvents).toHaveLength(0);
      expect(harness.completedEvents).toHaveLength(0);
    });
  });

  describe('4. Non-Unknown, terminal state, missing payment, and discrepancy isolation guards', () => {
    it.each<PaymentStatus>([
      'Completed',
      'Refunded',
      'Rejected',
      'Initiated',
      'FundsHeld',
    ])(
      'ignores PAYMENT_CONFIRMED and PAYMENT_MISSING safely when payment status is %s (not Unknown)',
      async (nonUnknownStatus) => {
        const harness = await createReconciliationHarness({
          initialPayment: createUnknownPayment({ status: nonUnknownStatus }),
        });
        activeModules.push(harness.moduleRef);

        // Guard against vacuous pass before listeners are registered
        expect(
          harness.eventEmitter.listenerCount(
            RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
          ),
        ).toBeGreaterThanOrEqual(1);
        expect(
          harness.eventEmitter.listenerCount(
            RECONCILIATION_EVENTS.PAYMENT_MISSING,
          ),
        ).toBeGreaterThanOrEqual(1);

        await harness.eventEmitter.emitAsync(
          RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
          {
            fileId: FILE_ID,
            paymentId: PAYMENT_ID,
            paymentReference: 'PAY-20260415-RECON01',
            billerReference: 'ELC-SETTLE-DUP',
            billerAmount: '250.00',
          } satisfies ReconciliationPaymentConfirmedEvent,
        );

        await harness.eventEmitter.emitAsync(
          RECONCILIATION_EVENTS.PAYMENT_MISSING,
          {
            fileId: FILE_ID,
            paymentId: PAYMENT_ID,
            paymentReference: 'PAY-20260415-RECON01',
          } satisfies ReconciliationPaymentMissingEvent,
        );

        expect(harness.paymentsStore.get(PAYMENT_ID)!.status).toBe(
          nonUnknownStatus,
        );
        expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();
        expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
        expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
        expect(
          harness.paymentRepository.updateWithVersion,
        ).not.toHaveBeenCalled();
        expect(harness.completedEvents).toHaveLength(0);
        expect(harness.failedEvents).toHaveLength(0);
      },
    );

    it('handles unknown/missing paymentId gracefully without throwing or touching wallets', async () => {
      const harness = await createReconciliationHarness({
        initialPayment: null,
      });
      activeModules.push(harness.moduleRef);

      expect(
        harness.eventEmitter.listenerCount(
          RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
        ),
      ).toBeGreaterThanOrEqual(1);

      await expect(
        harness.eventEmitter.emitAsync(
          RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
          {
            fileId: FILE_ID,
            paymentId: MISSING_PAYMENT_ID,
            paymentReference: 'PAY-MISSING-001',
            billerReference: 'ELC-UNKNOWN',
            billerAmount: '100.00',
          } satisfies ReconciliationPaymentConfirmedEvent,
        ),
      ).resolves.toBeDefined();

      await expect(
        harness.eventEmitter.emitAsync(RECONCILIATION_EVENTS.PAYMENT_MISSING, {
          fileId: FILE_ID,
          paymentId: MISSING_PAYMENT_ID,
          paymentReference: 'PAY-MISSING-001',
        } satisfies ReconciliationPaymentMissingEvent),
      ).resolves.toBeDefined();

      expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
      expect(harness.completedEvents).toHaveLength(0);
      expect(harness.failedEvents).toHaveLength(0);
    });

    it('does not auto-complete or auto-refund an Unknown payment on RECONCILIATION_EVENTS.DISCREPANCY_DETECTED', async () => {
      const harness = await createReconciliationHarness({
        initialPayment: createUnknownPayment({ status: 'Unknown' }),
      });
      activeModules.push(harness.moduleRef);

      expect(
        harness.eventEmitter.listenerCount(
          RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
        ),
      ).toBeGreaterThanOrEqual(1);

      await harness.eventEmitter.emitAsync(
        RECONCILIATION_EVENTS.DISCREPANCY_DETECTED,
        {
          fileId: FILE_ID,
          reconItemId: RECON_ITEM_ID,
          paymentId: PAYMENT_ID,
          billerReference: 'ELC-MISMATCH-99',
          discrepancyType: 'AmountMismatch',
        } satisfies ReconciliationDiscrepancyDetectedEvent,
      );

      expect(harness.paymentsStore.get(PAYMENT_ID)!.status).toBe('Unknown');
      expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
      expect(harness.completedEvents).toHaveLength(0);
      expect(harness.failedEvents).toHaveLength(0);
    });
  });
});
