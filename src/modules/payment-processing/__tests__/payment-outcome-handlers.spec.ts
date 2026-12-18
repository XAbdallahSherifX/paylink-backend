import { getDrizzleToken } from '@nestjs/drizzle';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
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
import { PaymentsService } from '../services/payments.service.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';

export type CallbackOutcome = 'Confirmed' | 'Failed';

export interface HandleCallbackMetadata {
  readonly billerTransactionId?: string | null;
  readonly failureReason?: string | null;
  readonly rawBillerErrorCode?: string | null;
  readonly occurredAt?: Date;
}

export interface OutcomeHandlingResult {
  readonly payment: Payment;
  readonly applied: boolean;
}

/**
 * Phase A TDD contract locked for Phase B implementation on `PaymentsService`.
 */
interface PaymentOutcomeHandlersContract {
  handleCallback(
    paymentId: string,
    outcome: CallbackOutcome,
    metadata?: HandleCallbackMetadata,
  ): Promise<OutcomeHandlingResult>;
  handleFailedOutcome(
    paymentId: string,
    reason: string,
    tx?: DrizzleTx,
  ): Promise<OutcomeHandlingResult>;
}

const PAYMENT_ID = '00000000-0000-4000-8000-000000009001';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000003001';
const CUSTOMER_WALLET_ID = '00000000-0000-4000-8000-000000004001';
const AGENT_ID = '00000000-0000-4000-8000-000000003002';
const AGENT_WALLET_ID = '00000000-0000-4000-8000-000000004002';
const SERVICE_ID = '00000000-0000-4000-8000-000000002001';
const OCCURRED_AT = new Date('2026-04-15T12:10:00.000Z');

function createPayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: PAYMENT_ID,
    idempotencyKey: 'idem-outcome-001',
    paymentReference: 'PAY-20260415-OUTC0001',
    customerId: CUSTOMER_ID,
    agentId: null,
    serviceId: SERVICE_ID,
    customerIdentifier: '+201001234567',
    billAmount: '150.00',
    serviceFee: '2.50',
    totalAmount: '152.50',
    agentCommission: '0.00',
    status: 'SentToBiller',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 2,
    createdAt: new Date('2026-04-15T12:00:00.000Z'),
    updatedAt: new Date('2026-04-15T12:00:05.000Z'),
    ...overrides,
  };
}

interface HarnessOptions {
  readonly initialPayment?: Payment;
  readonly failOnCommitTxNumber?: number;
  readonly holdLockDelayMs?: number;
}

