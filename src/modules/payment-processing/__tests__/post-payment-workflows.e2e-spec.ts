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
  afterEach,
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
  RECONCILIATION_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
  type ReconciliationPaymentConfirmedEvent,
  type ReconciliationPaymentMissingEvent,
} from '../../../common/constants/events.js';
import { Role } from '../../../common/enums/role.enum.js';
import {
  addMoney,
  isPositiveMoney,
  subtractMoney,
  toMoney,
} from '../../../common/utils/money.util.js';
import type { DrizzleTx } from '../../../database/db.types.js';
import {
  notifications as notificationsTable,
  type AuditLog,
  type LedgerEntry,
  type NewRefundRequest,
  type Notification,
  type Payment,
  type PaymentAttempt,
  type RefundRequest,
  type User,
  type Wallet,
} from '../../../database/schema/index.js';
import { LedgerEntryRepository } from '../../accounts-wallet/repositories/ledger-entry.repository.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_REDACTED_PLACEHOLDER,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { AuditLogRepository } from '../../audit/repositories/audit-log.repository.js';
import {
  BillerRepository,
  type BillerWithServices,
} from '../../biller-catalog/repositories/biller.repository.js';
import { PaymentAttemptRepository } from '../repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../repositories/payment.repository.js';
import { RefundRequestRepository } from '../repositories/refund-request.repository.js';
import { PaymentsService } from '../services/payments.service.js';

interface OutcomeHandlersContract {
  handleCallback(
    paymentId: string,
    outcome: 'Confirmed' | 'Failed' | 'success' | 'failed',
    metadata?: {
      readonly billerTransactionId?: string | null;
      readonly failureReason?: string | null;
      readonly rawBillerErrorCode?: string | null;
      readonly occurredAt?: Date;
    },
  ): Promise<{ readonly payment: Payment; readonly applied: boolean }>;
  handleFailedOutcome(
    paymentId: string,
    reason: string,
    tx?: DrizzleTx,
  ): Promise<{ readonly payment: Payment; readonly applied: boolean }>;
}

const ELECTROCO_BILLER_ID = '00000000-0000-4000-8000-000000001501';
const ELECTROCO_SERVICE_ID = '00000000-0000-4000-8000-000000002501';
const AQUACO_BILLER_ID = '00000000-0000-4000-8000-000000001502';
const AQUACO_SERVICE_ID = '00000000-0000-4000-8000-000000002502';
const TOPUPNET_BILLER_ID = '00000000-0000-4000-8000-000000001503';
const TOPUPNET_SERVICE_ID = '00000000-0000-4000-8000-000000002503';

const CUSTOMER_ID = '00000000-0000-4000-8000-000000003501';
const OTHER_CUSTOMER_ID = '00000000-0000-4000-8000-000000003502';
const AGENT_ID = '00000000-0000-4000-8000-000000003503';
const SUPPORT_ID = '00000000-0000-4000-8000-000000003504';
const ADMIN_ID = '00000000-0000-4000-8000-000000003505';

const CUSTOMER_WALLET_ID = '00000000-0000-4000-8000-000000004501';
const AGENT_WALLET_ID = '00000000-0000-4000-8000-000000004502';

const BASE_TIME = new Date('2026-11-23T12:00:00.000Z');
const SERVICE_TO_BILLER_NAME = new Map<string, string>([
  [ELECTROCO_SERVICE_ID, 'ElectroCo'],
  [AQUACO_SERVICE_ID, 'AquaCo'],
  [TOPUPNET_SERVICE_ID, 'TopUpNet'],
]);

