import { ConflictException } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import {
  paymentStatusEnum,
  type BillerService,
  type Payment,
  type PaymentAttempt,
  type PaymentStatus,
} from '../../../database/schema/index.js';
import type { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import type { CreatePaymentDto } from '../dto/create-payment.dto.js';
import { IdempotencyConflictException } from '../errors/payment-processing.errors.js';
import { PaymentProcessingModule } from '../payment-processing.module.js';
import type { PaymentAttemptRepository } from '../repositories/payment-attempt.repository.js';
import type { PaymentRepository } from '../repositories/payment.repository.js';
import {
  PAYMENTS_IDEMPOTENCY_UNIQUE_CONSTRAINT,
  PaymentIdempotencyService,
  computePaymentRequestPayloadHash,
  formatPaymentAttemptRequestHash,
  isPaymentIdempotencyUniqueViolation,
} from '../services/payment-idempotency.service.js';

const CUSTOMER_ID = '00000000-0000-4000-8000-000000000101';
const OTHER_CUSTOMER_ID = '00000000-0000-4000-8000-000000000102';
const AGENT_ID = '00000000-0000-4000-8000-000000000103';
const BILLER_ID = '00000000-0000-4000-8000-000000000201';
const OTHER_BILLER_ID = '00000000-0000-4000-8000-000000000202';
const SERVICE_ID = '00000000-0000-4000-8000-000000000301';
const OTHER_SERVICE_ID = '00000000-0000-4000-8000-000000000302';

function makeDto(overrides: Partial<CreatePaymentDto> = {}): CreatePaymentDto {
  return {
    idempotencyKey: 'IDK-0001',
    billerId: BILLER_ID,
    serviceId: SERVICE_ID,
    customerIdentifier: 'MTR-1001',
    billAmount: '350.00',
    ...overrides,
  };
}

function makePayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: '00000000-0000-4000-8000-000000000901',
    idempotencyKey: 'IDK-0001',
    paymentReference: 'PAY-20261218-0001',
    customerId: CUSTOMER_ID,
    agentId: null,
    serviceId: SERVICE_ID,
    customerIdentifier: 'MTR-1001',
    billAmount: '350.00',
    serviceFee: '2.50',
    totalAmount: '352.50',
    agentCommission: '0.00',
    status: 'Completed',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 3,
    createdAt: new Date('2026-12-18T00:00:00.000Z'),
    updatedAt: new Date('2026-12-18T00:00:01.000Z'),
    ...overrides,
  };
}

