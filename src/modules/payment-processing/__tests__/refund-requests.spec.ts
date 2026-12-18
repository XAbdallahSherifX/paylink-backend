import {
  AUTHENTICATION_MODULE_OPTIONS,
  JwtSigner,
  type AuthenticationModuleOptions,
} from '@nestjs/authentication';
import {
  StandardSchemaValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { AppModule } from '../../../app.module.js';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';
import { Role } from '../../../common/enums/role.enum.js';
import {
  addMoney,
  isPositiveMoney,
  subtractMoney,
  toMoney,
} from '../../../common/utils/money.util.js';
import type { DrizzleTx } from '../../../database/db.types.js';
import type {
  NewRefundRequest,
  Payment,
  PaymentStatus,
  RefundRequest,
  RefundRequestStatus,
  User,
  Wallet,
} from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { PaymentRepository } from '../repositories/payment.repository.js';
import { RefundRequestRepository } from '../repositories/refund-request.repository.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';

const PAYMENT_ID = '00000000-0000-4000-8000-000000009301';
const MISSING_PAYMENT_ID = '00000000-0000-4000-8000-000000009399';
const REFUND_REQUEST_ID = '00000000-0000-4000-8000-000000007301';
const MISSING_REFUND_REQUEST_ID = '00000000-0000-4000-8000-000000007399';
const OWNER_CUSTOMER_ID = '00000000-0000-4000-8000-000000003301';
const OTHER_CUSTOMER_ID = '00000000-0000-4000-8000-000000003302';
const AGENT_ID = '00000000-0000-4000-8000-000000003303';
const SUPPORT_ID = '00000000-0000-4000-8000-000000003304';
const ADMIN_ID = '00000000-0000-4000-8000-000000003305';
const CUSTOMER_WALLET_ID = '00000000-0000-4000-8000-000000004301';
const AGENT_WALLET_ID = '00000000-0000-4000-8000-000000004302';
const SERVICE_ID = '00000000-0000-4000-8000-000000002301';
const BASE_TIME = new Date('2026-04-15T14:00:00.000Z');

function createCompletedPayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: PAYMENT_ID,
    idempotencyKey: 'idem-fr27-001',
    paymentReference: 'PAY-20260415-0101',
    customerId: OWNER_CUSTOMER_ID,
    agentId: null,
    serviceId: SERVICE_ID,
    customerIdentifier: 'MTR-1001',
    billAmount: '350.25',
    serviceFee: '2.50',
    totalAmount: '352.75',
    agentCommission: '0.00',
    status: 'Completed',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 3,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

function createRefundRequest(
  overrides: Partial<RefundRequest> = {},
): RefundRequest {
  return {
    refundRequestId: REFUND_REQUEST_ID,
    paymentId: PAYMENT_ID,
    requestedByUserId: OWNER_CUSTOMER_ID,
    reviewedBySupportId: null,
    reason: 'Duplicate bill charge confirmed by biller',
    status: 'Pending',
    createdAt: BASE_TIME,
    resolvedAt: null,
    ...overrides,
  };
}

describe('FR-27 Post-Completion Refund Requests & Support Review', () => {
  let app: INestApplication;
  let stateMachine: PaymentStateMachine;
  let ownerCustomerToken: string;
  let otherCustomerToken: string;
  let agentToken: string;
  let supportToken: string;
  let adminToken: string;

  const paymentsStore = new Map<string, Payment>();
  const refundRequestsStore = new Map<string, RefundRequest>();
  const walletsById = new Map<string, Wallet>();
  const testUsers = new Map<string, User>();

  function makeActiveUser(userId: string, role: Role): User {
    return {
      userId,
      fullName: `${role} User`,
      phoneNumber: '+201000000001',
      email: `${role.toLowerCase()}@paylink.eg`,
      passwordHash: 'hashed',
      role,
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    };
  }

  let txCounter = 0;
  let failOnCommitTxNumber: number | null = null;
  let holdLockDelayMs = 0;
  let timeline: string[] = [];
  let completedEvents: PaymentCompletedEvent[] = [];
  let failedEvents: PaymentFailedEvent[] = [];

  // Genuine per-payment row lock simulating PostgreSQL SELECT ... FOR UPDATE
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

    const releases = txLockReleases.get(txNum) ?? [];
    releases.push(() => {
      release();
      if (rowLockTails.get(paymentId) === nextTail) {
        rowLockTails.delete(paymentId);
      }
    });
    txLockReleases.set(txNum, releases);
  }

  function releaseTxLocks(txNum: number): void {
    const releases = txLockReleases.get(txNum);
    if (!releases) return;
    txLockReleases.delete(txNum);
    for (const release of releases) {
      release();
    }
  }

  const mockDrizzle = {
    transaction: vi.fn(async <T>(work: (tx: DrizzleTx) => Promise<T>) => {
      txCounter += 1;
      const currentTxNumber = txCounter;
      const fakeTx = { __txNumber: currentTxNumber } as unknown as DrizzleTx;

      const paymentsSnapshot = new Map(
        [...paymentsStore.entries()].map(([k, v]) => [k, { ...v }]),
      );
      const requestsSnapshot = new Map(
        [...refundRequestsStore.entries()].map(([k, v]) => [k, { ...v }]),
      );
      const walletsSnapshot = new Map(
        [...walletsById.entries()].map(([k, v]) => [k, { ...v }]),
      );

      timeline.push(`tx#${currentTxNumber}:start`);
      try {
        const result = await work(fakeTx);
        if (holdLockDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, holdLockDelayMs));
        }
        if (failOnCommitTxNumber === currentTxNumber) {
          throw new Error(
            `Simulated DB commit failure on tx#${currentTxNumber}`,
          );
        }
        timeline.push(`tx#${currentTxNumber}:commit`);
        return result;
      } catch (error) {
        paymentsStore.clear();
        for (const [k, v] of paymentsSnapshot) paymentsStore.set(k, v);
        refundRequestsStore.clear();
        for (const [k, v] of requestsSnapshot) refundRequestsStore.set(k, v);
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
    findById: vi.fn(async (id: string) => {
      const found = paymentsStore.get(id);
      return found ? { ...found } : null;
    }),
    findForUpdate: vi.fn(async (id: string, tx: DrizzleTx) => {
      const txNum = (tx as unknown as { __txNumber?: number }).__txNumber;
      if (txNum !== undefined) {
        await acquireRowLock(id, txNum);
        timeline.push(`tx#${txNum}:findForUpdate`);
      }
      const found = paymentsStore.get(id);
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
          updatedAt: new Date(),
        };
        paymentsStore.set(paymentId, updated);
        return { ...updated };
      },
    ),
  };

  const refundRequestRepository = {
    findById: vi.fn(async (id: string) => {
      const found = refundRequestsStore.get(id);
      return found ? { ...found } : null;
    }),
    findByPaymentId: vi.fn(async (paymentId: string) => {
      for (const req of refundRequestsStore.values()) {
        if (req.paymentId === paymentId) {
          return { ...req };
        }
      }
      return null;
    }),
    save: vi.fn(async (input: NewRefundRequest): Promise<RefundRequest> => {
      const id = input.refundRequestId ?? randomUUID();
      const existing = refundRequestsStore.get(id);
      const saved: RefundRequest = {
        refundRequestId: id,
        paymentId: input.paymentId,
        requestedByUserId: input.requestedByUserId,
        reviewedBySupportId: input.reviewedBySupportId ?? null,
        reason: input.reason,
        status: input.status ?? 'Pending',
        createdAt: existing?.createdAt ?? input.createdAt ?? new Date(),
        resolvedAt: input.resolvedAt ?? null,
      };
      refundRequestsStore.set(id, saved);
      return { ...saved };
    }),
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

  /**
   * Phase A locked contract for `WalletsService.refundCompletedPayment(...)`
   * (Option A: to be added to `WalletsService` in Phase B).
   */
  const walletsService = {
    refundCompletedPayment: vi.fn(
      async (
        walletId: string,
        totalAmount: string,
        _feeAmount: string,
        agentCommission: string,
        _triggerId: string,
        tx: DrizzleTx,
      ) => {
        const txNum = (tx as unknown as { __txNumber?: number }).__txNumber;
        timeline.push(`tx#${txNum ?? 'ext'}:wallet:refundCompletedPayment`);
        const wallet = walletsById.get(walletId)!;
        let nextAvailable = addMoney(wallet.availableBalance, totalAmount);
        if (isPositiveMoney(agentCommission)) {
          nextAvailable = subtractMoney(nextAvailable, agentCommission);
        }
        walletsById.set(walletId, {
          ...wallet,
          availableBalance: toMoney(nextAvailable),
        });
        return {};
      },
    ),
    releaseHold: vi.fn(),
    finalizeCharge: vi.fn(),
    creditCommission: vi.fn(),
  };

  const auditService = {
    logAction: vi.fn(async (_input: unknown, tx?: DrizzleTx) => {
      const txNum = (tx as unknown as { __txNumber?: number } | undefined)
        ?.__txNumber;
      timeline.push(`tx#${txNum ?? 'none'}:audit:logAction`);
      return {};
    }),
  };

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  function resetState(): void {
    paymentsStore.clear();
    refundRequestsStore.clear();
    walletsById.clear();
    rowLockTails.clear();
    txLockReleases.clear();
    txCounter = 0;
    failOnCommitTxNumber = null;
    holdLockDelayMs = 0;
    timeline = [];
    completedEvents = [];
    failedEvents = [];

    paymentsStore.set(PAYMENT_ID, createCompletedPayment());
    walletsById.set(CUSTOMER_WALLET_ID, {
      walletId: CUSTOMER_WALLET_ID,
      userId: OWNER_CUSTOMER_ID,
      currency: 'EGP',
      availableBalance: '147.25',
      heldBalance: '0.00',
      updatedAt: BASE_TIME,
    });
    walletsById.set(AGENT_WALLET_ID, {
      walletId: AGENT_WALLET_ID,
      userId: AGENT_ID,
      currency: 'EGP',
      availableBalance: '798.50',
      heldBalance: '0.00',
      updatedAt: BASE_TIME,
    });

    mockDrizzle.transaction.mockClear();
    paymentRepository.findById.mockClear();
    paymentRepository.findForUpdate.mockClear();
    paymentRepository.updateWithVersion.mockClear();
    refundRequestRepository.findById.mockClear();
    refundRequestRepository.findByPaymentId.mockClear();
    refundRequestRepository.save.mockClear();
    walletRepository.findByUserId.mockClear();
    walletsService.refundCompletedPayment.mockClear();
    walletsService.releaseHold.mockClear();
    auditService.logAction.mockClear();
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getDrizzleToken())
      .useValue(mockDrizzle)
      .overrideProvider(PaymentRepository)
      .useValue(paymentRepository)
      .overrideProvider(RefundRequestRepository)
      .useValue(refundRequestRepository)
      .overrideProvider(WalletRepository)
      .useValue(walletRepository)
      .overrideProvider(UserRepository)
      .useValue({
        findById: vi.fn(async (id: string) => testUsers.get(id) ?? null),
      })
      .overrideProvider(WalletsService)
      .useValue(walletsService)
      .overrideProvider(AuditService)
      .useValue(auditService)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

    stateMachine = moduleRef.get(PaymentStateMachine);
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

    const accessToken = moduleRef.get<AuthenticationModuleOptions>(
      AUTHENTICATION_MODULE_OPTIONS,
    ).accessToken!;
    const sign = (sub: string, role: Role) => {
      testUsers.set(sub, makeActiveUser(sub, role));
      return new JwtSigner({
        key: accessToken.key,
        issuer: accessToken.issuer,
        audience: accessToken.audience,
        ttl: '15m',
      }).sign({ sub, role });
    };

    ownerCustomerToken = sign(OWNER_CUSTOMER_ID, Role.Customer);
    otherCustomerToken = sign(OTHER_CUSTOMER_ID, Role.Customer);
    agentToken = sign(AGENT_ID, Role.Agent);
    supportToken = sign(SUPPORT_ID, Role.Support);
    adminToken = sign(ADMIN_ID, Role.Admin);
  });

  beforeEach(() => {
    resetState();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  describe('1. POST /payments/:id/refund-requests (Customer submission)', () => {
    it('creates a Pending RefundRequest (201 Created) for the owning Customer on a Completed payment without mutating balances', async () => {
      const res = await request(app.getHttpServer())
        .post(`/payments/${PAYMENT_ID}/refund-requests`)
        .set(bearer(ownerCustomerToken))
        .send({ reason: '  Biller confirmed duplicate meter charge  ' })
        .expect(201);

      expect(res.body).toMatchObject({
        paymentId: PAYMENT_ID,
        requestedByUserId: OWNER_CUSTOMER_ID,
        reviewedBySupportId: null,
        reason: 'Biller confirmed duplicate meter charge',
        status: 'Pending',
        resolvedAt: null,
      });
      expect(typeof res.body.refundRequestId).toBe('string');
      expect(typeof res.body.createdAt).toBe('string');

      expect(refundRequestRepository.save).toHaveBeenCalledTimes(1);
      expect(paymentsStore.get(PAYMENT_ID)!.status).toBe('Completed');
      expect(walletsById.get(CUSTOMER_WALLET_ID)!.availableBalance).toBe(
        '147.25',
      );
      expect(walletsService.refundCompletedPayment).not.toHaveBeenCalled();
    });

    it('enforces authentication (401) and Customer/Agent RBAC (403 for Support, Admin, and non-owning Agent on Customer payment)', async () => {
      const http = app.getHttpServer();

      await request(http)
        .post(`/payments/${PAYMENT_ID}/refund-requests`)
        .send({ reason: 'Refund please' })
        .expect(401);

      for (const token of [agentToken, supportToken, adminToken]) {
        await request(http)
          .post(`/payments/${PAYMENT_ID}/refund-requests`)
          .set(bearer(token))
          .send({ reason: 'Refund please' })
          .expect(403);
      }

      expect(refundRequestRepository.save).not.toHaveBeenCalled();
    });

    it('allows owning Agent to submit a Pending refund request (201) for an Agent-funded Completed payment, while blocking other Agents', async () => {
      paymentsStore.set(
        PAYMENT_ID,
        createCompletedPayment({
          customerId: AGENT_ID,
          agentId: AGENT_ID,
          billAmount: '200.00',
          serviceFee: '2.50',
          totalAmount: '202.50',
          agentCommission: '1.00',
        }),
      );

      const res = await request(app.getHttpServer())
        .post(`/payments/${PAYMENT_ID}/refund-requests`)
        .set(bearer(agentToken))
        .send({ reason: 'Walk-in customer duplicate electricity payment' })
        .expect(201);

      expect(res.body).toMatchObject({
        paymentId: PAYMENT_ID,
        requestedByUserId: AGENT_ID,
        reviewedBySupportId: null,
        status: 'Pending',
      });
      expect(walletsService.refundCompletedPayment).not.toHaveBeenCalled();

      paymentsStore.set(
        PAYMENT_ID,
        createCompletedPayment({
          customerId: '00000000-0000-4000-8000-000000003399',
          agentId: '00000000-0000-4000-8000-000000003399',
        }),
      );
      await request(app.getHttpServer())
        .post(`/payments/${PAYMENT_ID}/refund-requests`)
        .set(bearer(agentToken))
        .send({ reason: 'Not my payment' })
        .expect(403);
    });

    it('translates PostgreSQL unique violation (23505) on concurrent refund request creation to 409 Conflict', async () => {
      refundRequestRepository.save.mockRejectedValueOnce(
        Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
          constraint: 'refund_requests_payment_id_unique',
        }),
      );

      await request(app.getHttpServer())
        .post(`/payments/${PAYMENT_ID}/refund-requests`)
        .set(bearer(ownerCustomerToken))
        .send({ reason: 'Concurrent duplicate request' })
        .expect(409);
    });

    it('returns 403 Forbidden when a non-owning Customer submits a refund request', async () => {
      await request(app.getHttpServer())
        .post(`/payments/${PAYMENT_ID}/refund-requests`)
        .set(bearer(otherCustomerToken))
        .send({ reason: 'Trying to refund someone else payment' })
        .expect(403);

      expect(refundRequestRepository.save).not.toHaveBeenCalled();
    });

    it('returns 400 Bad Request on invalid payment UUID or blank/missing reason', async () => {
      const http = app.getHttpServer();

      await request(http)
        .post('/payments/not-a-uuid/refund-requests')
        .set(bearer(ownerCustomerToken))
        .send({ reason: 'Valid reason' })
        .expect(400);

      await request(http)
        .post(`/payments/${PAYMENT_ID}/refund-requests`)
        .set(bearer(ownerCustomerToken))
        .send({ reason: '   ' })
        .expect(400);

      await request(http)
        .post(`/payments/${PAYMENT_ID}/refund-requests`)
        .set(bearer(ownerCustomerToken))
        .send({})
        .expect(400);

      expect(refundRequestRepository.save).not.toHaveBeenCalled();
    });

    it('returns 404 Not Found for a non-existent payment ID', async () => {
      await request(app.getHttpServer())
        .post(`/payments/${MISSING_PAYMENT_ID}/refund-requests`)
        .set(bearer(ownerCustomerToken))
        .send({ reason: 'Missing payment refund' })
        .expect(404);

      expect(paymentRepository.findForUpdate).toHaveBeenCalledWith(
        MISSING_PAYMENT_ID,
        expect.objectContaining({ __txNumber: expect.any(Number) }),
      );
      expect(refundRequestRepository.save).not.toHaveBeenCalled();
    });

    it.each<PaymentStatus>([
      'Initiated',
      'FundsHeld',
      'SentToBiller',
      'Unknown',
      'Failed',
      'Refunded',
      'Rejected',
    ])(
      'returns 409 Conflict when payment is in non-Completed status %s',
      async (status) => {
        paymentsStore.set(PAYMENT_ID, createCompletedPayment({ status }));

        await request(app.getHttpServer())
          .post(`/payments/${PAYMENT_ID}/refund-requests`)
          .set(bearer(ownerCustomerToken))
          .send({ reason: 'Not eligible yet' })
          .expect(409);

        expect(refundRequestRepository.save).not.toHaveBeenCalled();
      },
    );

    it.each<RefundRequestStatus>(['Pending', 'Approved'])(
      'returns 409 Conflict when an existing %s refund request already exists for the payment',
      async (existingStatus) => {
        refundRequestsStore.set(
          REFUND_REQUEST_ID,
          createRefundRequest({ status: existingStatus }),
        );

        await request(app.getHttpServer())
          .post(`/payments/${PAYMENT_ID}/refund-requests`)
          .set(bearer(ownerCustomerToken))
          .send({ reason: 'Duplicate refund submission' })
          .expect(409);

        expect(refundRequestRepository.save).not.toHaveBeenCalled();
      },
    );

    it('allows resubmission (201 Created) when prior refund request was Rejected, reopening existing row to Pending', async () => {
      refundRequestsStore.set(
        REFUND_REQUEST_ID,
        createRefundRequest({
          status: 'Rejected',
          reviewedBySupportId: SUPPORT_ID,
          resolvedAt: BASE_TIME,
        }),
      );

      const res = await request(app.getHttpServer())
        .post(`/payments/${PAYMENT_ID}/refund-requests`)
        .set(bearer(ownerCustomerToken))
        .send({ reason: 'Providing biller confirmation letter now' })
        .expect(201);

      expect(res.body).toMatchObject({
        refundRequestId: REFUND_REQUEST_ID,
        paymentId: PAYMENT_ID,
        status: 'Pending',
        reviewedBySupportId: null,
        resolvedAt: null,
        reason: 'Providing biller confirmation letter now',
      });
    });
  });

  describe('2. PATCH /support/refund-requests/:id (Support review)', () => {
    beforeEach(() => {
      refundRequestsStore.set(REFUND_REQUEST_ID, createRefundRequest());
    });

    it('enforces authentication (401) and Support-only RBAC (403 for Customer, Agent, Admin)', async () => {
      const http = app.getHttpServer();

      await request(http)
        .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
        .send({ decision: 'Approved', reason: 'Verified with biller' })
        .expect(401);

      for (const token of [ownerCustomerToken, agentToken, adminToken]) {
        await request(http)
          .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
          .set(bearer(token))
          .send({ decision: 'Approved', reason: 'Verified with biller' })
          .expect(403);
      }

      expect(paymentsStore.get(PAYMENT_ID)!.status).toBe('Completed');
      expect(walletsService.refundCompletedPayment).not.toHaveBeenCalled();
      expect(auditService.logAction).not.toHaveBeenCalled();
    });

    it('returns 400 Bad Request on blank/missing reason, invalid decision, or invalid UUID', async () => {
      const http = app.getHttpServer();

      await request(http)
        .patch('/support/refund-requests/not-a-uuid')
        .set(bearer(supportToken))
        .send({ decision: 'Approved', reason: 'Valid reason' })
        .expect(400);

      await request(http)
        .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
        .set(bearer(supportToken))
        .send({ decision: 'Approved', reason: '   ' })
        .expect(400);

      await request(http)
        .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
        .set(bearer(supportToken))
        .send({ decision: 'Approved' })
        .expect(400);

      await request(http)
        .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
        .set(bearer(supportToken))
        .send({ decision: 'Pending', reason: 'Invalid decision' })
        .expect(400);

      expect(walletsService.refundCompletedPayment).not.toHaveBeenCalled();
      expect(auditService.logAction).not.toHaveBeenCalled();
    });

    it('returns 404 Not Found when refund request ID does not exist', async () => {
      await request(app.getHttpServer())
        .patch(`/support/refund-requests/${MISSING_REFUND_REQUEST_ID}`)
        .set(bearer(supportToken))
        .send({ decision: 'Approved', reason: 'Verified' })
        .expect(404);

      expect(refundRequestRepository.findById).toHaveBeenCalledWith(
        MISSING_REFUND_REQUEST_ID,
      );
      expect(walletsService.refundCompletedPayment).not.toHaveBeenCalled();
    });

    it.each<RefundRequestStatus>(['Approved', 'Rejected'])(
      'returns 409 Conflict when refund request is already %s without second reversal, audit log, or event',
      async (resolvedStatus) => {
        refundRequestsStore.set(
          REFUND_REQUEST_ID,
          createRefundRequest({
            status: resolvedStatus,
            reviewedBySupportId: SUPPORT_ID,
            resolvedAt: BASE_TIME,
          }),
        );

        await request(app.getHttpServer())
          .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
          .set(bearer(supportToken))
          .send({ decision: 'Approved', reason: 'Duplicate review attempt' })
          .expect(409);

        expect(walletsService.refundCompletedPayment).not.toHaveBeenCalled();
        expect(paymentRepository.updateWithVersion).not.toHaveBeenCalled();
        expect(auditService.logAction).not.toHaveBeenCalled();
        expect(failedEvents).toHaveLength(0);
        expect(completedEvents).toHaveLength(0);
      },
    );

    it('rejects a Pending refund request (200 OK), keeps payment Completed, skips wallet reversal, and logs RefundRejection audit in tx', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
        .set(bearer(supportToken))
        .send({
          decision: 'Rejected',
          reason: 'Biller confirmed electricity meter was credited.',
        })
        .expect(200);

      expect(res.body).toMatchObject({
        refundRequestId: REFUND_REQUEST_ID,
        paymentId: PAYMENT_ID,
        status: 'Rejected',
        reviewedBySupportId: SUPPORT_ID,
        reason: 'Biller confirmed electricity meter was credited.',
      });
      expect(typeof res.body.resolvedAt).toBe('string');

      expect(paymentsStore.get(PAYMENT_ID)!.status).toBe('Completed');
      expect(walletsService.refundCompletedPayment).not.toHaveBeenCalled();
      expect(walletsById.get(CUSTOMER_WALLET_ID)!.availableBalance).toBe(
        '147.25',
      );
      expect(auditService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.Support,
          actorId: SUPPORT_ID,
          actionType: AUDIT_ACTION_TYPES.RefundRejection,
          targetEntity: AUDIT_TARGET_ENTITIES.RefundRequest,
          targetId: REFUND_REQUEST_ID,
          reason: 'Biller confirmed electricity meter was credited.',
        }),
        expect.objectContaining({ __txNumber: 1 }),
      );
      expect(failedEvents).toHaveLength(0);
      expect(completedEvents).toHaveLength(0);
    });

    it('approves Customer refund atomically: locks payment, transitions Completed -> Refunded, reverses wallet + fee, logs RefundApproval in same tx, and emits FAILED strictly after commit', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
        .set(bearer(supportToken))
        .send({
          decision: 'Approved',
          reason: 'Confirmed billing error with ElectroCo support.',
        })
        .expect(200);

      expect(res.body).toMatchObject({
        refundRequestId: REFUND_REQUEST_ID,
        paymentId: PAYMENT_ID,
        status: 'Approved',
        reviewedBySupportId: SUPPORT_ID,
        reason: 'Confirmed billing error with ElectroCo support.',
      });
      expect(typeof res.body.resolvedAt).toBe('string');

      // Ordinary state machine must remain strict (Completed -> Refunded still forbidden outside FR-27)
      expect(stateMachine.canTransition('Completed', 'Refunded')).toBe(false);

      expect(paymentsStore.get(PAYMENT_ID)!.status).toBe('Refunded');
      expect(paymentRepository.findForUpdate).toHaveBeenCalledWith(
        PAYMENT_ID,
        expect.objectContaining({ __txNumber: 1 }),
      );
      expect(walletsService.refundCompletedPayment).toHaveBeenCalledWith(
        CUSTOMER_WALLET_ID,
        '352.75',
        '2.50',
        '0.00',
        PAYMENT_ID,
        expect.objectContaining({ __txNumber: 1 }),
        expect.objectContaining({
          referenceCode: 'PAY-20260415-0101',
          actor: { actorRole: Role.Support, actorId: SUPPORT_ID },
        }),
      );
      expect(walletsById.get(CUSTOMER_WALLET_ID)!.availableBalance).toBe(
        '500.00',
      );

      expect(auditService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.Support,
          actorId: SUPPORT_ID,
          actionType: AUDIT_ACTION_TYPES.RefundApproval,
          targetEntity: AUDIT_TARGET_ENTITIES.RefundRequest,
          targetId: REFUND_REQUEST_ID,
          reason: 'Confirmed billing error with ElectroCo support.',
        }),
        expect.objectContaining({ __txNumber: 1 }),
      );

      expect(failedEvents).toHaveLength(1);
      expect(failedEvents[0]).toMatchObject({
        paymentId: PAYMENT_ID,
        paymentReference: 'PAY-20260415-0101',
        customerId: OWNER_CUSTOMER_ID,
        totalAmount: '352.75',
        failureReason: 'Confirmed billing error with ElectroCo support.',
      });

      const refundIdx = timeline.indexOf('tx#1:wallet:refundCompletedPayment');
      const auditIdx = timeline.indexOf('tx#1:audit:logAction');
      const commitIdx = timeline.indexOf('tx#1:commit');
      const eventIdx = timeline.indexOf(`event:${PAYMENT_EVENTS.FAILED}`);
      expect(refundIdx).toBeGreaterThan(-1);
      expect(auditIdx).toBeGreaterThan(-1);
      expect(commitIdx).toBeGreaterThan(refundIdx);
      expect(commitIdx).toBeGreaterThan(auditIdx);
      expect(eventIdx).toBeGreaterThan(commitIdx);
    });

    it('reverses agent commission (exact 2-decimal precision) on Agent-assisted Completed payment refund approval', async () => {
      paymentsStore.set(
        PAYMENT_ID,
        createCompletedPayment({
          customerId: AGENT_ID,
          agentId: AGENT_ID,
          billAmount: '200.00',
          serviceFee: '2.50',
          totalAmount: '202.50',
          agentCommission: '1.00',
        }),
      );

      await request(app.getHttpServer())
        .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
        .set(bearer(supportToken))
        .send({
          decision: 'Approved',
          reason: 'Agent-assisted payment reversed per dispute #42.',
        })
        .expect(200);

      expect(walletsService.refundCompletedPayment).toHaveBeenCalledWith(
        AGENT_WALLET_ID,
        '202.50',
        '2.50',
        '1.00',
        PAYMENT_ID,
        expect.objectContaining({ __txNumber: 1 }),
        expect.anything(),
      );
      // 798.50 + 202.50 (refund) - 1.00 (commission reversal) = 1000.00
      expect(walletsById.get(AGENT_WALLET_ID)!.availableBalance).toBe(
        '1000.00',
      );
      expect(auditService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          oldValue: expect.objectContaining({
            requesterReason: 'Duplicate bill charge confirmed by biller',
          }),
          newValue: expect.objectContaining({
            supportReviewReason:
              'Agent-assisted payment reversed per dispute #42.',
            reversedAgentCommission: '1.00',
          }),
        }),
        expect.anything(),
      );
      expect(failedEvents[0]?.failureReason).toBe(
        'Support-approved post-completion refund processed to the funding wallet: Agent-assisted payment reversed per dispute #42.',
      );
    });

    it('blocks self-approval even when requester matches reviewer ID', async () => {
      refundRequestsStore.set(
        REFUND_REQUEST_ID,
        createRefundRequest({ requestedByUserId: SUPPORT_ID }),
      );

      await request(app.getHttpServer())
        .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
        .set(bearer(supportToken))
        .send({ decision: 'Approved', reason: 'Self approval attempt' })
        .expect(403);

      expect(walletsService.refundCompletedPayment).not.toHaveBeenCalled();
    });

    it('serializes concurrent double-approval attempts so only one approves and reverses funds while the second gets 409 Conflict', async () => {
      holdLockDelayMs = 25;
      const http = app.getHttpServer();

      const [resA, resB] = await Promise.all([
        request(http)
          .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
          .set(bearer(supportToken))
          .send({ decision: 'Approved', reason: 'Concurrent approval A' }),
        request(http)
          .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
          .set(bearer(supportToken))
          .send({ decision: 'Approved', reason: 'Concurrent approval B' }),
      ]);

      expect([resA.status, resB.status].sort((a, b) => a - b)).toEqual([
        200, 409,
      ]);
      expect(walletsService.refundCompletedPayment).toHaveBeenCalledTimes(1);
      expect(failedEvents).toHaveLength(1);
    });

    it('emits zero PAYMENT_EVENTS when the refund approval transaction rolls back', async () => {
      failOnCommitTxNumber = 1;

      await request(app.getHttpServer())
        .patch(`/support/refund-requests/${REFUND_REQUEST_ID}`)
        .set(bearer(supportToken))
        .send({ decision: 'Approved', reason: 'Should roll back cleanly' })
        .expect(500);

      expect(timeline).toContain('tx#1:rollback');
      expect(paymentsStore.get(PAYMENT_ID)!.status).toBe('Completed');
      expect(refundRequestsStore.get(REFUND_REQUEST_ID)!.status).toBe(
        'Pending',
      );
      expect(failedEvents).toHaveLength(0);
      expect(completedEvents).toHaveLength(0);
    });
  });
});