function createActiveBillers(): BillerWithServices[] {
  return [
    {
      billerId: ELECTROCO_BILLER_ID,
      name: 'ElectroCo',
      category: 'Electricity',
      isActive: true,
      createdAt: BASE_TIME,
      services: [
        {
          serviceId: ELECTROCO_SERVICE_ID,
          billerId: ELECTROCO_BILLER_ID,
          serviceName: 'Electricity Bills',
          requiredFieldsSchema: { meterNumber: 'string' },
          isActive: true,
        },
      ],
    },
    {
      billerId: AQUACO_BILLER_ID,
      name: 'AquaCo',
      category: 'Water',
      isActive: true,
      createdAt: BASE_TIME,
      services: [
        {
          serviceId: AQUACO_SERVICE_ID,
          billerId: AQUACO_BILLER_ID,
          serviceName: 'Water Bills',
          requiredFieldsSchema: { accountNumber: 'string' },
          isActive: true,
        },
      ],
    },
    {
      billerId: TOPUPNET_BILLER_ID,
      name: 'TopUpNet',
      category: 'Mobile',
      isActive: true,
      createdAt: BASE_TIME,
      services: [
        {
          serviceId: TOPUPNET_SERVICE_ID,
          billerId: TOPUPNET_BILLER_ID,
          serviceName: 'Mobile Top-Up',
          requiredFieldsSchema: { msisdn: 'string' },
          isActive: true,
        },
      ],
    },
  ];
}

function makePayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: randomUUID(),
    idempotencyKey: `idem-${randomUUID()}`,
    paymentReference: 'PAY-20261123-0001',
    customerId: CUSTOMER_ID,
    agentId: null,
    serviceId: ELECTROCO_SERVICE_ID,
    customerIdentifier: 'MTR-1001',
    billAmount: '350.00',
    serviceFee: '2.50',
    totalAmount: '352.50',
    agentCommission: '0.00',
    status: 'SentToBiller',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 2,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