async function createOutcomeHarness(options: HarnessOptions = {}) {
  const initialPayment = options.initialPayment ?? createPayment();
  const paymentsStore = new Map<string, Payment>([
    [initialPayment.paymentId, { ...initialPayment }],
  ]);

  const walletsById = new Map<string, Wallet>([
    [
      CUSTOMER_WALLET_ID,
      {
        walletId: CUSTOMER_WALLET_ID,
        userId: CUSTOMER_ID,
        currency: 'EGP',
        availableBalance: '847.50',
        heldBalance: toMoney(initialPayment.totalAmount),
        updatedAt: OCCURRED_AT,
      },
    ],
    [
      AGENT_WALLET_ID,
      {
        walletId: AGENT_WALLET_ID,
        userId: AGENT_ID,
        currency: 'EGP',
        availableBalance: '847.50',
        heldBalance: toMoney(initialPayment.totalAmount),
        updatedAt: OCCURRED_AT,
      },
    ],
  ]);

  const timeline: string[] = [];
  const completedEvents: PaymentCompletedEvent[] = [];
  const failedEvents: PaymentFailedEvent[] = [];

  // Genuine per-payment row lock simulating PostgreSQL SELECT ... FOR UPDATE
  // held until the owning transaction commits or rolls back.
  const rowLockTails = new Map<string, Promise<void>>();
  const txLockReleases = new Map<number, Array<() => void>>();

  async function acquireRowLock(
    paymentId: string,
    txNum: number,
  ): Promise<void> {
    const previous = rowLockTails.get(paymentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = previous.then(() => gate);
    rowLockTails.set(paymentId, nextTail);

    await previous;

    const existingReleases = txLockReleases.get(txNum) ?? [];
    existingReleases.push(() => {
      release();
      if (rowLockTails.get(paymentId) === nextTail) {
        rowLockTails.delete(paymentId);
      }
    });
    txLockReleases.set(txNum, existingReleases);
  }

  function releaseTxLocks(txNum: number): void {
    const releases = txLockReleases.get(txNum);
    if (!releases) return;
    txLockReleases.delete(txNum);
    for (const release of releases) {
      release();
    }
  }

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
        if (options.holdLockDelayMs && options.holdLockDelayMs > 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, options.holdLockDelayMs),
          );
        }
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
      } finally {
        releaseTxLocks(currentTxNumber);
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
      if (txNum !== undefined) {
        await acquireRowLock(paymentId, txNum);
        timeline.push(`tx#${txNum}:findForUpdate`);
      } else {
        timeline.push('externalTx:findForUpdate');
      }
      const found = paymentsStore.get(paymentId);
      return found ? { ...found } : null;
    }),
    updateWithVersion: vi.fn(
      async (
        paymentId: string,
        expectedVersion: number,
        patch: Partial<Payment>,
        tx?: DrizzleTx,
      ): Promise<Payment | null> => {
        const txNum = (tx as unknown as { __txNumber?: number } | undefined)
          ?.__txNumber;
        timeline.push(
          txNum !== undefined
            ? `tx#${txNum}:updateWithVersion:${patch.status ?? 'patch'}`
            : `externalTx:updateWithVersion:${patch.status ?? 'patch'}`,
        );
        const existing = paymentsStore.get(paymentId);
        if (!existing || existing.version !== expectedVersion) {
          return null;
        }
        const updated: Payment = {
          ...existing,
          ...patch,
          version: expectedVersion + 1,
          updatedAt: OCCURRED_AT,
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
        timeline.push(
          txNum !== undefined
            ? `tx#${txNum}:wallet:finalizeCharge`
            : 'externalTx:wallet:finalizeCharge',
        );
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
        timeline.push(
          txNum !== undefined
            ? `tx#${txNum}:wallet:creditCommission`
            : 'externalTx:wallet:creditCommission',
        );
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
        timeline.push(
          txNum !== undefined
            ? `tx#${txNum}:wallet:releaseHold`
            : 'externalTx:wallet:releaseHold',
        );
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

  const paymentsService = moduleRef.get(PaymentsService);
  const handlers = paymentsService as unknown as PaymentOutcomeHandlersContract;

  return {
    moduleRef,
    paymentsService,
    handlers,
    mockDrizzle,
    paymentRepository,
    walletRepository,
    walletsService,
    transitionSpy,
    paymentsStore,
    walletsById,
    timeline,
    completedEvents,
    failedEvents,
  };
}

describe('Serialized Outcome Handlers — handleCallback & handleFailedOutcome (FR-13, FR-14, Hard Case 6)', () => {
  const activeModules: TestingModule[] = [];

  afterEach(async () => {
    while (activeModules.length > 0) {
      const mod = activeModules.pop();
      if (mod) {
        await mod.close();
      }
    }
  });

  describe('1. Row-level serialization (Hard Case 6)', () => {
    it('acquires PaymentRepository.findForUpdate inside a DB transaction before mutating state in handleCallback', async () => {
      const harness = await createOutcomeHarness();
      activeModules.push(harness.moduleRef);

      await harness.handlers.handleCallback(PAYMENT_ID, 'Confirmed', {
        billerTransactionId: 'TUN-CB-001',
        occurredAt: OCCURRED_AT,
      });

      expect(harness.mockDrizzle.transaction).toHaveBeenCalledTimes(1);
      expect(harness.paymentRepository.findForUpdate).toHaveBeenCalledWith(
        PAYMENT_ID,
        expect.objectContaining({ __txNumber: 1 }),
      );

      const lockIdx = harness.timeline.indexOf('tx#1:findForUpdate');
      const walletIdx = harness.timeline.indexOf('tx#1:wallet:finalizeCharge');
      const updateIdx = harness.timeline.indexOf(
        'tx#1:updateWithVersion:Completed',
      );
      expect(lockIdx).toBeGreaterThan(-1);
      expect(walletIdx).toBeGreaterThan(lockIdx);
      expect(updateIdx).toBeGreaterThan(lockIdx);
    });

    it('acquires PaymentRepository.findForUpdate inside a DB transaction before mutating state in handleFailedOutcome', async () => {
      const harness = await createOutcomeHarness();
      activeModules.push(harness.moduleRef);

      await harness.handlers.handleFailedOutcome(
        PAYMENT_ID,
        'Biller declined the transaction.',
      );

      expect(harness.mockDrizzle.transaction).toHaveBeenCalledTimes(1);
      expect(harness.paymentRepository.findForUpdate).toHaveBeenCalledWith(
        PAYMENT_ID,
        expect.objectContaining({ __txNumber: 1 }),
      );

      const lockIdx = harness.timeline.indexOf('tx#1:findForUpdate');
      const releaseIdx = harness.timeline.indexOf('tx#1:wallet:releaseHold');
      const updateIdx = harness.timeline.indexOf(
        'tx#1:updateWithVersion:Refunded',
      );
      expect(lockIdx).toBeGreaterThan(-1);
      expect(releaseIdx).toBeGreaterThan(lockIdx);
      expect(updateIdx).toBeGreaterThan(lockIdx);
    });

    it('serializes concurrent duplicate Confirmed callbacks on SentToBiller so at most one transition, one wallet charge, and one event occur', async () => {
      const harness = await createOutcomeHarness({ holdLockDelayMs: 25 });
      activeModules.push(harness.moduleRef);

      const [first, second] = await Promise.all([
        harness.handlers.handleCallback(PAYMENT_ID, 'Confirmed', {
          billerTransactionId: 'TUN-DUP-1',
          occurredAt: OCCURRED_AT,
        }),
        harness.handlers.handleCallback(PAYMENT_ID, 'Confirmed', {
          billerTransactionId: 'TUN-DUP-2',
          occurredAt: OCCURRED_AT,
        }),
      ]);

      expect(
        [first.applied, second.applied].sort((a, b) => Number(a) - Number(b)),
      ).toEqual([false, true]);
      expect(first.payment.status).toBe('Completed');
      expect(second.payment.status).toBe('Completed');

      expect(harness.paymentRepository.findForUpdate).toHaveBeenCalledTimes(2);
      expect(harness.paymentRepository.updateWithVersion).toHaveBeenCalledTimes(
        1,
      );
      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledTimes(1);
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
      expect(harness.completedEvents).toHaveLength(1);
      expect(harness.failedEvents).toHaveLength(0);
    });

    it('serializes concurrent conflicting callbacks (Confirmed vs Failed) on Unknown so only the winner mutates state and emits an event', async () => {
      const harness = await createOutcomeHarness({
        initialPayment: createPayment({
          status: 'Unknown',
          nextRetryAt: new Date('2026-04-15T12:05:00.000Z'),
        }),
        holdLockDelayMs: 25,
      });
      activeModules.push(harness.moduleRef);

      const [confirmedResult, failedResult] = await Promise.all([
        harness.handlers.handleCallback(PAYMENT_ID, 'Confirmed', {
          billerTransactionId: 'TUN-RACE-WIN',
          occurredAt: OCCURRED_AT,
        }),
        harness.handlers.handleCallback(PAYMENT_ID, 'Failed', {
          failureReason: 'Late conflicting failure callback',
          occurredAt: OCCURRED_AT,
        }),
      ]);

      expect(confirmedResult.applied).toBe(true);
      expect(failedResult.applied).toBe(false);
      expect(confirmedResult.payment.status).toBe('Completed');
      expect(failedResult.payment.status).toBe('Completed');

      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledTimes(1);
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
      expect(harness.completedEvents).toHaveLength(1);
      expect(harness.failedEvents).toHaveLength(0);
    });
  });

  describe('2. Terminal state idempotency', () => {
    it.each<PaymentStatus>(['Completed', 'Refunded', 'Rejected'])(
      'ignores duplicate Confirmed and Failed callbacks when payment is already in terminal status %s',
      async (terminalStatus) => {
        const harness = await createOutcomeHarness({
          initialPayment: createPayment({
            status: terminalStatus,
            version: 5,
          }),
        });
        activeModules.push(harness.moduleRef);

        const initialWallet = {
          ...harness.walletsById.get(CUSTOMER_WALLET_ID)!,
        };

        const confirmRes = await harness.handlers.handleCallback(
          PAYMENT_ID,
          'Confirmed',
          { billerTransactionId: 'DUP-TX', occurredAt: OCCURRED_AT },
        );
        const failRes = await harness.handlers.handleCallback(
          PAYMENT_ID,
          'Failed',
          { failureReason: 'Duplicate failure', occurredAt: OCCURRED_AT },
        );

        expect(confirmRes.applied).toBe(false);
        expect(confirmRes.payment.status).toBe(terminalStatus);
        expect(failRes.applied).toBe(false);
        expect(failRes.payment.status).toBe(terminalStatus);

        expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();
        expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
        expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
        expect(
          harness.paymentRepository.updateWithVersion,
        ).not.toHaveBeenCalled();
        expect(harness.walletsById.get(CUSTOMER_WALLET_ID)).toEqual(
          initialWallet,
        );
        expect(harness.completedEvents).toHaveLength(0);
        expect(harness.failedEvents).toHaveLength(0);
      },
    );
  });

  describe('3. handleCallback — Success outcome (SentToBiller & Unknown)', () => {
    it('transitions SentToBiller -> Completed for Customer, finalizes charge without creditCommission, and emits COMPLETED strictly after commit', async () => {
      const harness = await createOutcomeHarness({
        initialPayment: createPayment({
          status: 'SentToBiller',
          agentId: null,
          billAmount: '150.00',
          serviceFee: '2.50',
          totalAmount: '152.50',
          agentCommission: '0.00',
        }),
      });
      activeModules.push(harness.moduleRef);

      const res = await harness.handlers.handleCallback(
        PAYMENT_ID,
        'Confirmed',
        {
          billerTransactionId: 'TUN-OK-100',
          occurredAt: OCCURRED_AT,
        },
      );

      expect(res.applied).toBe(true);
      expect(res.payment.status).toBe('Completed');
      expect(res.payment.nextRetryAt).toBeNull();
      expect(harness.transitionSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'SentToBiller' }),
        'Completed',
      );
      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledWith(
        CUSTOMER_WALLET_ID,
        '152.50',
        '2.50',
        PAYMENT_ID,
        expect.objectContaining({ __txNumber: 1 }),
        expect.objectContaining({ referenceCode: 'PAY-20260415-OUTC0001' }),
      );
      expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();

      expect(harness.completedEvents).toHaveLength(1);
      expect(harness.completedEvents[0]).toEqual({
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-OUTC0001',
        customerId: CUSTOMER_ID,
        agentId: null,
        billAmount: '150.00',
        serviceFee: '2.50',
        totalAmount: '152.50',
        completedAt: OCCURRED_AT,
      });

      const commitIdx = harness.timeline.indexOf('tx#1:commit');
      const eventIdx = harness.timeline.indexOf(
        `event:${PAYMENT_EVENTS.COMPLETED}`,
      );
      expect(commitIdx).toBeGreaterThan(-1);
      expect(eventIdx).toBeGreaterThan(commitIdx);
    });

    it('transitions Unknown -> Completed for Agent, credits positive agentCommission in the same transaction, clears nextRetryAt, and emits COMPLETED post-commit', async () => {
      const harness = await createOutcomeHarness({
        initialPayment: createPayment({
          status: 'Unknown',
          customerId: AGENT_ID,
          agentId: AGENT_ID,
          billAmount: '200.00',
          serviceFee: '2.50',
          totalAmount: '202.50',
          agentCommission: '1.00',
          retryCount: 1,
          nextRetryAt: new Date('2026-04-15T12:05:00.000Z'),
        }),
      });
      activeModules.push(harness.moduleRef);

      const res = await harness.handlers.handleCallback(
        PAYMENT_ID,
        'Confirmed',
        {
          billerTransactionId: 'ELC-REQ-200',
          occurredAt: OCCURRED_AT,
        },
      );

      expect(res.applied).toBe(true);
      expect(res.payment.status).toBe('Completed');
      expect(res.payment.nextRetryAt).toBeNull();
      expect(harness.transitionSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'Unknown' }),
        'Completed',
      );
      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledWith(
        AGENT_WALLET_ID,
        '202.50',
        '2.50',
        PAYMENT_ID,
        expect.objectContaining({ __txNumber: 1 }),
        expect.anything(),
      );
      expect(harness.walletsService.creditCommission).toHaveBeenCalledWith(
        AGENT_WALLET_ID,
        '1.00',
        PAYMENT_ID,
        expect.objectContaining({ __txNumber: 1 }),
        expect.anything(),
      );

      const finalizeIdx = harness.timeline.indexOf(
        'tx#1:wallet:finalizeCharge',
      );
      const commIdx = harness.timeline.indexOf('tx#1:wallet:creditCommission');
      const commitIdx = harness.timeline.indexOf('tx#1:commit');
      const eventIdx = harness.timeline.indexOf(
        `event:${PAYMENT_EVENTS.COMPLETED}`,
      );
      expect(commIdx).toBeGreaterThan(finalizeIdx);
      expect(commitIdx).toBeGreaterThan(commIdx);
      expect(eventIdx).toBeGreaterThan(commitIdx);

      expect(harness.completedEvents).toHaveLength(1);
      expect(harness.completedEvents[0]).toMatchObject({
        paymentId: PAYMENT_ID,
        agentId: AGENT_ID,
        billAmount: '200.00',
        serviceFee: '2.50',
        totalAmount: '202.50',
      });
    });

    it('skips creditCommission on Agent Confirmed callback when agentCommission is 0.00', async () => {
      const harness = await createOutcomeHarness({
        initialPayment: createPayment({
          status: 'SentToBiller',
          customerId: AGENT_ID,
          agentId: AGENT_ID,
          billAmount: '200.00',
          serviceFee: '0.00',
          totalAmount: '200.00',
          agentCommission: '0.00',
        }),
      });
      activeModules.push(harness.moduleRef);

      const res = await harness.handlers.handleCallback(
        PAYMENT_ID,
        'Confirmed',
        { occurredAt: OCCURRED_AT },
      );

      expect(res.applied).toBe(true);
      expect(res.payment.status).toBe('Completed');
      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledTimes(1);
      expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
    });

    it('never emits PAYMENT_EVENTS.COMPLETED when the Confirmed transaction rolls back', async () => {
      const harness = await createOutcomeHarness({ failOnCommitTxNumber: 1 });
      activeModules.push(harness.moduleRef);

      await expect(
        harness.handlers.handleCallback(PAYMENT_ID, 'Confirmed', {
          billerTransactionId: 'ROLLBACK-TX',
          occurredAt: OCCURRED_AT,
        }),
      ).rejects.toThrow(/Simulated DB commit failure/);

      expect(harness.timeline).toContain('tx#1:rollback');
      expect(harness.completedEvents).toHaveLength(0);
      expect(harness.failedEvents).toHaveLength(0);
    });
  });

  describe('4. handleCallback — Failed outcome delegation', () => {
    it.each<PaymentStatus>(['SentToBiller', 'Unknown'])(
      'delegates Failed callback on %s payment to handleFailedOutcome without finalizing charge or emitting COMPLETED',
      async (startingStatus) => {
        const harness = await createOutcomeHarness({
          initialPayment: createPayment({
            status: startingStatus,
            nextRetryAt:
              startingStatus === 'Unknown'
                ? new Date('2026-04-15T12:05:00.000Z')
                : null,
          }),
        });
        activeModules.push(harness.moduleRef);

        const handleFailedSpy = vi.spyOn(
          harness.handlers,
          'handleFailedOutcome',
        );

        const res = await harness.handlers.handleCallback(
          PAYMENT_ID,
          'Failed',
          {
            failureReason: 'Subscriber line suspended by biller.',
            rawBillerErrorCode: 'TUN_ERR_403',
            occurredAt: OCCURRED_AT,
          },
        );

        expect(res.applied).toBe(true);
        expect(res.payment.status).toBe('Refunded');
        expect(res.payment.failureReason).toBe(
          'Subscriber line suspended by biller.',
        );
        expect(res.payment.nextRetryAt).toBeNull();

        expect(handleFailedSpy).toHaveBeenCalledTimes(1);
        expect(handleFailedSpy).toHaveBeenCalledWith(
          PAYMENT_ID,
          'Subscriber line suspended by biller.',
          expect.objectContaining({ __txNumber: 1 }),
        );

        expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();
        expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
        expect(harness.walletsService.releaseHold).toHaveBeenCalledTimes(1);
        expect(harness.completedEvents).toHaveLength(0);
        expect(harness.failedEvents).toHaveLength(1);

        const commitIdx = harness.timeline.indexOf('tx#1:commit');
        const eventIdx = harness.timeline.indexOf(
          `event:${PAYMENT_EVENTS.FAILED}`,
        );
        expect(commitIdx).toBeGreaterThan(-1);
        expect(eventIdx).toBeGreaterThan(commitIdx);
      },
    );
  });

  describe('5. handleFailedOutcome (SentToBiller, Unknown, rollback, and passed-in tx)', () => {
    it.each<PaymentStatus>(['SentToBiller', 'Unknown'])(
      'transitions %s -> Failed -> Refunded, releases hold in same tx, clears nextRetryAt, and emits FAILED strictly after commit',
      async (startingStatus) => {
        const harness = await createOutcomeHarness({
          initialPayment: createPayment({
            status: startingStatus,
            nextRetryAt:
              startingStatus === 'Unknown'
                ? new Date('2026-04-15T12:05:00.000Z')
                : null,
          }),
        });
        activeModules.push(harness.moduleRef);

        const res = await harness.handlers.handleFailedOutcome(
          PAYMENT_ID,
          'Biller refused payment.',
        );

        expect(res.applied).toBe(true);
        expect(res.payment.status).toBe('Refunded');
        expect(res.payment.failureReason).toBe('Biller refused payment.');
        expect(res.payment.nextRetryAt).toBeNull();

        expect(harness.transitionSpy).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ status: startingStatus }),
          'Failed',
        );
        expect(harness.transitionSpy).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ status: 'Failed' }),
          'Refunded',
        );

        expect(harness.walletsService.releaseHold).toHaveBeenCalledWith(
          CUSTOMER_WALLET_ID,
          '152.50',
          PAYMENT_ID,
          expect.objectContaining({ __txNumber: 1 }),
          expect.objectContaining({ referenceCode: 'PAY-20260415-OUTC0001' }),
        );

        const wallet = harness.walletsById.get(CUSTOMER_WALLET_ID)!;
        expect(wallet.availableBalance).toBe('1000.00');
        expect(wallet.heldBalance).toBe('0.00');

        expect(harness.completedEvents).toHaveLength(0);
        expect(harness.failedEvents).toHaveLength(1);
        expect(harness.failedEvents[0]).toMatchObject({
          paymentId: PAYMENT_ID,
          paymentReference: 'PAY-20260415-OUTC0001',
          customerId: CUSTOMER_ID,
          totalAmount: '152.50',
          failureReason: 'Biller refused payment.',
        });

        const releaseIdx = harness.timeline.indexOf('tx#1:wallet:releaseHold');
        const commitIdx = harness.timeline.indexOf('tx#1:commit');
        const eventIdx = harness.timeline.indexOf(
          `event:${PAYMENT_EVENTS.FAILED}`,
        );
        expect(commitIdx).toBeGreaterThan(releaseIdx);
        expect(eventIdx).toBeGreaterThan(commitIdx);
      },
    );

    it('never emits PAYMENT_EVENTS.FAILED when handleFailedOutcome transaction rolls back', async () => {
      const harness = await createOutcomeHarness({ failOnCommitTxNumber: 1 });
      activeModules.push(harness.moduleRef);

      await expect(
        harness.handlers.handleFailedOutcome(
          PAYMENT_ID,
          'Refused before rollback',
        ),
      ).rejects.toThrow(/Simulated DB commit failure/);

      expect(harness.timeline).toContain('tx#1:rollback');
      expect(harness.failedEvents).toHaveLength(0);
      expect(harness.completedEvents).toHaveLength(0);
    });

    it('reuses a caller-provided tx without opening a nested transaction and defers event emission until the caller commits', async () => {
      const harness = await createOutcomeHarness({
        initialPayment: createPayment({ status: 'SentToBiller' }),
      });
      activeModules.push(harness.moduleRef);

      const externalTx = { __externalTx: true } as unknown as DrizzleTx;

      const res = await harness.handlers.handleFailedOutcome(
        PAYMENT_ID,
        'Reconciliation missing payment refund',
        externalTx,
      );

      expect(res.applied).toBe(true);
      expect(res.payment.status).toBe('Refunded');
      expect(harness.mockDrizzle.transaction).not.toHaveBeenCalled();
      expect(harness.paymentRepository.findForUpdate).toHaveBeenCalledWith(
        PAYMENT_ID,
        externalTx,
      );
      expect(harness.walletsService.releaseHold).toHaveBeenCalledWith(
        CUSTOMER_WALLET_ID,
        '152.50',
        PAYMENT_ID,
        externalTx,
        expect.anything(),
      );
      expect(harness.paymentRepository.updateWithVersion).toHaveBeenCalledWith(
        PAYMENT_ID,
        2,
        expect.objectContaining({
          status: 'Refunded',
          failureReason: 'Reconciliation missing payment refund',
          nextRetryAt: null,
        }),
        externalTx,
      );

      // Must NOT emit PAYMENT_EVENTS.FAILED prematurely inside an uncommitted external tx
      expect(harness.failedEvents).toHaveLength(0);
      expect(harness.completedEvents).toHaveLength(0);
    });

    it.each<PaymentStatus>(['Completed', 'Refunded', 'Rejected'])(
      'ignores handleFailedOutcome idempotently when locked payment is already terminal (%s)',
      async (terminalStatus) => {
        const harness = await createOutcomeHarness({
          initialPayment: createPayment({ status: terminalStatus }),
        });
        activeModules.push(harness.moduleRef);

        const res = await harness.handlers.handleFailedOutcome(
          PAYMENT_ID,
          'Duplicate failure',
        );

        expect(res.applied).toBe(false);
        expect(res.payment.status).toBe(terminalStatus);
        expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
        expect(
          harness.paymentRepository.updateWithVersion,
        ).not.toHaveBeenCalled();
        expect(harness.failedEvents).toHaveLength(0);
      },
    );
  });
});
