import { AuthenticationModule } from '@nestjs/authentication';
import {
  StandardSchemaValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { vi } from 'vitest';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  NewPaymentAttempt,
  Payment,
  PaymentAttempt,
} from '../../../database/schema/index.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_SERVICE,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import type {
  IAppendOnlyAuditService,
  ImmutableAuditLog,
} from '../../audit/interfaces/audit-service.interface.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { PaymentAttemptRepository } from '../../payment-processing/repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import { TopUpNetAdapter } from '../adapters/topupnet/topupnet.adapter.js';
import {
  DEFAULT_TOPUPNET_CONFIG,
  TOPUPNET_CONFIG,
} from '../adapters/topupnet/topupnet.config.js';
import { computeTopUpNetCallbackSignature } from '../adapters/topupnet/topupnet.hmac.js';
import { BillerIntegrationModule } from '../biller-integration.module.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../errors/biller-error.types.js';
import {
  PAYMENT_FINALIZATION_PORT,
  type FinalizeConfirmedPaymentInput,
  type FinalizeFailedPaymentInput,
  type IPaymentFinalizationPort,
} from '../interfaces/payment-finalization.port.js';
import { BillerAdapterRepository } from '../repositories/biller-adapter.repository.js';

const WEBHOOK_SECRET = 'topupnet-callback-e2e-hmac-secret-2026';

function makePayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: '00000000-0000-4000-8000-000000000101',
    idempotencyKey: 'idem-topup-1',
    paymentReference: 'PAY-20261217-0001',
    customerId: '00000000-0000-4000-8000-000000000010',
    agentId: null,
    serviceId: '00000000-0000-4000-8000-000000000020',
    customerIdentifier: '+201001234567',
    billAmount: '75.00',
    serviceFee: '2.50',
    totalAmount: '77.50',
    agentCommission: '0.00',
    status: 'SentToBiller',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 1,
    createdAt: new Date('2026-12-17T10:00:00.000Z'),
    updatedAt: new Date('2026-12-17T10:00:00.000Z'),
    ...overrides,
  };
}