describe('Post-Payment Workflows — Cross-Cutting E2E Regression Suite (Hard Case 6, FR-20, FR-26, FR-27, FR-28)', () => {
  let app: INestApplication;
  let eventEmitter: EventEmitter2;
  let outcomeHandlers: OutcomeHandlersContract;
  let signToken: (sub: string, role: Role) => string;

  let customerToken: string;
  let otherCustomerToken: string;
  let agentToken: string;
  let supportToken: string;
  let adminToken: string;

  const paymentsStore = new Map<string, Payment>();
  const attemptsStore = new Map<string, PaymentAttempt[]>();
  const refundRequestsStore = new Map<string, RefundRequest>();
  const walletsById = new Map<string, Wallet>();
  const ledgerEntriesStore = new Map<string, LedgerEntry[]>();
  const auditLogsStore = new Map<string, AuditLog[]>();
  const testUsers = new Map<string, User>();
  let notificationsStore: Notification[] = [];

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
      createdAt: BASE_TIME,
    };
  }
  let activeBillers: BillerWithServices[] = [];

  let txCounter = 0;
  let holdLockDelayMs = 0;
  let timeline: string[] = [];
  let completedEvents: PaymentCompletedEvent[] = [];
  let failedEvents: PaymentFailedEvent[] = [];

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
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => {
        if (table === notificationsTable) {
          return {
            where: vi.fn(() => ({
              orderBy: vi.fn(async () => [...notificationsStore]),
            })),
          };
        }
        return {
          innerJoin: vi.fn(() => ({
            innerJoin: vi.fn(() => ({
              where: vi.fn(async () =>
                [...paymentsStore.values()].map((p) => ({
                  billerName:
                    SERVICE_TO_BILLER_NAME.get(p.serviceId) ?? 'UnknownBiller',
                  status: p.status,
                  billAmount: p.billAmount,
                  serviceFee: p.serviceFee,
                  agentCommission: p.agentCommission,
                })),
              ),
            })),
          })),
        };
      }),
    })),
  };

  const paymentRepository = {
    findById: vi.fn(async (id: string) => {
      const found = paymentsStore.get(id);
      return found ? { ...found } : null;
    }),
    findByReference: vi.fn(async (ref: string) => {
      const normalized = ref.trim().toLowerCase();
      for (const payment of paymentsStore.values()) {
        if (payment.paymentReference.toLowerCase() === normalized) {
          return { ...payment };
        }
      }
      return null;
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
          updatedAt: new Date(BASE_TIME.getTime() + 60_000),
        };
        paymentsStore.set(paymentId, updated);
        return { ...updated };
      },
    ),
  };

  const paymentAttemptRepository = {
    findByPaymentId: vi.fn(async (paymentId: string) =>
      (attemptsStore.get(paymentId) ?? []).map((a) => ({ ...a })),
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

  const ledgerEntryRepository = {
    findByWalletAndTrigger: vi.fn(
      async (_walletId: string, triggerId: string) =>
        (ledgerEntriesStore.get(triggerId) ?? []).map((e) => ({ ...e })),
    ),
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
  };

  const billerRepository = {
    findActiveWithServices: vi.fn(async () => activeBillers),
  };

  const auditLogRepository = {
    findByTarget: vi.fn(async (_targetEntity: string, targetId: string) =>
      (auditLogsStore.get(targetId) ?? []).map((a) => ({ ...a })),
    ),
    append: vi.fn(),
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
    attemptsStore.clear();
    refundRequestsStore.clear();
    walletsById.clear();
    ledgerEntriesStore.clear();
    auditLogsStore.clear();
    notificationsStore = [];
    activeBillers = createActiveBillers();
    rowLockTails.clear();
    txLockReleases.clear();
    txCounter = 0;
    holdLockDelayMs = 0;
    timeline = [];
    completedEvents = [];
    failedEvents = [];

    walletsById.set(CUSTOMER_WALLET_ID, {
      walletId: CUSTOMER_WALLET_ID,
      userId: CUSTOMER_ID,
      currency: 'EGP',
      availableBalance: '1000.00',
      heldBalance: '500.00',
      updatedAt: BASE_TIME,
    });
    walletsById.set(AGENT_WALLET_ID, {
      walletId: AGENT_WALLET_ID,
      userId: AGENT_ID,
      currency: 'EGP',
      availableBalance: '1000.00',
      heldBalance: '500.00',
      updatedAt: BASE_TIME,
    });

    vi.clearAllMocks();
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getDrizzleToken())
      .useValue(mockDrizzle)
      .overrideProvider(PaymentRepository)
      .useValue(paymentRepository)
      .overrideProvider(PaymentAttemptRepository)
      .useValue(paymentAttemptRepository)
      .overrideProvider(RefundRequestRepository)
      .useValue(refundRequestRepository)
      .overrideProvider(WalletRepository)
      .useValue(walletRepository)
      .overrideProvider(UserRepository)
      .useValue({
        findById: vi.fn(async (id: string) => testUsers.get(id) ?? null),
      })
      .overrideProvider(LedgerEntryRepository)
      .useValue(ledgerEntryRepository)
      .overrideProvider(WalletsService)
      .useValue(walletsService)
      .overrideProvider(BillerRepository)
      .useValue(billerRepository)
      .overrideProvider(AuditLogRepository)
      .useValue(auditLogRepository)
      .overrideProvider(AuditService)
      .useValue(auditService)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

    eventEmitter = moduleRef.get(EventEmitter2);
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

    outcomeHandlers = moduleRef.get(
      PaymentsService,
    ) as unknown as OutcomeHandlersContract;

    const accessToken = moduleRef.get<AuthenticationModuleOptions>(
      AUTHENTICATION_MODULE_OPTIONS,
    ).accessToken!;
    signToken = (sub: string, role: Role) => {
      testUsers.set(sub, makeActiveUser(sub, role));
      return new JwtSigner({
        key: accessToken.key,
        issuer: accessToken.issuer,
        audience: accessToken.audience,
        ttl: '15m',
      }).sign({ sub, role });
    };
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BASE_TIME);
    customerToken = signToken(CUSTOMER_ID, Role.Customer);
    otherCustomerToken = signToken(OTHER_CUSTOMER_ID, Role.Customer);
    agentToken = signToken(AGENT_ID, Role.Agent);
    supportToken = signToken(SUPPORT_ID, Role.Support);
    adminToken = signToken(ADMIN_ID, Role.Admin);
    resetState();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('Hard Case 6: serializes concurrent duplicate and conflicting outcomes via findForUpdate with single settlement and single post-commit event', async () => {
    holdLockDelayMs = 20;
    const payment = makePayment({
      paymentReference: 'PAY-20261123-0601',
      status: 'SentToBiller',
      billAmount: '150.00',
      serviceFee: '2.50',
      totalAmount: '152.50',
    });
    paymentsStore.set(payment.paymentId, payment);

    const [first, second, third] = await Promise.all([
      outcomeHandlers.handleCallback(payment.paymentId, 'Confirmed', {
        billerTransactionId: 'TUN-HC6-1',
        occurredAt: BASE_TIME,
      }),
      outcomeHandlers.handleCallback(payment.paymentId, 'Confirmed', {
        billerTransactionId: 'TUN-HC6-2',
        occurredAt: BASE_TIME,
      }),
      outcomeHandlers.handleCallback(payment.paymentId, 'Failed', {
        failureReason: 'Conflicting late refusal',
        occurredAt: BASE_TIME,
      }),
    ]);

    const appliedCount = [first, second, third].filter((r) => r.applied).length;
    expect(appliedCount).toBe(1);
    expect(paymentsStore.get(payment.paymentId)!.status).toBe('Completed');
    expect(walletsService.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(walletsService.releaseHold).not.toHaveBeenCalled();
    expect(walletsById.get(CUSTOMER_WALLET_ID)!.heldBalance).toBe('347.50');
    expect(completedEvents).toHaveLength(1);
    expect(failedEvents).toHaveLength(0);
  });

  it('FR-26 + FR-20 + FR-28 cross-cutting: reconciles Unknown payments (Confirmed & Missing) and reflects results in Support lookup and Admin daily totals', async () => {
    const agentUnknown = makePayment({
      paymentReference: 'PAY-20261123-0701',
      customerId: AGENT_ID,
      agentId: AGENT_ID,
      serviceId: AQUACO_SERVICE_ID,
      billAmount: '200.00',
      serviceFee: '2.50',
      totalAmount: '202.50',
      agentCommission: '1.00',
      status: 'Unknown',
    });
    const customerUnknown = makePayment({
      paymentReference: 'PAY-20261123-0702',
      customerId: CUSTOMER_ID,
      agentId: null,
      serviceId: TOPUPNET_SERVICE_ID,
      billAmount: '100.00',
      serviceFee: '1.50',
      totalAmount: '101.50',
      agentCommission: '0.00',
      status: 'Unknown',
    });
    paymentsStore.set(agentUnknown.paymentId, agentUnknown);
    paymentsStore.set(customerUnknown.paymentId, customerUnknown);

    attemptsStore.set(agentUnknown.paymentId, [
      {
        attemptId: randomUUID(),
        paymentId: agentUnknown.paymentId,
        attemptNumber: 0,
        requestPayloadHash: `PaymentRequest:${'a'.repeat(64)}`,
        billerTransactionId: null,
        outcome: 'Timeout',
        errorCode: 'ETIMEDOUT',
        attemptedAt: BASE_TIME,
      },
    ]);
    auditLogsStore.set(agentUnknown.paymentId, [
      {
        auditId: randomUUID(),
        actorRole: AUDIT_ACTOR_ROLES.System,
        actorId: null,
        actionType: 'PaymentTimeoutUnknown',
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: agentUnknown.paymentId,
        oldValue: { status: 'SentToBiller' },
        newValue: {
          status: 'Unknown',
          apiKey: 'secret-aquaco-key-should-redact',
        },
        reason: 'Biller timed out',
        createdAt: BASE_TIME,
      },
    ]);
    notificationsStore = [
      {
        notificationId: randomUUID(),
        paymentId: agentUnknown.paymentId,
        paymentReference: agentUnknown.paymentReference,
        userId: AGENT_ID,
        outcome: 'Completed',
        channel: 'Push',
        recipientAddress: 'agent-device-1',
        messageBody: 'Payment confirmed via reconciliation.',
        status: 'Delivered',
        retryCount: 0,
        lastError: null,
        nextRetryAt: null,
        deliveredAt: BASE_TIME,
        createdAt: BASE_TIME,
      },
    ];

    // 1. Emit FR-26 reconciliation events
    await eventEmitter.emitAsync(RECONCILIATION_EVENTS.PAYMENT_CONFIRMED, {
      fileId: randomUUID(),
      paymentId: agentUnknown.paymentId,
      paymentReference: agentUnknown.paymentReference,
      billerReference: 'AQC-SETTLE-701',
      billerAmount: '200.00',
    } satisfies ReconciliationPaymentConfirmedEvent);

    await eventEmitter.emitAsync(RECONCILIATION_EVENTS.PAYMENT_MISSING, {
      fileId: randomUUID(),
      paymentId: customerUnknown.paymentId,
      paymentReference: customerUnknown.paymentReference,
    } satisfies ReconciliationPaymentMissingEvent);

    expect(paymentsStore.get(agentUnknown.paymentId)!.status).toBe('Completed');
    expect(paymentsStore.get(customerUnknown.paymentId)!.status).toBe(
      'Refunded',
    );
    expect(walletsService.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(walletsService.creditCommission).toHaveBeenCalledTimes(1);
    expect(walletsService.releaseHold).toHaveBeenCalledTimes(1);
    expect(completedEvents).toHaveLength(1);
    expect(failedEvents).toHaveLength(1);

    // 2. Inspect reconciled payment via Support lookup (FR-20)
    const http = app.getHttpServer();
    const lookupRes = await request(http)
      .get('/support/payments/%20pay-20261123-0701%20')
      .set(bearer(supportToken))
      .expect(200);

    expect(lookupRes.body.payment.status).toBe('Completed');
    expect(lookupRes.body.billerAttempts[0].errorCode).toBe('ETIMEDOUT');
    expect(JSON.stringify(lookupRes.body)).not.toContain(
      'secret-aquaco-key-should-redact',
    );
    expect(lookupRes.body.stateTimeline[0].newValue.apiKey).toBe(
      AUDIT_REDACTED_PLACEHOLDER,
    );
    expect(auditService.logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actorRole: AUDIT_ACTOR_ROLES.Support,
        actorId: SUPPORT_ID,
        actionType: AUDIT_ACTION_TYPES.SupportLookup,
        targetId: agentUnknown.paymentId,
      }),
    );

    // Verify Support RBAC & validation on FR-20
    for (const token of [customerToken, agentToken, adminToken]) {
      await request(http)
        .get('/support/payments/PAY-20261123-0701')
        .set(bearer(token))
        .expect(403);
    }
    await request(http)
      .get('/support/payments/INVALID-REF')
      .set(bearer(supportToken))
      .expect(400);
    await request(http)
      .get('/support/payments/PAY-20261123-9999')
      .set(bearer(supportToken))
      .expect(404);

    // 3. Query Admin daily totals (FR-28) — reflects reconciled Completed + Refunded
    const reportRes = await request(http)
      .get('/admin/reports/daily-totals?date=2026-11-23')
      .set(bearer(adminToken))
      .expect(200);

    expect(reportRes.body).toEqual({
      date: '2026-11-23',
      timezone: 'Africa/Cairo',
      completedCount: 1,
      totalBillVolume: '200.00',
      grossFeesEarned: '2.50',
      agentCommissionsPaid: '1.00',
      failuresByBiller: {
        ElectroCo: 0,
        AquaCo: 0,
        TopUpNet: 1,
      },
    });
  });

  it('FR-27 full lifecycle: Customer submit, non-owner 403, duplicate 409, Support reject + resubmit, concurrent double-approval 409 + post-commit event', async () => {
    holdLockDelayMs = 20;
    const completed = makePayment({
      paymentReference: 'PAY-20261123-0801',
      customerId: CUSTOMER_ID,
      agentId: null,
      billAmount: '350.00',
      serviceFee: '2.50',
      totalAmount: '352.50',
      agentCommission: '0.00',
      status: 'Completed',
    });
    paymentsStore.set(completed.paymentId, completed);
    const http = app.getHttpServer();

    // Non-owner blocked with 403
    await request(http)
      .post(`/payments/${completed.paymentId}/refund-requests`)
      .set(bearer(otherCustomerToken))
      .send({ reason: 'Unauthorized attempt' })
      .expect(403);

    // Owning Customer creates Pending refund request
    const createRes = await request(http)
      .post(`/payments/${completed.paymentId}/refund-requests`)
      .set(bearer(customerToken))
      .send({ reason: 'Double billed by ElectroCo' })
      .expect(201);

    const requestId: string = createRes.body.refundRequestId;
    expect(createRes.body.status).toBe('Pending');

    // Duplicate Pending submission rejected with 409
    await request(http)
      .post(`/payments/${completed.paymentId}/refund-requests`)
      .set(bearer(customerToken))
      .send({ reason: 'Second attempt while Pending' })
      .expect(409);

    // Non-Support blocked with 403 on review
    for (const token of [customerToken, agentToken, adminToken]) {
      await request(http)
        .patch(`/support/refund-requests/${requestId}`)
        .set(bearer(token))
        .send({ decision: 'Approved', reason: 'Unauthorized review' })
        .expect(403);
    }

    // Support rejects first -> payment stays Completed, zero reversal
    await request(http)
      .patch(`/support/refund-requests/${requestId}`)
      .set(bearer(supportToken))
      .send({ decision: 'Rejected', reason: 'Need biller proof document' })
      .expect(200);

    expect(paymentsStore.get(completed.paymentId)!.status).toBe('Completed');
    expect(walletsService.refundCompletedPayment).not.toHaveBeenCalled();

    // Customer resubmits with proof -> reopens existing request to Pending
    await request(http)
      .post(`/payments/${completed.paymentId}/refund-requests`)
      .set(bearer(customerToken))
      .send({ reason: 'Attached ElectroCo reversal confirmation #99' })
      .expect(201);

    // Concurrent Support double-approval race -> exactly one 200 OK + one 409 Conflict
    const [approveA, approveB] = await Promise.all([
      request(http)
        .patch(`/support/refund-requests/${requestId}`)
        .set(bearer(supportToken))
        .send({ decision: 'Approved', reason: 'Proof verified — approve A' }),
      request(http)
        .patch(`/support/refund-requests/${requestId}`)
        .set(bearer(supportToken))
        .send({ decision: 'Approved', reason: 'Proof verified — approve B' }),
    ]);

    expect([approveA.status, approveB.status].sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
    expect(paymentsStore.get(completed.paymentId)!.status).toBe('Refunded');
    expect(walletsService.refundCompletedPayment).toHaveBeenCalledTimes(1);
    expect(walletsById.get(CUSTOMER_WALLET_ID)!.availableBalance).toBe(
      '1352.50',
    );
    expect(failedEvents).toHaveLength(1);
  });

  it('FR-28 operational totals: covers promo day, empty day, future/invalid dates (400), and non-Admin RBAC (403)', async () => {
    const http = app.getHttpServer();

    // Non-Admin RBAC -> 403 Forbidden
    for (const token of [customerToken, agentToken, supportToken]) {
      await request(http)
        .get('/admin/reports/daily-totals?date=2026-11-23')
        .set(bearer(token))
        .expect(403);
    }

    // Invalid and future dates -> 400 Bad Request
    await request(http)
      .get('/admin/reports/daily-totals?date=2026-02-30')
      .set(bearer(adminToken))
      .expect(400);
    await request(http)
      .get('/admin/reports/daily-totals?date=2026-11-24')
      .set(bearer(adminToken))
      .expect(400);

    // Empty day -> 0 counts, 0.00 strings
    const emptyRes = await request(http)
      .get('/admin/reports/daily-totals?date=2026-11-22')
      .set(bearer(adminToken))
      .expect(200);
    expect(emptyRes.body).toEqual({
      date: '2026-11-22',
      timezone: 'Africa/Cairo',
      completedCount: 0,
      totalBillVolume: '0.00',
      grossFeesEarned: '0.00',
      agentCommissionsPaid: '0.00',
      failuresByBiller: { ElectroCo: 0, AquaCo: 0, TopUpNet: 0 },
    });

    // Zero-fee promo day -> 1 completed, 0.00 fees/commissions
    const promoPayment = makePayment({
      paymentReference: 'PAY-20261121-0001',
      customerId: AGENT_ID,
      agentId: AGENT_ID,
      billAmount: '300.00',
      serviceFee: '0.00',
      totalAmount: '300.00',
      agentCommission: '0.00',
      status: 'Completed',
    });
    paymentsStore.set(promoPayment.paymentId, promoPayment);

    const promoRes = await request(http)
      .get('/admin/reports/daily-totals?date=2026-11-21')
      .set(bearer(adminToken))
      .expect(200);
    expect(promoRes.body).toEqual({
      date: '2026-11-21',
      timezone: 'Africa/Cairo',
      completedCount: 1,
      totalBillVolume: '300.00',
      grossFeesEarned: '0.00',
      agentCommissionsPaid: '0.00',
      failuresByBiller: { ElectroCo: 0, AquaCo: 0, TopUpNet: 0 },
    });
  });
});
