import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type { Payment } from '../../../database/schema/index.js';
import type { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import {
  DEFAULT_REQUERY_SCHEDULE_CONFIG,
  computeInitialRequeryAt,
  computeNextRequeryAt,
} from '../../biller-integration/commands/requery-payment.config.js';
import {
  CURRENCY_EGP,
  MAX_RAW_ERROR_CODE_LENGTH,
  STRICT_BILLER_TIMEOUT_MS,
} from '../../biller-integration/constants/biller-integration.constants.js';
import {
  BILLER_RESULT_STATUS,
  type BillerPaymentResult,
} from '../../biller-integration/dto/biller-result.dto.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../../biller-integration/errors/biller-error.types.js';
import { BillerHttpTimeoutError } from '../../biller-integration/errors/biller-integration.errors.js';
import type { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import type { IBillerAdapter } from '../../biller-integration/interfaces/biller-adapter.interface.js';
import { PaymentProcessingModule } from '../payment-processing.module.js';
import {
  PAYMENT_EVENT_PUBLISHER,
  type PaymentEventPublisher,
} from '../ports/payment-event-publisher.port.js';
import type { PaymentAttemptRepository } from '../repositories/payment-attempt.repository.js';
import type { PaymentRepository } from '../repositories/payment.repository.js';
import {
  INITIAL_DISPATCH_ATTEMPT_NUMBER,
  PaymentExecutionService,
  type DispatchPaymentInput,
} from '../services/payment-execution.service.js';
import { formatPaymentAttemptRequestHash } from '../services/payment-idempotency.service.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';

const PAYMENT_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const AGENT_ID = '33333333-3333-4333-8333-333333333333';
const BILLER_ID = '44444444-4444-4444-8444-444444444444';
const SERVICE_ID = '55555555-5555-4555-8555-555555555555';
const WALLET_ID = '66666666-6666-4666-8666-666666666666';
const REQUEST_HASH = 'a'.repeat(64);
const NOW = new Date('2026-04-15T12:00:00.000Z');

function createSentPayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: PAYMENT_ID,
    idempotencyKey: 'idem-key-001',
    paymentReference: 'PAY-20260415-ABCD1234',
    customerId: CUSTOMER_ID,
    agentId: null,
    serviceId: SERVICE_ID,
    customerIdentifier: 'MTR-123456',
    billAmount: '150.00',
    serviceFee: '2.50',
    totalAmount: '152.50',
    agentCommission: '0.00',
    status: 'SentToBiller',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 2,
    createdAt: new Date('2026-04-15T11:59:55.000Z'),
    updatedAt: new Date('2026-04-15T11:59:56.000Z'),
    ...overrides,
  };
}

