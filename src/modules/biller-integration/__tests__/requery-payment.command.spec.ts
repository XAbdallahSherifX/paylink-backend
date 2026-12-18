import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  BillerService,
  NewPaymentAttempt,
  Payment,
  PaymentAttempt,
} from '../../../database/schema/index.js';
import {
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import type {
  IAppendOnlyAuditService,
  ImmutableAuditLog,
} from '../../audit/interfaces/audit-service.interface.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { PaymentAttemptRepository } from '../../payment-processing/repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import { BillerIntegrationModule } from '../biller-integration.module.js';
import {
  REQUERY_CLOCK,
  REQUERY_SCHEDULE_CONFIG,
  computeInitialRequeryAt,
  computeNextRequeryAt,
  loadRequeryScheduleConfig,
} from '../commands/requery-payment.config.js';
import { RequeryPaymentCommand } from '../commands/requery-payment.command.js';
import {
  BILLER_RESULT_STATUS,
  type BillerRequeryResult,
} from '../dto/biller-result.dto.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  CANONICAL_ERROR_MESSAGES,
} from '../errors/biller-error.types.js';
import { BillerConfigurationError } from '../errors/biller-integration.errors.js';
import { BillerAdapterFactory } from '../factory/biller-adapter.factory.js';
import type { IBillerAdapter } from '../interfaces/biller-adapter.interface.js';
import type {
  FinalizeConfirmedPaymentInput,
  FinalizeFailedPaymentInput,
  IPaymentFinalizationPort,
} from '../interfaces/payment-finalization.port.js';

const MINUTE_MS = 60_000;

function makeUnknownPayment(
  timeoutAt: Date,
  overrides: Partial<Payment> = {},
): Payment {
  return {
    paymentId: '00000000-0000-4000-8000-000000000501',
    idempotencyKey: 'idem-unknown-1',
    paymentReference: 'PAY-20261217-UNK1',
    customerId: '00000000-0000-4000-8000-000000000010',
    agentId: null,
    serviceId: '00000000-0000-4000-8000-000000000020',
    customerIdentifier: 'MTR-1001',
    billAmount: '350.00',
    serviceFee: '2.50',
    totalAmount: '352.50',
    agentCommission: '0.00',
    status: 'Unknown',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: new Date(timeoutAt.getTime() + 1 * MINUTE_MS),
    version: 1,
    createdAt: new Date(timeoutAt.getTime() - 10_000),
    updatedAt: timeoutAt,
    ...overrides,
  };
}

function makeBillerService(overrides: Partial<BillerService> = {}): BillerService {
  return {
    serviceId: '00000000-0000-4000-8000-000000000020',
    billerId: '00000000-0000-4000-8000-000000000099',
    serviceName: 'Electricity bills',
    requiredFieldsSchema: { meter_number: 'string' },
    isActive: true,
    ...overrides,
  };
}