function makeService(overrides: Partial<BillerService> = {}): BillerService {
  return {
    serviceId: SERVICE_ID,
    billerId: BILLER_ID,
    serviceName: 'Electricity bills',
    requiredFieldsSchema: { meterNumber: 'string' },
    isActive: true,
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<PaymentAttempt> = {}): PaymentAttempt {
  return {
    attemptId: '00000000-0000-4000-8000-000000000951',
    paymentId: '00000000-0000-4000-8000-000000000901',
    attemptNumber: 1,
    requestPayloadHash: formatPaymentAttemptRequestHash(
      computePaymentRequestPayloadHash(CUSTOMER_ID, makeDto()),
    ),
    billerTransactionId: 'ELC-TXN-1',
    outcome: 'Confirmed',
    errorCode: null,
    attemptedAt: new Date('2026-12-18T00:00:01.000Z'),
    ...overrides,
  };
}

describe('PaymentIdempotencyService (FR-10, Hard Case 1)', () => {
  const mockTx = { __tx: true } as unknown as DrizzleTx;

  let paymentRepository: {
    findByIdempotencyKey: ReturnType<typeof vi.fn>;
  };
  let paymentAttemptRepository: {
    findByPaymentId: ReturnType<typeof vi.fn>;
  };
  let billerServiceRepository: {
    findById: ReturnType<typeof vi.fn>;
  };
  let service: PaymentIdempotencyService;

  beforeEach(() => {
    paymentRepository = {
      findByIdempotencyKey: vi.fn().mockResolvedValue(null),
    };
    paymentAttemptRepository = {
      findByPaymentId: vi.fn().mockResolvedValue([]),
    };
    billerServiceRepository = {
      findById: vi.fn().mockResolvedValue(makeService()),
    };

    service = new PaymentIdempotencyService(
      paymentRepository as unknown as PaymentRepository,
      paymentAttemptRepository as unknown as PaymentAttemptRepository,
      billerServiceRepository as unknown as BillerServiceRepository,
    );
  });

  describe('computePaymentRequestPayloadHash', () => {
    it('is deterministic across key order, whitespace, billAmount precision forms, and omitted vs undefined mobile', () => {
      const hashA = computePaymentRequestPayloadHash(CUSTOMER_ID, {
        idempotencyKey: 'IDK-1',
        billerId: BILLER_ID,
        serviceId: SERVICE_ID,
        customerIdentifier: 'MTR-1001',
        billAmount: '350.00',
      });
      const hashB = computePaymentRequestPayloadHash(`  ${CUSTOMER_ID}  `, {
        billAmount: '350',
        customerIdentifier: '  MTR-1001  ',
        serviceId: ` ${SERVICE_ID} `,
        billerId: ` ${BILLER_ID} `,
        idempotencyKey: 'IDK-DIFFERENT-KEY-NOT-IN-PAYLOAD-HASH',
        customerMobileNumber: undefined,
      });
      const hashC = computePaymentRequestPayloadHash(CUSTOMER_ID, {
        idempotencyKey: 'IDK-1',
        billerId: BILLER_ID,
        serviceId: SERVICE_ID,
        customerIdentifier: 'MTR-1001',
        billAmount: '350.0',
      });

      expect(hashA).toMatch(/^[0-9a-f]{64}$/);
      expect(hashA).toBe(hashB);
      expect(hashA).toBe(hashC);
    });

    it('produces distinct hashes when any payment payload field or initiator changes', () => {
      const base = computePaymentRequestPayloadHash(CUSTOMER_ID, makeDto());

      expect(
        computePaymentRequestPayloadHash(OTHER_CUSTOMER_ID, makeDto()),
      ).not.toBe(base);
      expect(
        computePaymentRequestPayloadHash(
          CUSTOMER_ID,
          makeDto({ billerId: OTHER_BILLER_ID }),
        ),
      ).not.toBe(base);
      expect(
        computePaymentRequestPayloadHash(
          CUSTOMER_ID,
          makeDto({ serviceId: OTHER_SERVICE_ID }),
        ),
      ).not.toBe(base);
      expect(
        computePaymentRequestPayloadHash(
          CUSTOMER_ID,
          makeDto({ customerIdentifier: 'MTR-1002' }),
        ),
      ).not.toBe(base);
      expect(
        computePaymentRequestPayloadHash(
          CUSTOMER_ID,
          makeDto({ billAmount: '350.01' }),
        ),
      ).not.toBe(base);
      expect(
        computePaymentRequestPayloadHash(
          CUSTOMER_ID,
          makeDto({ customerMobileNumber: '+201001234567' }),
        ),
      ).not.toBe(base);
    });
  });

  describe('checkIdempotency', () => {
    it('returns isDuplicate=false with requestPayloadHash when no payment exists for the key', async () => {
      const dto = makeDto({ idempotencyKey: '  IDK-NEW-01  ' });

      const resolution = await service.checkIdempotency(
        CUSTOMER_ID,
        dto,
        mockTx,
      );

      expect(resolution.isDuplicate).toBe(false);
      expect(resolution.requestPayloadHash).toBe(
        computePaymentRequestPayloadHash(CUSTOMER_ID, dto),
      );
      expect(paymentRepository.findByIdempotencyKey).toHaveBeenCalledWith(
        'IDK-NEW-01',
        mockTx,
      );
      expect(billerServiceRepository.findById).not.toHaveBeenCalled();
      expect(paymentAttemptRepository.findByPaymentId).not.toHaveBeenCalled();
    });

    it.each(paymentStatusEnum.enumValues)(
      'replays original payment result without side effects when key matches in status %s',
      async (status: PaymentStatus) => {
        const failureReason =
          status === 'Rejected' || status === 'Failed' || status === 'Refunded'
            ? 'Insufficient wallet balance'
            : null;
        const existing = makePayment({ status, failureReason });
        paymentRepository.findByIdempotencyKey.mockResolvedValue(existing);

        const resolution = await service.checkIdempotency(
          CUSTOMER_ID,
          makeDto({ billAmount: '350' }),
          mockTx,
        );

        expect(resolution.isDuplicate).toBe(true);
        if (resolution.isDuplicate) {
          expect(resolution.payment).toBe(existing);
          expect(resolution.result).toEqual({
            paymentId: existing.paymentId,
            paymentReference: 'PAY-20261218-0001',
            idempotencyKey: 'IDK-0001',
            customerId: CUSTOMER_ID,
            agentId: null,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
            billAmount: '350.00',
            serviceFee: '2.50',
            agentCommission: '0.00',
            totalAmount: '352.50',
            status,
            failureReason,
            createdAt: '2026-12-18T00:00:00.000Z',
            updatedAt: '2026-12-18T00:00:01.000Z',
          });
        }
      },
    );

    it('replays Agent-initiated payments keyed by agentId and preserves exact agentCommission', async () => {
      const agentDto = makeDto({
        customerMobileNumber: '+201001234567',
      });
      const existingAgentPayment = makePayment({
        customerId: AGENT_ID,
        agentId: AGENT_ID,
        agentCommission: '1.00',
      });
      paymentRepository.findByIdempotencyKey.mockResolvedValue(
        existingAgentPayment,
      );
      paymentAttemptRepository.findByPaymentId.mockResolvedValue([
        makeAttempt({
          requestPayloadHash: formatPaymentAttemptRequestHash(
            computePaymentRequestPayloadHash(AGENT_ID, agentDto),
          ),
        }),
        makeAttempt({
          attemptNumber: 2,
          requestPayloadHash: `AsyncCallback:${'a'.repeat(64)}`,
        }),
      ]);

      const resolution = await service.checkIdempotency(
        AGENT_ID,
        agentDto,
        mockTx,
      );

      expect(resolution.isDuplicate).toBe(true);
      if (resolution.isDuplicate) {
        expect(resolution.result.agentId).toBe(AGENT_ID);
        expect(resolution.result.agentCommission).toBe('1.00');
      }
    });

    it.each([
      { label: 'different billAmount', override: { billAmount: '500.00' } },
      { label: 'different billerId', override: { billerId: OTHER_BILLER_ID } },
      {
        label: 'different serviceId',
        override: { serviceId: OTHER_SERVICE_ID },
      },
      {
        label: 'different customerIdentifier',
        override: { customerIdentifier: 'MTR-9999' },
      },
    ])(
      'rejects with 409 IdempotencyConflictException on payload mismatch ($label)',
      async ({ override }) => {
        paymentRepository.findByIdempotencyKey.mockResolvedValue(makePayment());

        let caught: unknown;
        try {
          await service.checkIdempotency(
            CUSTOMER_ID,
            makeDto(override),
            mockTx,
          );
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(IdempotencyConflictException);
        expect(caught).toBeInstanceOf(ConflictException);
        expect((caught as IdempotencyConflictException).getStatus()).toBe(409);
        expect((caught as IdempotencyConflictException).code).toBe(
          'IDEMPOTENCY_CONFLICT',
        );
      },
    );

    it('rejects with 409 when customerMobileNumber differs from recorded PaymentAttempt request hash', async () => {
      const originalDto = makeDto({ customerMobileNumber: '+201001234567' });
      const conflictingDto = makeDto({ customerMobileNumber: '+201112345678' });
      paymentRepository.findByIdempotencyKey.mockResolvedValue(
        makePayment({ customerId: AGENT_ID, agentId: AGENT_ID }),
      );
      paymentAttemptRepository.findByPaymentId.mockResolvedValue([
        makeAttempt({
          requestPayloadHash: formatPaymentAttemptRequestHash(
            computePaymentRequestPayloadHash(AGENT_ID, originalDto),
          ),
        }),
      ]);

      await expect(
        service.checkIdempotency(AGENT_ID, conflictingDto, mockTx),
      ).rejects.toBeInstanceOf(IdempotencyConflictException);
    });

    it('rejects cross-account idempotency key collision with 409 without leaking other account payment details', async () => {
      const otherUsersPayment = makePayment({
        customerId: OTHER_CUSTOMER_ID,
        paymentReference: 'PAY-SECRET-OTHER-USER',
      });
      paymentRepository.findByIdempotencyKey.mockResolvedValue(
        otherUsersPayment,
      );

      let caught: unknown;
      try {
        await service.checkIdempotency(CUSTOMER_ID, makeDto(), mockTx);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(IdempotencyConflictException);
      const err = caught as IdempotencyConflictException;
      expect(err.getStatus()).toBe(409);
      expect(err.message).not.toContain('PAY-SECRET-OTHER-USER');
      expect(err.message).not.toContain(OTHER_CUSTOMER_ID);
    });
  });

  describe('concurrent insert race recovery (PostgreSQL 23505)', () => {
    it('detects direct and nested Drizzle PostgreSQL 23505 unique violations on idempotency_key', () => {
      expect(
        isPaymentIdempotencyUniqueViolation({
          code: '23505',
          constraint: PAYMENTS_IDEMPOTENCY_UNIQUE_CONSTRAINT,
        }),
      ).toBe(true);

      expect(
        isPaymentIdempotencyUniqueViolation(
          new Error('Failed query', {
            cause: {
              code: '23505',
              constraint: PAYMENTS_IDEMPOTENCY_UNIQUE_CONSTRAINT,
            },
          }),
        ),
      ).toBe(true);

      expect(
        isPaymentIdempotencyUniqueViolation({
          code: '23505',
          constraint: 'payments_payment_reference_unique',
        }),
      ).toBe(false);

      expect(
        isPaymentIdempotencyUniqueViolation(new Error('connection reset')),
      ).toBe(false);
    });

    it('re-fetches and replays the winning payment on concurrent identical 23505 insert race', async () => {
      const winningPayment = makePayment({ status: 'FundsHeld' });
      paymentRepository.findByIdempotencyKey.mockResolvedValue(winningPayment);

      const pgRaceError = new Error('insert failed', {
        cause: {
          code: '23505',
          constraint: PAYMENTS_IDEMPOTENCY_UNIQUE_CONSTRAINT,
        },
      });

      const resolved = await service.resolveConcurrentInsertConflict(
        CUSTOMER_ID,
        makeDto(),
        pgRaceError,
      );

      expect(resolved.isDuplicate).toBe(true);
      expect(resolved.result.paymentReference).toBe('PAY-20261218-0001');
      expect(resolved.result.status).toBe('FundsHeld');
    });

    it('throws 409 Conflict when concurrent 23505 race winner has a different payload', async () => {
      const winningPayment = makePayment({ billAmount: '500.00' });
      paymentRepository.findByIdempotencyKey.mockResolvedValue(winningPayment);

      const pgRaceError = {
        code: '23505',
        constraint: PAYMENTS_IDEMPOTENCY_UNIQUE_CONSTRAINT,
      };

      await expect(
        service.resolveConcurrentInsertConflict(
          CUSTOMER_ID,
          makeDto({ billAmount: '350.00' }),
          pgRaceError,
        ),
      ).rejects.toBeInstanceOf(IdempotencyConflictException);
    });

    it('rethrows unrelated database errors untouched', async () => {
      const unrelatedError = new Error('deadlock detected');

      await expect(
        service.resolveConcurrentInsertConflict(
          CUSTOMER_ID,
          makeDto(),
          unrelatedError,
        ),
      ).rejects.toBe(unrelatedError);
      expect(paymentRepository.findByIdempotencyKey).not.toHaveBeenCalled();
    });
  });

  describe('NestJS module registration', () => {
    it('exports PaymentIdempotencyService from PaymentProcessingModule', async () => {
      const mockDb = {} as unknown as DrizzleDb;

      const moduleRef = await Test.createTestingModule({
        imports: [PaymentProcessingModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return mockDb;
          }
          return undefined;
        })
        .compile();

      expect(moduleRef.get(PaymentIdempotencyService)).toBeInstanceOf(
        PaymentIdempotencyService,
      );
    });
  });
});