function createHarness(options: {
  initialPayment?: Payment;
  lockedPayment?: Payment | null;
  adapterPayImpl?: IBillerAdapter['pay'];
  commitError?: Error;
}) {
  const sentPayment = options.initialPayment ?? createSentPayment();
  const lockedPayment =
    options.lockedPayment !== undefined ? options.lockedPayment : sentPayment;
  const eventsTimeline: string[] = [];

  const fakeTx = { __isFakeTx: true } as unknown as DrizzleTx;

  const db = {
    transaction: vi.fn(async <T>(cb: (tx: DrizzleTx) => Promise<T>) => {
      eventsTimeline.push('tx:start');
      const result = await cb(fakeTx);
      if (options.commitError) {
        eventsTimeline.push('tx:rollback');
        throw options.commitError;
      }
      eventsTimeline.push('tx:commit');
      return result;
    }),
  } as unknown as DrizzleDb;

  const paymentRepository = {
    findForUpdate: vi.fn(async () => lockedPayment),
    updateWithVersion: vi.fn(
      async (
        paymentId: string,
        expectedVersion: number,
        patch: Partial<Payment>,
      ): Promise<Payment | null> => {
        if (!lockedPayment || lockedPayment.paymentId !== paymentId) {
          return null;
        }
        return {
          ...lockedPayment,
          ...patch,
          version: expectedVersion + 1,
          updatedAt: NOW,
        };
      },
    ),
  };

  const paymentAttemptRepository = {
    save: vi.fn(async (attempt: Record<string, unknown>) => ({
      attemptId: '77777777-7777-4777-8777-777777777777',
      ...attempt,
    })),
  };

  const adapterPay = vi.fn(
    async (input: Parameters<IBillerAdapter['pay']>[0]) => {
      eventsTimeline.push('adapter:pay');
      if (options.adapterPayImpl) {
        return options.adapterPayImpl(input);
      }
      return {
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: input.paymentReference,
        billerTransactionId: 'ELC-TX-9001',
        amount: input.amount,
        currency: CURRENCY_EGP,
        confirmedAt: NOW,
        receiptNumber: 'RCPT-9001',
      };
    },
  );

  const adapter: IBillerAdapter = {
    billerId: BILLER_ID,
    adapterType: 'REST_JSON',
    inquire: vi.fn(),
    pay: adapterPay,
    requery: vi.fn(),
  };

  const billerAdapterFactory = {
    resolve: vi.fn(async () => adapter),
  };

  const walletsService = {
    finalizeCharge: vi.fn(async () => {
      eventsTimeline.push('wallet:finalizeCharge');
      return {};
    }),
    creditCommission: vi.fn(async () => {
      eventsTimeline.push('wallet:creditCommission');
      return {};
    }),
    releaseHold: vi.fn(async () => {
      eventsTimeline.push('wallet:releaseHold');
      return {};
    }),
  };

  const paymentEventPublisher = {
    publishCompleted: vi.fn((_payload: PaymentCompletedEvent) => {
      eventsTimeline.push(`event:${PAYMENT_EVENTS.COMPLETED}`);
    }),
    publishFailed: vi.fn((_payload: PaymentFailedEvent) => {
      eventsTimeline.push(`event:${PAYMENT_EVENTS.FAILED}`);
    }),
  };

  const stateMachine = new PaymentStateMachine();

  const service = new PaymentExecutionService(
    db,
    paymentRepository as unknown as PaymentRepository,
    paymentAttemptRepository as unknown as PaymentAttemptRepository,
    stateMachine,
    billerAdapterFactory as unknown as BillerAdapterFactory,
    walletsService as unknown as WalletsService,
    paymentEventPublisher satisfies PaymentEventPublisher,
    DEFAULT_REQUERY_SCHEDULE_CONFIG,
  );

  const dispatchInput: DispatchPaymentInput = {
    payment: sentPayment,
    billerId: BILLER_ID,
    fundingWalletId: WALLET_ID,
    requestPayloadHash: REQUEST_HASH,
  };

  return {
    service,
    dispatchInput,
    fakeTx,
    db,
    paymentRepository,
    paymentAttemptRepository,
    billerAdapterFactory,
    adapter,
    adapterPay,
    walletsService,
    paymentEventPublisher,
    eventsTimeline,
  };
}