describe('RequeryPaymentCommand (FR-13)', () => {
  const baseTimeoutAt = new Date('2026-12-17T12:00:00.000Z');

  describe('Retry schedule configuration (1, 5, 15 minutes from timeoutAt)', () => {
    it('loads default [1, 5, 15] minute schedule and parses custom REQUERY_RETRY_INTERVALS_MINUTES', () => {
      const defaults = loadRequeryScheduleConfig({});
      expect(defaults.intervalsMinutes).toEqual([1, 5, 15]);
      expect(defaults.maxAttempts).toBe(3);

      const custom = loadRequeryScheduleConfig({
        REQUERY_RETRY_INTERVALS_MINUTES: '2, 10, 30',
      });
      expect(custom.intervalsMinutes).toEqual([2, 10, 30]);
      expect(custom.maxAttempts).toBe(3);

      expect(computeInitialRequeryAt(baseTimeoutAt)).toEqual(
        new Date('2026-12-17T12:01:00.000Z'),
      );
      expect(computeNextRequeryAt(baseTimeoutAt, 1)).toEqual(
        new Date('2026-12-17T12:05:00.000Z'),
      );
      expect(computeNextRequeryAt(baseTimeoutAt, 2)).toEqual(
        new Date('2026-12-17T12:15:00.000Z'),
      );
      expect(computeNextRequeryAt(baseTimeoutAt, 3)).toBeNull();
    });

    it('rejects malformed or non-increasing retry interval configurations', () => {
      expect(() =>
        loadRequeryScheduleConfig({
          REQUERY_RETRY_INTERVALS_MINUTES: '0,5,15',
        }),
      ).toThrow(BillerConfigurationError);

      expect(() =>
        loadRequeryScheduleConfig({
          REQUERY_RETRY_INTERVALS_MINUTES: '5,1,15',
        }),
      ).toThrow(BillerConfigurationError);

      expect(() =>
        loadRequeryScheduleConfig({
          REQUERY_RETRY_INTERVALS_MINUTES: 'abc',
        }),
      ).toThrow(BillerConfigurationError);
    });
  });

  describe('Command execution across 1/5/15-minute intervals and outcomes', () => {
    let currentTime: Date;
    let paymentStore: Map<string, Payment>;
    let attemptStore: Map<string, PaymentAttempt[]>;

    let requerySpy: ReturnType<typeof vi.fn<IBillerAdapter['requery']>>;
    let resolveAdapterSpy: ReturnType<typeof vi.fn>;
    let findServiceByIdSpy: ReturnType<typeof vi.fn>;
    let findDueRetriesSpy: ReturnType<typeof vi.fn>;
    let updateWithVersionSpy: ReturnType<typeof vi.fn>;
    let saveAttemptSpy: ReturnType<typeof vi.fn>;
    let finalizeConfirmedSpy: ReturnType<
      typeof vi.fn<IPaymentFinalizationPort['finalizeConfirmedPayment']>
    >;
    let finalizeFailedSpy: ReturnType<
      typeof vi.fn<IPaymentFinalizationPort['finalizeFailedPayment']>
    >;
    let auditLogActionSpy: ReturnType<
      typeof vi.fn<IAppendOnlyAuditService['logAction']>
    >;

    let command: RequeryPaymentCommand;

    function createHarness() {
      currentTime = new Date(baseTimeoutAt.getTime() + 1 * MINUTE_MS);
      paymentStore = new Map();
      attemptStore = new Map();

      const mockTx = {} as unknown as DrizzleTx;
      const mockDb = {
        transaction: vi.fn(
          async <T>(cb: (tx: DrizzleTx) => Promise<T>): Promise<T> => cb(mockTx),
        ),
      } as unknown as DrizzleDb;

      requerySpy = vi.fn<IBillerAdapter['requery']>();
      const fakeAdapter: IBillerAdapter = {
        billerId: '00000000-0000-4000-8000-000000000099',
        adapterType: 'REST_JSON',
        inquire: vi.fn(),
        pay: vi.fn(),
        requery: requerySpy,
      };
      resolveAdapterSpy = vi.fn(async () => fakeAdapter);
      findServiceByIdSpy = vi.fn(async () => makeBillerService());

      const findByIdSpy = vi.fn(async (paymentId: string) => {
        const p = paymentStore.get(paymentId);
        return p ? { ...p } : null;
      });
      const findForUpdateSpy = vi.fn(async (paymentId: string) => {
        const p = paymentStore.get(paymentId);
        return p ? { ...p } : null;
      });
      findDueRetriesSpy = vi.fn(async (now: Date) =>
        [...paymentStore.values()]
          .filter(
            (p) =>
              p.status === 'Unknown' &&
              p.nextRetryAt !== null &&
              p.nextRetryAt.getTime() <= now.getTime(),
          )
          .map((p) => ({ ...p })),
      );
      updateWithVersionSpy = vi.fn(
        async (
          paymentId: string,
          expectedVersion: number,
          patch: Partial<Payment>,
        ) => {
          const existing = paymentStore.get(paymentId);
          if (!existing || existing.version !== expectedVersion) {
            return null;
          }
          const updated: Payment = {
            ...existing,
            ...patch,
            version: expectedVersion + 1,
            updatedAt: new Date(currentTime.getTime()),
          };
          paymentStore.set(paymentId, updated);
          return { ...updated };
        },
      );

      const findAttemptsByPaymentIdSpy = vi.fn(async (paymentId: string) => [
        ...(attemptStore.get(paymentId) ?? []),
      ]);
      saveAttemptSpy = vi.fn(async (attempt: NewPaymentAttempt) => {
        const existing = attemptStore.get(attempt.paymentId) ?? [];
        const saved: PaymentAttempt = {
          attemptId: `00000000-0000-4000-8000-${String(existing.length + 1).padStart(12, '0')}`,
          paymentId: attempt.paymentId,
          attemptNumber: attempt.attemptNumber,
          requestPayloadHash: attempt.requestPayloadHash,
          billerTransactionId: attempt.billerTransactionId ?? null,
          outcome: attempt.outcome,
          errorCode: attempt.errorCode ?? null,
          attemptedAt: attempt.attemptedAt ?? new Date(currentTime.getTime()),
        };
        attemptStore.set(attempt.paymentId, [...existing, saved]);
        return saved;
      });

      finalizeConfirmedSpy = vi.fn<
        IPaymentFinalizationPort['finalizeConfirmedPayment']
      >(async (input: FinalizeConfirmedPaymentInput) => {
        const p = paymentStore.get(input.payment.paymentId);
        if (p) {
          paymentStore.set(p.paymentId, {
            ...p,
            status: 'Completed',
            nextRetryAt: null,
            version: p.version + 1,
          });
        }
        return { paymentStatus: 'Completed' as const };
      });

      finalizeFailedSpy = vi.fn<
        IPaymentFinalizationPort['finalizeFailedPayment']
      >(async (input: FinalizeFailedPaymentInput) => {
        const p = paymentStore.get(input.payment.paymentId);
        if (p) {
          paymentStore.set(p.paymentId, {
            ...p,
            status: 'Failed',
            failureReason: input.customerSafeReason,
            nextRetryAt: null,
            version: p.version + 1,
          });
        }
        return { paymentStatus: 'Failed' as const };
      });

      auditLogActionSpy = vi.fn<IAppendOnlyAuditService['logAction']>(
        async () => ({}) as ImmutableAuditLog,
      );

      command = new RequeryPaymentCommand(
        mockDb,
        {
          findById: findByIdSpy,
          findForUpdate: findForUpdateSpy,
          findDueRetries: findDueRetriesSpy,
          updateWithVersion: updateWithVersionSpy,
        } as unknown as PaymentRepository,
        {
          findByPaymentId: findAttemptsByPaymentIdSpy,
          save: saveAttemptSpy,
        } as unknown as PaymentAttemptRepository,
        {
          findById: findServiceByIdSpy,
        } as unknown as BillerServiceRepository,
        {
          resolve: resolveAdapterSpy,
        } as unknown as BillerAdapterFactory,
        {
          finalizeConfirmedPayment: finalizeConfirmedSpy,
          finalizeFailedPayment: finalizeFailedSpy,
        },
        {
          logAction: auditLogActionSpy,
        },
        loadRequeryScheduleConfig({}),
        () => new Date(currentTime.getTime()),
      );
    }

    beforeEach(() => {
      createHarness();
    });

    it('definitively confirms an Unknown payment on attempt 1 (T + 1m), logs ReQuery attempt, forwards completion, and cancels remaining retries', async () => {
      const payment = makeUnknownPayment(baseTimeoutAt);
      paymentStore.set(payment.paymentId, payment);

      const confirmedResult: BillerRequeryResult = {
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: payment.paymentReference,
        billerTransactionId: 'ELC-TXN-REQUERY-1',
        amount: '350.00',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-17T12:00:55.000Z'),
        receiptNumber: 'ELC-RCP-1',
      };
      requerySpy.mockResolvedValueOnce(confirmedResult);

      const outcome = await command.execute(payment.paymentId);

      expect(outcome).toEqual({
        status: 'Confirmed',
        paymentId: payment.paymentId,
        paymentReference: payment.paymentReference,
        paymentStatus: 'Completed',
        requeryAttemptNumber: 1,
        attemptNumber: 1,
        billerTransactionId: 'ELC-TXN-REQUERY-1',
        nextRetryAt: null,
      });

      expect(saveAttemptSpy).toHaveBeenCalledTimes(1);
      const saved = saveAttemptSpy.mock.calls[0]![0] as NewPaymentAttempt;
      expect(saved.attemptNumber).toBe(1);
      expect(saved.outcome).toBe('Confirmed');
      expect(saved.billerTransactionId).toBe('ELC-TXN-REQUERY-1');
      expect(saved.errorCode).toBeNull();
      expect(saved.requestPayloadHash).toMatch(/^ReQuery:1:[0-9a-f]{64}$/);
      expect(saved.attemptedAt).toEqual(new Date('2026-12-17T12:01:00.000Z'));

      expect(finalizeConfirmedSpy).toHaveBeenCalledTimes(1);
      expect(finalizeConfirmedSpy.mock.calls[0]![0]).toMatchObject({
        paymentReference: payment.paymentReference,
        billerTransactionId: 'ELC-TXN-REQUERY-1',
        exchangeType: 'ReQuery',
      });
      expect(finalizeFailedSpy).not.toHaveBeenCalled();
      expect(paymentStore.get(payment.paymentId)?.status).toBe('Completed');
      expect(paymentStore.get(payment.paymentId)?.nextRetryAt).toBeNull();
    });

    it('forwards explicit biller refusal (Unknown -> Failed -> Refunded), preserves raw error code, and cancels remaining retries', async () => {
      const payment = makeUnknownPayment(baseTimeoutAt, {
        retryCount: 1,
        nextRetryAt: new Date(baseTimeoutAt.getTime() + 5 * MINUTE_MS),
      });
      paymentStore.set(payment.paymentId, payment);
      currentTime = new Date(baseTimeoutAt.getTime() + 5 * MINUTE_MS);

      requerySpy.mockResolvedValueOnce({
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: payment.paymentReference,
        billerTransactionId: null,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED
          ],
        rawBillerErrorCode: 'ERR_OVERPAYMENT',
      });

      const outcome = await command.execute(payment.paymentId);

      expect(outcome).toEqual({
        status: 'Refused',
        paymentId: payment.paymentId,
        paymentReference: payment.paymentReference,
        paymentStatus: 'Failed',
        requeryAttemptNumber: 2,
        attemptNumber: 2,
        rawBillerErrorCode: 'ERR_OVERPAYMENT',
        nextRetryAt: null,
      });

      expect(saveAttemptSpy).toHaveBeenCalledTimes(1);
      const saved = saveAttemptSpy.mock.calls[0]![0] as NewPaymentAttempt;
      expect(saved.outcome).toBe('Refused');
      expect(saved.errorCode).toBe('ERR_OVERPAYMENT');
      expect(saved.requestPayloadHash).toMatch(/^ReQuery:2:[0-9a-f]{64}$/);

      expect(finalizeFailedSpy).toHaveBeenCalledTimes(1);
      expect(finalizeFailedSpy.mock.calls[0]![0]).toMatchObject({
        paymentReference: payment.paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
        rawBillerErrorCode: 'ERR_OVERPAYMENT',
        exchangeType: 'ReQuery',
      });
      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
      expect(paymentStore.get(payment.paymentId)?.status).toBe('Failed');
      expect(paymentStore.get(payment.paymentId)?.nextRetryAt).toBeNull();
    });

    it('walks 1m -> 5m -> 15m intervals across inconclusive outcomes (no record yet, pending, 5xx), keeping funds held with zero automatic refund and deferring to nightly reconciliation after 3 attempts', async () => {
      const payment = makeUnknownPayment(baseTimeoutAt);
      paymentStore.set(payment.paymentId, payment);

      // Before T + 1m -> NotDueYet, no biller call
      currentTime = new Date(baseTimeoutAt.getTime() + 30_000);
      const early = await command.execute(payment.paymentId);
      expect(early).toEqual({
        status: 'NotDueYet',
        paymentId: payment.paymentId,
        paymentReference: payment.paymentReference,
        paymentStatus: 'Unknown',
        nextRetryAt: new Date('2026-12-17T12:01:00.000Z'),
      });
      expect(requerySpy).not.toHaveBeenCalled();

      // Attempt 1 at T + 1m: Biller returns explicit NotFound (404 / NoRecordYet) -> INCONCLUSIVE (NO REFUND!)
      currentTime = new Date(baseTimeoutAt.getTime() + 1 * MINUTE_MS);
      requerySpy.mockResolvedValueOnce({
        status: BILLER_RESULT_STATUS.NotFound,
        paymentReference: payment.paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND
          ],
        rawBillerErrorCode: 'ELC_PAYMENT_NOT_FOUND',
      });

      const attempt1 = await command.execute(payment.paymentId);
      expect(attempt1).toEqual({
        status: 'Inconclusive',
        inconclusiveReason: 'NoRecordYet',
        paymentId: payment.paymentId,
        paymentReference: payment.paymentReference,
        paymentStatus: 'Unknown',
        requeryAttemptNumber: 1,
        attemptNumber: 1,
        rawBillerErrorCode: 'ELC_PAYMENT_NOT_FOUND',
        nextRetryAt: new Date('2026-12-17T12:05:00.000Z'),
        retriesExhausted: false,
      });
      expect(paymentStore.get(payment.paymentId)?.status).toBe('Unknown');
      expect(paymentStore.get(payment.paymentId)?.retryCount).toBe(1);
      expect(paymentStore.get(payment.paymentId)?.nextRetryAt).toEqual(
        new Date('2026-12-17T12:05:00.000Z'),
      );

      // Attempt 2 at T + 5m: Biller returns pending (Accepted) -> INCONCLUSIVE (NO REFUND!)
      currentTime = new Date(baseTimeoutAt.getTime() + 5 * MINUTE_MS);
      requerySpy.mockResolvedValueOnce({
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: payment.paymentReference,
        billerTransactionId: 'TUN-PENDING-2',
        amount: '350.00',
        currency: 'EGP',
        acceptedAt: new Date(currentTime.getTime()),
      });

      const attempt2 = await command.execute(payment.paymentId);
      expect(attempt2).toEqual({
        status: 'Inconclusive',
        inconclusiveReason: 'Pending',
        paymentId: payment.paymentId,
        paymentReference: payment.paymentReference,
        paymentStatus: 'Unknown',
        requeryAttemptNumber: 2,
        attemptNumber: 2,
        rawBillerErrorCode: null,
        nextRetryAt: new Date('2026-12-17T12:15:00.000Z'),
        retriesExhausted: false,
      });
      expect(paymentStore.get(payment.paymentId)?.status).toBe('Unknown');
      expect(paymentStore.get(payment.paymentId)?.retryCount).toBe(2);
      expect(paymentStore.get(payment.paymentId)?.nextRetryAt).toEqual(
        new Date('2026-12-17T12:15:00.000Z'),
      );

      // Attempt 3 at T + 15m: Biller returns 5xx TechnicalError -> INCONCLUSIVE, retries exhausted -> deferred to nightly reconciliation!
      currentTime = new Date(baseTimeoutAt.getTime() + 15 * MINUTE_MS);
      requerySpy.mockResolvedValueOnce({
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: payment.paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE
          ],
        rawBillerErrorCode: 'HTTP_503',
        httpStatus: 503,
      });

      const attempt3 = await command.execute(payment.paymentId);
      expect(attempt3).toEqual({
        status: 'Inconclusive',
        inconclusiveReason: 'BillerError',
        paymentId: payment.paymentId,
        paymentReference: payment.paymentReference,
        paymentStatus: 'Unknown',
        requeryAttemptNumber: 3,
        attemptNumber: 3,
        rawBillerErrorCode: 'HTTP_503',
        nextRetryAt: null,
        retriesExhausted: true,
      });

      // Zero automatic refunds or completions occurred across all 3 attempts
      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
      expect(finalizeFailedSpy).not.toHaveBeenCalled();
      expect(paymentStore.get(payment.paymentId)?.status).toBe('Unknown');
      expect(paymentStore.get(payment.paymentId)?.retryCount).toBe(3);
      expect(paymentStore.get(payment.paymentId)?.nextRetryAt).toBeNull();

      // All 3 ReQuery attempts were persisted in PaymentAttemptRepository
      const recordedAttempts = attemptStore.get(payment.paymentId) ?? [];
      expect(recordedAttempts).toHaveLength(3);
      expect(recordedAttempts.map((a) => a.attemptNumber)).toEqual([1, 2, 3]);
      expect(recordedAttempts.map((a) => a.errorCode)).toEqual([
        'ELC_PAYMENT_NOT_FOUND',
        null,
        'HTTP_503',
      ]);

      // Audit log recorded deferral to nightly reconciliation
      expect(auditLogActionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          actionType: 'RequeryRetriesExhausted',
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: payment.paymentId,
        }),
        expect.anything(),
      );

      // Calling execute a 4th time does NOT call the biller adapter
      const fourth = await command.execute(payment.paymentId);
      expect(fourth).toEqual({
        status: 'RetriesExhausted',
        paymentId: payment.paymentId,
        paymentReference: payment.paymentReference,
        paymentStatus: 'Unknown',
        retryCount: 3,
      });
      expect(requerySpy).toHaveBeenCalledTimes(3);
    });

    it('derives timeoutAt from the initial Timeout PaymentAttempt and avoids unique attemptNumber collisions in DB', async () => {
      const payment = makeUnknownPayment(baseTimeoutAt, {
        // Simulate Member 4 already logged initial pay() timeout as attemptNumber = 1
        updatedAt: new Date('2026-12-17T12:00:30.000Z'),
      });
      paymentStore.set(payment.paymentId, payment);
      attemptStore.set(payment.paymentId, [
        {
          attemptId: '00000000-0000-4000-8000-000000000001',
          paymentId: payment.paymentId,
          attemptNumber: 1,
          requestPayloadHash: 'InitialPay:abc123',
          billerTransactionId: null,
          outcome: 'Timeout',
          errorCode: 'ETIMEDOUT',
          attemptedAt: baseTimeoutAt,
        },
      ]);

      currentTime = new Date(baseTimeoutAt.getTime() + 1 * MINUTE_MS);
      requerySpy.mockResolvedValueOnce({
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference: payment.paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT],
        rawBillerErrorCode: 'ETIMEDOUT',
        elapsedMs: 10_000,
      });

      const res = await command.execute(payment.paymentId);
      expect(res).toMatchObject({
        status: 'Inconclusive',
        inconclusiveReason: 'BillerTimeout',
        requeryAttemptNumber: 1,
        attemptNumber: 2, // Avoids colliding with initial pay() attemptNumber = 1!
        nextRetryAt: new Date('2026-12-17T12:05:00.000Z'), // Measured from baseTimeoutAt!
      });
    });

    it('skips non-Unknown payments and safely aborts if an async callback finalizes the payment mid-requery', async () => {
      // 1. Already Completed payment -> SkippedNotUnknown without calling biller
      const completed = makeUnknownPayment(baseTimeoutAt, {
        paymentId: '00000000-0000-4000-8000-000000000601',
        status: 'Completed',
        nextRetryAt: null,
      });
      paymentStore.set(completed.paymentId, completed);

      const skipped = await command.execute(completed.paymentId);
      expect(skipped).toEqual({
        status: 'SkippedNotUnknown',
        paymentId: completed.paymentId,
        paymentReference: completed.paymentReference,
        paymentStatus: 'Completed',
      });
      expect(requerySpy).not.toHaveBeenCalled();

      // 2. Async callback finalizes payment WHILE outbound requery HTTP call is in flight
      const racing = makeUnknownPayment(baseTimeoutAt, {
        paymentId: '00000000-0000-4000-8000-000000000602',
        paymentReference: 'PAY-RACE-1',
      });
      paymentStore.set(racing.paymentId, racing);

      requerySpy.mockImplementationOnce(async () => {
        // Simulate async callback finalizing the payment to Completed before Phase 3 lock
        paymentStore.set(racing.paymentId, {
          ...racing,
          status: 'Completed',
          nextRetryAt: null,
          version: 2,
        });
        return {
          status: BILLER_RESULT_STATUS.Confirmed,
          paymentReference: racing.paymentReference,
          billerTransactionId: 'TXN-RACE',
          amount: '350.00',
          currency: 'EGP',
          confirmedAt: new Date(),
        };
      });

      const raceOutcome = await command.execute(racing.paymentId);
      expect(raceOutcome).toEqual({
        status: 'SkippedNotUnknown',
        paymentId: racing.paymentId,
        paymentReference: racing.paymentReference,
        paymentStatus: 'Completed',
      });
      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
      expect(saveAttemptSpy).not.toHaveBeenCalled();
    });

    it('sweeps due Unknown payments in runScheduledSweep while isolating per-payment failures', async () => {
      const p1 = makeUnknownPayment(baseTimeoutAt, {
        paymentId: '00000000-0000-4000-8000-000000000701',
        paymentReference: 'PAY-SWEEP-1',
      });
      const p2 = makeUnknownPayment(baseTimeoutAt, {
        paymentId: '00000000-0000-4000-8000-000000000702',
        paymentReference: 'PAY-SWEEP-2',
      });
      paymentStore.set(p1.paymentId, p1);
      paymentStore.set(p2.paymentId, p2);

      // p1 throws an unexpected error resolving adapter; p2 still succeeds!
      resolveAdapterSpy
        .mockRejectedValueOnce(new Error('Transient adapter error'))
        .mockResolvedValueOnce({
          billerId: '00000000-0000-4000-8000-000000000099',
          adapterType: 'REST_JSON',
          inquire: vi.fn(),
          pay: vi.fn(),
          requery: vi.fn().mockResolvedValue({
            status: BILLER_RESULT_STATUS.Confirmed,
            paymentReference: 'PAY-SWEEP-2',
            billerTransactionId: 'TXN-SWEEP-2',
            amount: '350.00',
            currency: 'EGP',
            confirmedAt: new Date(),
          }),
        } satisfies IBillerAdapter);

      const results = await command.runScheduledSweep();
      expect(findDueRetriesSpy).toHaveBeenCalledTimes(1);
      expect(resolveAdapterSpy).toHaveBeenCalledWith(
        '00000000-0000-4000-8000-000000000099',
        undefined,
        { allowInactive: true },
      );
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        status: 'Confirmed',
        paymentReference: 'PAY-SWEEP-2',
      });
    });

    it('guards against overlapping runScheduledSweep ticks, concurrent per-payment execution (AlreadyInFlight), and stale retry-slot advancement', async () => {
      // 1. Overlapping execute() on the same paymentId returns AlreadyInFlight without a second adapter call
      const pOverlap = makeUnknownPayment(baseTimeoutAt, {
        paymentId: '00000000-0000-4000-8000-000000000801',
        paymentReference: 'PAY-OVERLAP-1',
      });
      paymentStore.set(pOverlap.paymentId, pOverlap);

      let releaseRequery!: (val: BillerRequeryResult) => void;
      let notifyRequeryStarted!: () => void;
      const requeryStarted = new Promise<void>((resolve) => {
        notifyRequeryStarted = resolve;
      });
      requerySpy.mockImplementationOnce(
        () =>
          new Promise<BillerRequeryResult>((resolve) => {
            releaseRequery = resolve;
            notifyRequeryStarted();
          }),
      );

      const firstPromise = command.execute(pOverlap.paymentId);
      await requeryStarted;
      const secondOutcome = await command.execute(pOverlap.paymentId);
      expect(secondOutcome).toEqual({
        status: 'AlreadyInFlight',
        paymentId: pOverlap.paymentId,
      });

      releaseRequery({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: pOverlap.paymentReference,
        billerTransactionId: 'TXN-OVERLAP-1',
        amount: '350.00',
        currency: 'EGP',
        confirmedAt: new Date(),
      });
      const firstOutcome = await firstPromise;
      expect(firstOutcome.status).toBe('Confirmed');
      expect(requerySpy).toHaveBeenCalledTimes(1);

      // 2. Overlapping runScheduledSweep skips while first sweep is running
      const pSweepHold = makeUnknownPayment(baseTimeoutAt, {
        paymentId: '00000000-0000-4000-8000-000000000802',
        paymentReference: 'PAY-SWEEP-HOLD',
      });
      paymentStore.set(pSweepHold.paymentId, pSweepHold);
      let releaseSweepRequery!: (val: BillerRequeryResult) => void;
      let notifySweepStarted!: () => void;
      const sweepStarted = new Promise<void>((resolve) => {
        notifySweepStarted = resolve;
      });
      requerySpy.mockImplementationOnce(
        () =>
          new Promise<BillerRequeryResult>((resolve) => {
            releaseSweepRequery = resolve;
            notifySweepStarted();
          }),
      );

      const sweep1Promise = command.runScheduledSweep();
      await sweepStarted;
      const sweep2Results = await command.runScheduledSweep();
      expect(sweep2Results).toEqual([]);

      releaseSweepRequery({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: pSweepHold.paymentReference,
        billerTransactionId: 'TXN-SWEEP-HOLD',
        amount: '350.00',
        currency: 'EGP',
        confirmedAt: new Date(),
      });
      const sweep1Results = await sweep1Promise;
      expect(sweep1Results).toHaveLength(1);

      // 3. Stale inconclusive worker detects retryCount already advanced under lock and does not double-consume slot
      const pSlotRace = makeUnknownPayment(baseTimeoutAt, {
        paymentId: '00000000-0000-4000-8000-000000000803',
        paymentReference: 'PAY-SLOT-RACE',
        retryCount: 0,
      });
      paymentStore.set(pSlotRace.paymentId, pSlotRace);
      saveAttemptSpy.mockClear();

      requerySpy.mockImplementationOnce(async () => {
        // Another worker advanced retryCount from 0 -> 1 and nextRetryAt -> T + 5m while HTTP requery was in flight
        paymentStore.set(pSlotRace.paymentId, {
          ...pSlotRace,
          retryCount: 1,
          nextRetryAt: new Date(baseTimeoutAt.getTime() + 5 * MINUTE_MS),
          version: 2,
        });
        return {
          status: BILLER_RESULT_STATUS.Accepted,
          paymentReference: pSlotRace.paymentReference,
          billerTransactionId: null,
          amount: '350.00',
          currency: 'EGP',
          acceptedAt: new Date(),
        };
      });

      const slotRaceOutcome = await command.execute(pSlotRace.paymentId);
      expect(slotRaceOutcome).toEqual({
        status: 'NotDueYet',
        paymentId: pSlotRace.paymentId,
        paymentReference: pSlotRace.paymentReference,
        paymentStatus: 'Unknown',
        nextRetryAt: new Date(baseTimeoutAt.getTime() + 5 * MINUTE_MS),
      });
      expect(paymentStore.get(pSlotRace.paymentId)?.retryCount).toBe(1);
      expect(saveAttemptSpy).not.toHaveBeenCalled();
    });
  });

  describe('Module export via BillerIntegrationModule', () => {
    it('exports RequeryPaymentCommand from BillerIntegrationModule via NestJS DI', async () => {
      const mockDb = {} as unknown as DrizzleDb;

      const moduleRef = await Test.createTestingModule({
        imports: [BillerIntegrationModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return mockDb;
          }
          return undefined;
        })
        .compile();

      const exportedCommand = moduleRef.get(RequeryPaymentCommand);
      const scheduleConfig = moduleRef.get(REQUERY_SCHEDULE_CONFIG);
      const requeryClock = moduleRef.get(REQUERY_CLOCK);

      expect(exportedCommand).toBeInstanceOf(RequeryPaymentCommand);
      expect(scheduleConfig.intervalsMinutes).toEqual([1, 5, 15]);
      expect(typeof requeryClock).toBe('function');

      await moduleRef.close();
    });
  });
});