describe('BillerCallbacksController (POST /callbacks/topupnet — FR-14)', () => {
  let app: INestApplication;
  let paymentStore: Map<string, Payment>;
  let attemptStore: Map<string, PaymentAttempt[]>;

  let findByReferenceSpy: ReturnType<typeof vi.fn>;
  let findForUpdateSpy: ReturnType<typeof vi.fn>;
  let saveAttemptSpy: ReturnType<typeof vi.fn>;
  let findAttemptsByPaymentIdSpy: ReturnType<typeof vi.fn>;
  let finalizeConfirmedSpy: ReturnType<
    typeof vi.fn<IPaymentFinalizationPort['finalizeConfirmedPayment']>
  >;
  let finalizeFailedSpy: ReturnType<
    typeof vi.fn<IPaymentFinalizationPort['finalizeFailedPayment']>
  >;
  let auditLogActionSpy: ReturnType<
    typeof vi.fn<IAppendOnlyAuditService['logAction']>
  >;

  let finalizationDelayMs: number;

  function seedPayment(payment: Payment): void {
    paymentStore.set(payment.paymentReference.toLowerCase(), { ...payment });
  }

  function signBody(payload: unknown, secret = WEBHOOK_SECRET): {
    raw: string;
    signature: string;
  } {
    const raw = JSON.stringify(payload);
    return {
      raw,
      signature: computeTopUpNetCallbackSignature(raw, secret, {
        prefixed: true,
      }),
    };
  }

  beforeEach(async () => {
    paymentStore = new Map();
    attemptStore = new Map();
    finalizationDelayMs = 0;

    const mockTx = {} as unknown as DrizzleTx;
    const mockDb = {
      transaction: vi.fn(
        async <T>(cb: (tx: DrizzleTx) => Promise<T>): Promise<T> => cb(mockTx),
      ),
    } as unknown as DrizzleDb;

    findByReferenceSpy = vi.fn(async (paymentReference: string) => {
      const found = paymentStore.get(paymentReference.trim().toLowerCase());
      return found ? { ...found } : null;
    });

    findForUpdateSpy = vi.fn(async (paymentId: string) => {
      for (const payment of paymentStore.values()) {
        if (payment.paymentId === paymentId) {
          return { ...payment };
        }
      }
      return null;
    });

    findAttemptsByPaymentIdSpy = vi.fn(async (paymentId: string) => [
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
        attemptedAt: attempt.attemptedAt ?? new Date(),
      };
      attemptStore.set(attempt.paymentId, [...existing, saved]);
      return saved;
    });

    finalizeConfirmedSpy = vi.fn<
      IPaymentFinalizationPort['finalizeConfirmedPayment']
    >(async (input: FinalizeConfirmedPaymentInput) => {
      if (finalizationDelayMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, finalizationDelayMs),
        );
      }
      const key = input.paymentReference.toLowerCase();
      const current = paymentStore.get(key);
      if (current) {
        paymentStore.set(key, {
          ...current,
          status: 'Completed',
          nextRetryAt: null,
          version: current.version + 1,
        });
      }
      return { paymentStatus: 'Completed' as const };
    });

    finalizeFailedSpy = vi.fn<
      IPaymentFinalizationPort['finalizeFailedPayment']
    >(async (input: FinalizeFailedPaymentInput) => {
      if (finalizationDelayMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, finalizationDelayMs),
        );
      }
      const key = input.paymentReference.toLowerCase();
      const current = paymentStore.get(key);
      if (current) {
        paymentStore.set(key, {
          ...current,
          status: 'Failed',
          failureReason: input.customerSafeReason,
          nextRetryAt: null,
          version: current.version + 1,
        });
      }
      return { paymentStatus: 'Failed' as const };
    });

    auditLogActionSpy = vi.fn<IAppendOnlyAuditService['logAction']>(
      async () => ({}) as ImmutableAuditLog,
    );

    const moduleRef = await Test.createTestingModule({
      imports: [
        AuthenticationModule.forRoot({
          accessToken: {
            key: 'test-jwt-secret-at-least-32-characters-long',
            issuer: 'paylink-api',
            audience: 'paylink-http-client',
            ttl: '15m',
          },
          refreshToken: false,
        }),
        BillerIntegrationModule,
      ],
    })
      .useMocker((token) => {
        if (token === getDrizzleToken()) {
          return mockDb;
        }
        return undefined;
      })
      .overrideProvider(TOPUPNET_CONFIG)
      .useValue({
        ...DEFAULT_TOPUPNET_CONFIG,
        callbackWebhookSecret: WEBHOOK_SECRET,
      })
      .overrideProvider(BillerAdapterRepository)
      .useValue({
        findByBillerId: vi.fn(async (billerId: string) =>
          billerId === '00000000-0000-4000-8000-000000000999'
            ? {
                adapterId: '00000000-0000-4000-8000-000000000998',
                billerId,
                adapterType: 'REST_JSON',
                endpointUrl: 'http://electroco.local/v2',
                isActive: true,
                updatedAt: new Date(),
              }
            : null,
        ),
        findByBillerIdWithCode: vi.fn(async (billerId: string) =>
          billerId === '00000000-0000-4000-8000-000000000999'
            ? {
                adapterId: '00000000-0000-4000-8000-000000000998',
                billerId,
                adapterType: 'REST_JSON',
                endpointUrl: 'http://electroco.local/v2',
                isActive: true,
                updatedAt: new Date(),
                billerCode: 'ElectroCo',
                billerName: 'ElectroCo',
                billerIsActive: true,
              }
            : {
                adapterId: '00000000-0000-4000-8000-000000000901',
                billerId: '00000000-0000-4000-8000-000000000902',
                adapterType: 'ASYNC_REST',
                endpointUrl: 'http://topupnet.local/api',
                isActive: true,
                updatedAt: new Date(),
                billerCode: 'TopUpNet',
                billerName: 'TopUpNet',
                billerIsActive: true,
              },
        ),
        findByBillerCode: vi.fn().mockResolvedValue({
          adapterId: '00000000-0000-4000-8000-000000000901',
          billerId: '00000000-0000-4000-8000-000000000902',
          adapterType: 'ASYNC_REST',
          endpointUrl: 'http://topupnet.local/api',
          isActive: true,
          updatedAt: new Date(),
          billerCode: 'TopUpNet',
          billerName: 'TopUpNet',
          billerIsActive: true,
        }),
      })
      .overrideProvider(BillerServiceRepository)
      .useValue({
        findById: vi.fn(async (serviceId: string) => ({
          serviceId,
          billerId:
            serviceId === '00000000-0000-4000-8000-000000000999'
              ? '00000000-0000-4000-8000-000000000999'
              : '00000000-0000-4000-8000-000000000902',
          serviceName: 'Mock Service',
          requiredFieldsSchema: {},
          isActive: true,
        })),
      })
      .overrideProvider(PaymentRepository)
      .useValue({
        findByReference: findByReferenceSpy,
        findForUpdate: findForUpdateSpy,
      })
      .overrideProvider(PaymentAttemptRepository)
      .useValue({
        findByPaymentId: findAttemptsByPaymentIdSpy,
        save: saveAttemptSpy,
      })
      .overrideProvider(AUDIT_SERVICE)
      .useValue({
        logAction: auditLogActionSpy,
      } satisfies IAppendOnlyAuditService)
      .overrideProvider(PAYMENT_FINALIZATION_PORT)
      .useValue({
        finalizeConfirmedPayment: finalizeConfirmedSpy,
        finalizeFailedPayment: finalizeFailedSpy,
      } satisfies IPaymentFinalizationPort)
      .compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (app) {
      await app.close();
    }
  });

  describe('Valid success & failed callbacks', () => {
    it('processes a valid HMAC-authenticated "success" callback on SentToBiller, logs AsyncCallback PaymentAttempt, and forwards to PaymentsService', async () => {
      const verifySpy = vi.spyOn(
        TopUpNetAdapter.prototype,
        'verifyCallbackSignature',
      );
      seedPayment(makePayment({ status: 'SentToBiller' }));

      const payload = {
        paymentReference: 'PAY-20261217-0001',
        result: 'success',
        billerTransactionId: 'TUN-TXN-777',
      };
      const { raw, signature } = signBody(payload);

      const res = await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(200);

      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(res.body).toEqual({
        status: 'Processed',
        paymentReference: 'PAY-20261217-0001',
        paymentStatus: 'Completed',
        outcome: 'Confirmed',
        attemptNumber: 1,
        billerTransactionId: 'TUN-TXN-777',
      });

      expect(saveAttemptSpy).toHaveBeenCalledTimes(1);
      const savedAttempt = saveAttemptSpy.mock.calls[0]![0] as NewPaymentAttempt;
      expect(savedAttempt.paymentId).toBe(
        '00000000-0000-4000-8000-000000000101',
      );
      expect(savedAttempt.attemptNumber).toBe(1);
      expect(savedAttempt.requestPayloadHash).toMatch(
        /^AsyncCallback:[0-9a-f]{64}$/,
      );
      expect(savedAttempt.outcome).toBe('Confirmed');
      expect(savedAttempt.billerTransactionId).toBe('TUN-TXN-777');
      expect(savedAttempt.errorCode).toBeNull();

      expect(finalizeConfirmedSpy).toHaveBeenCalledTimes(1);
      expect(finalizeConfirmedSpy.mock.calls[0]![0]).toMatchObject({
        paymentReference: 'PAY-20261217-0001',
        billerTransactionId: 'TUN-TXN-777',
        exchangeType: 'AsyncCallback',
      });
      expect(finalizeFailedSpy).not.toHaveBeenCalled();
    });

    it('processes a valid "success" callback on an Unknown payment and transitions it to Completed', async () => {
      seedPayment(
        makePayment({
          paymentReference: 'PAY-UNKNOWN-01',
          status: 'Unknown',
        }),
      );

      const payload = {
        paymentReference: 'PAY-UNKNOWN-01',
        result: 'success',
        billerTransactionId: 'TUN-TXN-UNK-1',
      };
      const { raw, signature } = signBody(payload);

      const res = await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(200);

      expect(res.body).toMatchObject({
        status: 'Processed',
        paymentReference: 'PAY-UNKNOWN-01',
        paymentStatus: 'Completed',
        outcome: 'Confirmed',
      });
      expect(finalizeConfirmedSpy).toHaveBeenCalledTimes(1);
    });

    it('processes a valid "failed" callback, maps proprietary errorCode to customer-safe reason while preserving rawBillerErrorCode, and forwards failure to PaymentsService', async () => {
      seedPayment(
        makePayment({
          paymentReference: 'PAY-FAIL-01',
          status: 'SentToBiller',
        }),
      );

      const payload = {
        paymentReference: 'PAY-FAIL-01',
        result: 'failed',
        billerTransactionId: 'TUN-TXN-FAIL-9',
        errorCode: 'TUN_LINE_SUSPENDED',
      };
      const { raw, signature } = signBody(payload);

      const res = await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(200);

      expect(res.body).toEqual({
        status: 'Processed',
        paymentReference: 'PAY-FAIL-01',
        paymentStatus: 'Failed',
        outcome: 'Refused',
        attemptNumber: 1,
        billerTransactionId: 'TUN-TXN-FAIL-9',
      });

      expect(saveAttemptSpy).toHaveBeenCalledTimes(1);
      const savedAttempt = saveAttemptSpy.mock.calls[0]![0] as NewPaymentAttempt;
      expect(savedAttempt.outcome).toBe('Refused');
      expect(savedAttempt.errorCode).toBe('TUN_LINE_SUSPENDED');
      expect(savedAttempt.requestPayloadHash).toMatch(
        /^AsyncCallback:[0-9a-f]{64}$/,
      );

      expect(finalizeFailedSpy).toHaveBeenCalledTimes(1);
      const failCall = finalizeFailedSpy.mock
        .calls[0]![0] as FinalizeFailedPaymentInput;
      expect(failCall.canonicalErrorCode).toBe(
        CANONICAL_BILLER_ERROR_CODES.ACCOUNT_INACTIVE_OR_SUSPENDED,
      );
      expect(failCall.rawBillerErrorCode).toBe('TUN_LINE_SUSPENDED');
      expect(failCall.customerSafeReason).not.toContain('TUN_LINE_SUSPENDED');
      expect(failCall.exchangeType).toBe('AsyncCallback');
      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
    });
  });

  describe('Hard Case 6: Duplicate, concurrent duplicate, and conflicting callbacks', () => {
    it('handles sequential duplicate callbacks idempotently: returns 200 OK DuplicateIgnored with zero duplicate charges/refunds and logs audit event', async () => {
      seedPayment(makePayment({ status: 'SentToBiller' }));

      const payload = {
        paymentReference: 'PAY-20261217-0001',
        result: 'success',
        billerTransactionId: 'TUN-TXN-DUP-1',
      };
      const { raw, signature } = signBody(payload);

      // First callback -> Processed
      const first = await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(200);
      expect(first.body.status).toBe('Processed');

      // Duplicate callback -> 200 OK DuplicateIgnored
      const second = await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(200);

      expect(second.body).toEqual({
        status: 'DuplicateIgnored',
        paymentReference: 'PAY-20261217-0001',
        paymentStatus: 'Completed',
      });

      expect(finalizeConfirmedSpy).toHaveBeenCalledTimes(1);
      expect(finalizeFailedSpy).not.toHaveBeenCalled();
      expect(saveAttemptSpy).toHaveBeenCalledTimes(1);
      expect(auditLogActionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: '00000000-0000-4000-8000-000000000101',
          reason: expect.stringContaining('DuplicateIgnored'),
        }),
        expect.anything(),
      );
    });

    it('handles duplicate failed callbacks on Failed/Refunded payments as 200 OK DuplicateIgnored without duplicate refunds', async () => {
      seedPayment(
        makePayment({
          paymentReference: 'PAY-REFUNDED-1',
          status: 'Refunded',
        }),
      );

      const payload = {
        paymentReference: 'PAY-REFUNDED-1',
        result: 'failed',
        errorCode: 'TUN_LINE_SUSPENDED',
      };
      const { raw, signature } = signBody(payload);

      const res = await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(200);

      expect(res.body).toEqual({
        status: 'DuplicateIgnored',
        paymentReference: 'PAY-REFUNDED-1',
        paymentStatus: 'Refunded',
      });
      expect(finalizeFailedSpy).not.toHaveBeenCalled();
      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
      expect(saveAttemptSpy).not.toHaveBeenCalled();
    });

    it('serializes concurrent duplicate callbacks safely so PaymentsService is invoked exactly once', async () => {
      finalizationDelayMs = 40;
      seedPayment(makePayment({ status: 'SentToBiller' }));

      const payload = {
        paymentReference: 'PAY-20261217-0001',
        result: 'success',
        billerTransactionId: 'TUN-TXN-CONC-1',
      };
      const { raw, signature } = signBody(payload);

      const [resA, resB] = await Promise.all([
        request(app.getHttpServer())
          .post('/callbacks/topupnet')
          .set('content-type', 'application/json')
          .set('x-topupnet-signature', signature)
          .send(raw),
        request(app.getHttpServer())
          .post('/callbacks/topupnet')
          .set('content-type', 'application/json')
          .set('x-topupnet-signature', signature)
          .send(raw),
      ]);

      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);

      const statuses = [
        String(resA.body.status),
        String(resB.body.status),
      ].sort((a, b) => a.localeCompare(b));
      expect(statuses).toEqual(['DuplicateIgnored', 'Processed']);

      expect(finalizeConfirmedSpy).toHaveBeenCalledTimes(1);
      expect(saveAttemptSpy).toHaveBeenCalledTimes(1);
    });

    it('logs ConflictingIgnored and returns 200 OK without mutating state when an opposite outcome arrives after a terminal state', async () => {
      seedPayment(
        makePayment({
          paymentId: '00000000-0000-4000-8000-000000000201',
          paymentReference: 'PAY-COMPLETED-1',
          status: 'Completed',
        }),
      );
      seedPayment(
        makePayment({
          paymentId: '00000000-0000-4000-8000-000000000202',
          paymentReference: 'PAY-FAILED-1',
          status: 'Failed',
        }),
      );

      // Opposite 1: "failed" arrives after Completed
      const failOnCompleted = signBody({
        paymentReference: 'PAY-COMPLETED-1',
        result: 'failed',
        errorCode: 'TUN_LATE_FAILURE',
      });
      const res1 = await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', failOnCompleted.signature)
        .send(failOnCompleted.raw)
        .expect(200);

      expect(res1.body).toEqual({
        status: 'ConflictingIgnored',
        paymentReference: 'PAY-COMPLETED-1',
        paymentStatus: 'Completed',
      });

      // Opposite 2: "success" arrives after Failed
      const successOnFailed = signBody({
        paymentReference: 'PAY-FAILED-1',
        result: 'success',
        billerTransactionId: 'TUN-LATE-SUCCESS',
      });
      const res2 = await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', successOnFailed.signature)
        .send(successOnFailed.raw)
        .expect(200);

      expect(res2.body).toEqual({
        status: 'ConflictingIgnored',
        paymentReference: 'PAY-FAILED-1',
        paymentStatus: 'Failed',
      });

      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
      expect(finalizeFailedSpy).not.toHaveBeenCalled();
      expect(saveAttemptSpy).not.toHaveBeenCalled();
      expect(auditLogActionSpy).toHaveBeenCalledTimes(2);
      expect(auditLogActionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: '00000000-0000-4000-8000-000000000201',
          reason: expect.stringContaining('ConflictingIgnored'),
        }),
        expect.anything(),
      );
    });
  });

  describe('Security & validation error responses (401, 400, 404)', () => {
    it('rejects missing or invalid HMAC signatures immediately with 401 Unauthorized and logs security event even when payload is malformed', async () => {
      const payload = {
        paymentReference: 'PAY-20261217-0001',
        result: 'success',
      };
      const raw = JSON.stringify(payload);
      const forgedSig = computeTopUpNetCallbackSignature(
        raw,
        'wrong-secret-key',
        { prefixed: true },
      );

      // 1. Missing signature header -> 401
      await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .send(raw)
        .expect(401);

      // 2. Forged signature -> 401
      await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', forgedSig)
        .send(raw)
        .expect(401);

      // 3. Invalid payload + missing HMAC -> MUST still return 401 (HMAC runs before Zod pipe!)
      await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .send(JSON.stringify({ invalidField: true }))
        .expect(401);

      expect(findByReferenceSpy).not.toHaveBeenCalled();
      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
      expect(auditLogActionSpy).toHaveBeenCalledTimes(3);
      expect(auditLogActionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          actionType: AUDIT_ACTION_TYPES.CallbackRejected,
          targetEntity: AUDIT_TARGET_ENTITIES.BillerAdapter,
          targetId: null,
        }),
      );
    });

    it('returns 400 Bad Request on malformed payload with valid HMAC without touching PaymentRepository or mutating state', async () => {
      const badPayload = {
        paymentReference: 'PAY-20261217-0001',
        result: 'pending', // invalid enum value
      };
      const { raw, signature } = signBody(badPayload);

      await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(400);

      expect(findByReferenceSpy).not.toHaveBeenCalled();
      expect(saveAttemptSpy).not.toHaveBeenCalled();
      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
      expect(finalizeFailedSpy).not.toHaveBeenCalled();
    });

    it('returns 404 Not Found when paymentReference does not exist in PaymentRepository', async () => {
      const payload = {
        paymentReference: 'PAY-DOES-NOT-EXIST',
        result: 'success',
        billerTransactionId: 'TUN-TXN-404',
      };
      const { raw, signature } = signBody(payload);

      await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(404);

      expect(findByReferenceSpy).toHaveBeenCalledWith(
        'PAY-DOES-NOT-EXIST',
        expect.anything(),
      );
      expect(saveAttemptSpy).not.toHaveBeenCalled();
      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
    });

    it('rejects cross-biller spoofing with 403 Forbidden and CallbackBillerMismatch audit when payment belongs to ElectroCo', async () => {
      seedPayment(
        makePayment({
          paymentId: '00000000-0000-4000-8000-000000000990',
          paymentReference: 'PAY-ELECTRO-SPOOF-1',
          serviceId: '00000000-0000-4000-8000-000000000999',
          status: 'SentToBiller',
        }),
      );

      const { raw, signature } = signBody({
        paymentReference: 'PAY-ELECTRO-SPOOF-1',
        result: 'success',
        billerTransactionId: 'SPOOF-TXN-1',
      });

      await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(403);

      expect(finalizeConfirmedSpy).not.toHaveBeenCalled();
      expect(saveAttemptSpy).not.toHaveBeenCalled();
      expect(auditLogActionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          actionType: 'CallbackBillerMismatch',
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: '00000000-0000-4000-8000-000000000990',
        }),
        expect.anything(),
      );
    });

    it('returns DuplicateIgnored without saving a spurious PaymentAttempt when finalizeConfirmedPayment reports alreadyFinalized', async () => {
      seedPayment(makePayment({ status: 'SentToBiller' }));
      finalizeConfirmedSpy.mockResolvedValueOnce({
        paymentStatus: 'Completed',
        alreadyFinalized: true,
      });

      const { raw, signature } = signBody({
        paymentReference: 'PAY-20261217-0001',
        result: 'success',
        billerTransactionId: 'TUN-TXN-ALREADY',
      });

      const res = await request(app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('content-type', 'application/json')
        .set('x-topupnet-signature', signature)
        .send(raw)
        .expect(200);

      expect(res.body).toEqual({
        status: 'DuplicateIgnored',
        paymentReference: 'PAY-20261217-0001',
        paymentStatus: 'Completed',
      });
      expect(saveAttemptSpy).not.toHaveBeenCalled();
    });
  });
});