describe('PaymentExecutionService (FR-09, FR-12, FR-13, Hard Cases 2 & 3)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Confirmed outcome (ElectroCo / AquaCo)', () => {
    it('dispatches outside DB tx, transitions SentToBiller -> Completed, finalizes charge without commission for Customer, records attempt 0, and emits COMPLETED strictly after commit', async () => {
      const harness = createHarness({});

      const res = await harness.service.dispatchAndResolvePayment(
        harness.dispatchInput,
        NOW,
      );

      expect(res.outcome).toBe('Confirmed');
      expect(res.payment.status).toBe('Completed');
      expect(res.result.status).toBe('Completed');
      expect(res.billerTransactionId).toBe('ELC-TX-9001');
      expect(res.receiptNumber).toBe('RCPT-9001');
      expect(res.nextRetryAt).toBeNull();

      // Verify adapter.pay ran strictly before DB transaction opened and received billAmount (not totalAmount)
      expect(harness.billerAdapterFactory.resolve).toHaveBeenCalledWith(
        BILLER_ID,
      );
      expect(harness.adapterPay).toHaveBeenCalledWith({
        paymentReference: 'PAY-20260415-ABCD1234',
        idempotencyKey: 'idem-key-001',
        billerId: BILLER_ID,
        serviceId: SERVICE_ID,
        customerIdentifier: 'MTR-123456',
        amount: '150.00',
        currency: CURRENCY_EGP,
      });

      expect(harness.paymentRepository.findForUpdate).toHaveBeenCalledWith(
        PAYMENT_ID,
        harness.fakeTx,
      );
      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledWith(
        WALLET_ID,
        '152.50',
        '2.50',
        PAYMENT_ID,
        harness.fakeTx,
        expect.objectContaining({
          referenceCode: 'PAY-20260415-ABCD1234',
        }),
      );
      expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();

      expect(harness.paymentAttemptRepository.save).toHaveBeenCalledWith(
        {
          paymentId: PAYMENT_ID,
          attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
          requestPayloadHash: formatPaymentAttemptRequestHash(REQUEST_HASH),
          billerTransactionId: 'ELC-TX-9001',
          outcome: 'Confirmed',
          errorCode: null,
          attemptedAt: NOW,
        },
        harness.fakeTx,
      );

      expect(harness.paymentRepository.updateWithVersion).toHaveBeenCalledWith(
        PAYMENT_ID,
        2,
        {
          status: 'Completed',
          failureReason: null,
          nextRetryAt: null,
        },
        harness.fakeTx,
      );

      expect(
        harness.paymentEventPublisher.publishCompleted,
      ).toHaveBeenCalledTimes(1);
      expect(
        harness.paymentEventPublisher.publishFailed,
      ).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishCompleted,
      ).toHaveBeenCalledWith({
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-ABCD1234',
        customerId: CUSTOMER_ID,
        agentId: null,
        billAmount: '150.00',
        serviceFee: '2.50',
        totalAmount: '152.50',
        completedAt: NOW,
      });

      // Strict ordering: external call -> tx start -> wallet -> tx commit -> event emission
      expect(harness.eventsTimeline).toEqual([
        'adapter:pay',
        'tx:start',
        'wallet:finalizeCharge',
        'tx:commit',
        `event:${PAYMENT_EVENTS.COMPLETED}`,
      ]);
    });

    it('credits Agent commission in the same transaction when agentCommission > 0.00', async () => {
      const agentPayment = createSentPayment({
        customerId: AGENT_ID,
        agentId: AGENT_ID,
        billAmount: '200.00',
        serviceFee: '2.50',
        totalAmount: '202.50',
        agentCommission: '1.00',
      });
      const harness = createHarness({ initialPayment: agentPayment });

      const res = await harness.service.dispatchAndResolvePayment(
        harness.dispatchInput,
        NOW,
      );

      expect(res.outcome).toBe('Confirmed');
      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledWith(
        WALLET_ID,
        '202.50',
        '2.50',
        PAYMENT_ID,
        harness.fakeTx,
        expect.anything(),
      );
      expect(harness.walletsService.creditCommission).toHaveBeenCalledWith(
        WALLET_ID,
        '1.00',
        PAYMENT_ID,
        harness.fakeTx,
        expect.objectContaining({
          referenceCode: 'PAY-20260415-ABCD1234',
        }),
      );
      expect(harness.eventsTimeline).toEqual([
        'adapter:pay',
        'tx:start',
        'wallet:finalizeCharge',
        'wallet:creditCommission',
        'tx:commit',
        `event:${PAYMENT_EVENTS.COMPLETED}`,
      ]);
      expect(
        harness.paymentEventPublisher.publishCompleted,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: AGENT_ID,
          totalAmount: '202.50',
        }),
      );
    });

    it('does not credit commission when Agent payment has 0.00 promotional commission', async () => {
      const promoAgentPayment = createSentPayment({
        customerId: AGENT_ID,
        agentId: AGENT_ID,
        billAmount: '200.00',
        serviceFee: '0.00',
        totalAmount: '200.00',
        agentCommission: '0.00',
      });
      const harness = createHarness({ initialPayment: promoAgentPayment });

      await harness.service.dispatchAndResolvePayment(
        harness.dispatchInput,
        NOW,
      );

      expect(harness.walletsService.finalizeCharge).toHaveBeenCalledTimes(1);
      expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
    });
  });

  describe('Accepted outcome (Async TopUpNet / Batch NetCo)', () => {
    it('keeps payment in SentToBiller with funds held, records attempt 0, and emits no terminal event', async () => {
      const acceptedAt = new Date('2026-04-15T12:00:01.000Z');
      const harness = createHarness({
        adapterPayImpl: async (input) => ({
          status: BILLER_RESULT_STATUS.Accepted,
          subStatus: 'PendingCallback',
          paymentReference: input.paymentReference,
          billerTransactionId: 'TUN-ASYNC-777',
          amount: input.amount,
          currency: CURRENCY_EGP,
          acceptedAt,
        }),
      });

      const res = await harness.service.dispatchAndResolvePayment(
        harness.dispatchInput,
        NOW,
      );

      expect(res.outcome).toBe('Accepted');
      expect(res.payment.status).toBe('SentToBiller');
      expect(res.billerTransactionId).toBe('TUN-ASYNC-777');
      expect(res.message).toMatch(/awaiting asynchronous confirmation/i);

      expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();
      expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
      expect(
        harness.paymentRepository.updateWithVersion,
      ).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishCompleted,
      ).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishFailed,
      ).not.toHaveBeenCalled();

      expect(harness.paymentAttemptRepository.save).toHaveBeenCalledWith(
        {
          paymentId: PAYMENT_ID,
          attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
          requestPayloadHash: formatPaymentAttemptRequestHash(REQUEST_HASH),
          billerTransactionId: 'TUN-ASYNC-777',
          outcome: 'Accepted',
          errorCode: 'PendingCallback',
          attemptedAt: acceptedAt,
        },
        harness.fakeTx,
      );
    });
  });

  describe('Refused outcome (AquaCo refusal — Hard Case 3)', () => {
    it('transitions SentToBiller -> Failed -> Refunded, releases hold in same tx, records attempt 0, and emits FAILED strictly after commit', async () => {
      const harness = createHarness({
        adapterPayImpl: async (input) => ({
          status: BILLER_RESULT_STATUS.Refused,
          paymentReference: input.paymentReference,
          billerTransactionId: 'AQC-REF-404',
          canonicalErrorCode:
            CANONICAL_BILLER_ERROR_CODES.ACCOUNT_INACTIVE_OR_SUSPENDED,
          customerSafeReason:
            'This biller account is currently inactive or suspended.',
          rawBillerErrorCode: 'SOAP_ERR_403_INACTIVE',
        }),
      });

      const res = await harness.service.dispatchAndResolvePayment(
        harness.dispatchInput,
        NOW,
      );

      expect(res.outcome).toBe('Refused');
      expect(res.payment.status).toBe('Refunded');
      expect(res.payment.failureReason).toBe(
        'This biller account is currently inactive or suspended.',
      );
      expect(res.message).toBe(
        'This biller account is currently inactive or suspended.',
      );

      expect(harness.walletsService.releaseHold).toHaveBeenCalledWith(
        WALLET_ID,
        '152.50',
        PAYMENT_ID,
        harness.fakeTx,
        expect.objectContaining({
          referenceCode: 'PAY-20260415-ABCD1234',
        }),
      );
      expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();
      expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();

      expect(harness.paymentAttemptRepository.save).toHaveBeenCalledWith(
        {
          paymentId: PAYMENT_ID,
          attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
          requestPayloadHash: formatPaymentAttemptRequestHash(REQUEST_HASH),
          billerTransactionId: 'AQC-REF-404',
          outcome: 'Refused',
          errorCode: 'SOAP_ERR_403_INACTIVE',
          attemptedAt: NOW,
        },
        harness.fakeTx,
      );

      expect(harness.paymentRepository.updateWithVersion).toHaveBeenCalledWith(
        PAYMENT_ID,
        2,
        {
          status: 'Refunded',
          failureReason:
            'This biller account is currently inactive or suspended.',
          nextRetryAt: null,
        },
        harness.fakeTx,
      );

      expect(
        harness.paymentEventPublisher.publishFailed,
      ).toHaveBeenCalledTimes(1);
      expect(
        harness.paymentEventPublisher.publishCompleted,
      ).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishFailed,
      ).toHaveBeenCalledWith({
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-ABCD1234',
        customerId: CUSTOMER_ID,
        totalAmount: '152.50',
        failureReason:
          'This biller account is currently inactive or suspended.',
        failedAt: NOW,
      });

      expect(harness.eventsTimeline).toEqual([
        'adapter:pay',
        'tx:start',
        'wallet:releaseHold',
        'tx:commit',
        `event:${PAYMENT_EVENTS.FAILED}`,
      ]);
    });
  });

  describe('Timeout & Uncertain Outcomes (Hard Case 2)', () => {
    it('transitions SentToBiller -> Unknown on adapter Timeout, keeps funds held, schedules 1/5/15m requery from timeoutAt, and emits no events', async () => {
      const timeoutAt = new Date('2026-04-15T12:00:10.000Z');
      const harness = createHarness({
        adapterPayImpl: async (input) => ({
          status: BILLER_RESULT_STATUS.Timeout,
          paymentReference: input.paymentReference,
          canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
          customerSafeReason:
            'The biller did not respond in time. Your payment status is being verified.',
          rawBillerErrorCode: 'ETIMEDOUT',
          elapsedMs: STRICT_BILLER_TIMEOUT_MS,
        }),
      });

      const res = await harness.service.dispatchAndResolvePayment(
        harness.dispatchInput,
        timeoutAt,
      );

      const expectedFirstRetryAt = computeInitialRequeryAt(timeoutAt);
      expect(expectedFirstRetryAt.toISOString()).toBe(
        '2026-04-15T12:01:10.000Z',
      );
      expect(computeNextRequeryAt(timeoutAt, 1)?.toISOString()).toBe(
        '2026-04-15T12:05:10.000Z',
      );
      expect(computeNextRequeryAt(timeoutAt, 2)?.toISOString()).toBe(
        '2026-04-15T12:15:10.000Z',
      );
      expect(computeNextRequeryAt(timeoutAt, 3)).toBeNull();

      expect(res.outcome).toBe('Unknown');
      expect(res.payment.status).toBe('Unknown');
      expect(res.nextRetryAt?.toISOString()).toBe(
        expectedFirstRetryAt.toISOString(),
      );
      expect(res.scheduledRequeryOffsetsMinutes).toEqual([1, 5, 15]);
      expect(res.message).toMatch(/still being processed/i);

      // Zero automatic refund or charge capture
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
      expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();
      expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();

      expect(harness.paymentAttemptRepository.save).toHaveBeenCalledWith(
        {
          paymentId: PAYMENT_ID,
          attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
          requestPayloadHash: formatPaymentAttemptRequestHash(REQUEST_HASH),
          billerTransactionId: null,
          outcome: 'Timeout',
          errorCode: 'ETIMEDOUT',
          attemptedAt: timeoutAt,
        },
        harness.fakeTx,
      );

      expect(harness.paymentRepository.updateWithVersion).toHaveBeenCalledWith(
        PAYMENT_ID,
        2,
        {
          status: 'Unknown',
          retryCount: 0,
          nextRetryAt: expectedFirstRetryAt,
        },
        harness.fakeTx,
      );

      expect(
        harness.paymentEventPublisher.publishCompleted,
      ).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishFailed,
      ).not.toHaveBeenCalled();
    });

    it('enforces the explicit 10-second timeout ceiling when an adapter hangs without resolving', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-15T12:00:00.000Z'));

      const harness = createHarness({
        adapterPayImpl: () => new Promise<BillerPaymentResult>(() => undefined),
      });

      const pendingResult = harness.service.dispatchAndResolvePayment(
        harness.dispatchInput,
      );

      await vi.advanceTimersByTimeAsync(STRICT_BILLER_TIMEOUT_MS);
      const res = await pendingResult;

      expect(res.outcome).toBe('Unknown');
      expect(res.payment.status).toBe('Unknown');
      expect(res.nextRetryAt?.toISOString()).toBe('2026-04-15T12:01:10.000Z');
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishCompleted,
      ).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishFailed,
      ).not.toHaveBeenCalled();
      expect(harness.paymentAttemptRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          attemptNumber: 0,
          outcome: 'Timeout',
          errorCode: 'ETIMEDOUT',
          attemptedAt: new Date('2026-04-15T12:00:10.000Z'),
        }),
        harness.fakeTx,
      );
    });

    it('treats TechnicalError and thrown BillerHttpTimeoutError/unexpected errors as Unknown with funds held (zero premature refund)', async () => {
      const oversizedCode = 'X'.repeat(200);
      const techErrorHarness = createHarness({
        adapterPayImpl: async (input) => ({
          status: BILLER_RESULT_STATUS.TechnicalError,
          paymentReference: input.paymentReference,
          canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
          customerSafeReason: 'The biller service is temporarily unavailable.',
          rawBillerErrorCode: oversizedCode,
          httpStatus: 503,
        }),
      });

      const techRes = await techErrorHarness.service.dispatchAndResolvePayment(
        techErrorHarness.dispatchInput,
        NOW,
      );

      expect(techRes.outcome).toBe('Unknown');
      expect(techRes.payment.status).toBe('Unknown');
      expect(
        techErrorHarness.walletsService.releaseHold,
      ).not.toHaveBeenCalled();
      expect(
        techErrorHarness.paymentEventPublisher.publishCompleted,
      ).not.toHaveBeenCalled();
      expect(
        techErrorHarness.paymentEventPublisher.publishFailed,
      ).not.toHaveBeenCalled();
      expect(
        techErrorHarness.paymentAttemptRepository.save,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'Timeout',
          errorCode: 'X'.repeat(MAX_RAW_ERROR_CODE_LENGTH),
        }),
        techErrorHarness.fakeTx,
      );

      const thrownTimeoutHarness = createHarness({
        adapterPayImpl: async () => {
          throw new BillerHttpTimeoutError(
            BILLER_ID,
            STRICT_BILLER_TIMEOUT_MS,
            STRICT_BILLER_TIMEOUT_MS,
          );
        },
      });

      const thrownRes =
        await thrownTimeoutHarness.service.dispatchAndResolvePayment(
          thrownTimeoutHarness.dispatchInput,
          NOW,
        );

      expect(thrownRes.outcome).toBe('Unknown');
      expect(thrownRes.payment.status).toBe('Unknown');
      expect(
        thrownTimeoutHarness.walletsService.releaseHold,
      ).not.toHaveBeenCalled();
    });
  });

  describe('Concurrency guard & post-commit safety', () => {
    it('guards against stale/duplicate transitions when findForUpdate sees payment is no longer SentToBiller', async () => {
      const alreadyCompleted = createSentPayment({
        status: 'Completed',
        version: 3,
      });
      const harness = createHarness({
        lockedPayment: alreadyCompleted,
      });

      const res = await harness.service.dispatchAndResolvePayment(
        harness.dispatchInput,
        NOW,
      );

      expect(res.outcome).toBe('AlreadyResolved');
      expect(res.payment.status).toBe('Completed');
      expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();
      expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();
      expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
      expect(harness.paymentAttemptRepository.save).not.toHaveBeenCalled();
      expect(
        harness.paymentRepository.updateWithVersion,
      ).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishCompleted,
      ).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishFailed,
      ).not.toHaveBeenCalled();
    });

    it('never publishes PAYMENT_EVENTS when the DB transaction fails to commit', async () => {
      const harness = createHarness({
        commitError: new Error('DB commit failed'),
      });

      await expect(
        harness.service.dispatchAndResolvePayment(harness.dispatchInput, NOW),
      ).rejects.toThrow('DB commit failed');

      expect(
        harness.paymentEventPublisher.publishCompleted,
      ).not.toHaveBeenCalled();
      expect(
        harness.paymentEventPublisher.publishFailed,
      ).not.toHaveBeenCalled();
      expect(harness.eventsTimeline).toEqual([
        'adapter:pay',
        'tx:start',
        'wallet:finalizeCharge',
        'tx:rollback',
      ]);
    });

    it('does not fail an already-committed payment if the publisher throws synchronously', async () => {
      const harness = createHarness({});
      harness.paymentEventPublisher.publishCompleted.mockImplementationOnce(
        () => {
          throw new Error('Publisher failed synchronously');
        },
      );

      const res = await harness.service.dispatchAndResolvePayment(
        harness.dispatchInput,
        NOW,
      );

      expect(res.outcome).toBe('Confirmed');
      expect(res.payment.status).toBe('Completed');
    });
  });

  describe('NestJS module registration', () => {
    it('exports PaymentExecutionService and PAYMENT_EVENT_PUBLISHER from PaymentProcessingModule without requiring a Kafka broker', async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [PaymentProcessingModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return {};
          }
          return undefined;
        })
        .compile();

      const resolved = moduleRef.get(PaymentExecutionService);
      const publisher = moduleRef.get<PaymentEventPublisher>(
        PAYMENT_EVENT_PUBLISHER,
      );
      expect(resolved).toBeInstanceOf(PaymentExecutionService);
      expect(publisher).toBeDefined();
      await moduleRef.close();
    });
  });
});
