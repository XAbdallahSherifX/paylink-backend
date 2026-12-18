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
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { vi } from 'vitest';
import { createAquaCoMockServer } from '../../../../mock-billers/aquaco.mock.js';
import { createElectroCoMockServer } from '../../../../mock-billers/electroco.mock.js';
import {
  AQUACO_FIXTURES,
  ELECTROCO_FIXTURES,
} from '../../../../mock-billers/fixtures.js';
import type { MockBillerServerHandle } from '../../../../mock-billers/http-server.util.js';
import { AppModule } from '../../../app.module.js';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';
import { Role } from '../../../common/enums/role.enum.js';
import {
  addMoney,
  subtractMoney,
  toMoney,
} from '../../../common/utils/money.util.js';
import type { DrizzleTx } from '../../../database/db.types.js';
import type {
  Biller,
  BillerAdapter,
  BillerFeeRule,
  BillerService,
  NewPayment,
  NewPaymentAttempt,
  Payment,
  PaymentAttempt,
  Promotion,
  User,
  Wallet,
} from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { AuditService } from '../../audit/audit.service.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import {
  CatalogMetaRepository,
  type ServiceLimits,
} from '../../biller-catalog/repositories/catalog-meta.repository.js';
import { AquaCoAdapter } from '../../biller-integration/adapters/aquaco/aquaco.adapter.js';
import { ElectroCoAdapter } from '../../biller-integration/adapters/electroco/electroco.adapter.js';
import {
  DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
  DEFAULT_ELECTROCO_V2_CONFIG,
} from '../../biller-integration/adapters/electroco/electroco.config.js';
import { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import { BillerAdapterRepository } from '../../biller-integration/repositories/biller-adapter.repository.js';
import { FeeRuleRepository } from '../../fees-commissions/repositories/fee-rule.repository.js';
import { PromotionRepository } from '../../fees-commissions/repositories/promotion.repository.js';
import {
  PAYMENT_EVENT_PUBLISHER,
  type PaymentEventPublisher,
} from '../ports/payment-event-publisher.port.js';
import { PaymentAttemptRepository } from '../repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../repositories/payment.repository.js';
import { INITIAL_DISPATCH_ATTEMPT_NUMBER } from '../services/payment-execution.service.js';

describe('POST /payments (e2e)', () => {
  const electroCoBillerId = '00000000-0000-4000-8000-000000001101';
  const electroCoServiceId = '00000000-0000-4000-8000-000000002101';
  const aquaCoBillerId = '00000000-0000-4000-8000-000000001102';
  const aquaCoServiceId = '00000000-0000-4000-8000-000000002102';
  const customerId = '00000000-0000-4000-8000-000000003101';
  const customerWalletId = '00000000-0000-4000-8000-000000004101';
  const agentId = '00000000-0000-4000-8000-000000003102';
  const agentWalletId = '00000000-0000-4000-8000-000000004102';
  const adminId = '00000000-0000-4000-8000-000000003103';

  const billersStore = new Map<string, Biller>();
  const servicesStore = new Map<string, BillerService>();
  const limitsStore = new Map<string, ServiceLimits>();
  const feeRulesStore = new Map<string, BillerFeeRule>();
  const promotionsStore = new Map<string, Promotion>();
  const adaptersStore = new Map<string, BillerAdapter>();
  const usersStore = new Map<string, User>();
  const walletsById = new Map<string, Wallet>();
  const paymentsStore = new Map<string, Payment>();
  const attemptsStore = new Map<string, PaymentAttempt[]>();

  let mockElectroCo: MockBillerServerHandle;
  let mockAquaCo: MockBillerServerHandle;
  let app: INestApplication;

  let customerToken: string;
  let agentToken: string;
  let adminToken: string;

  let txCounter = 0;
  let failOnCommitTxNumber: number | null = null;
  let timeline: string[] = [];
  let completedEvents: PaymentCompletedEvent[] = [];
  let failedEvents: PaymentFailedEvent[] = [];

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  const mockPaymentEventPublisher: PaymentEventPublisher = {
    publishCompleted: vi.fn((payload: PaymentCompletedEvent) => {
      timeline.push(`event:${PAYMENT_EVENTS.COMPLETED}`);
      completedEvents.push(payload);
    }),
    publishFailed: vi.fn((payload: PaymentFailedEvent) => {
      timeline.push(`event:${PAYMENT_EVENTS.FAILED}`);
      failedEvents.push(payload);
    }),
  };

  const mockDrizzle = {
    transaction: vi.fn(async <T>(work: (tx: DrizzleTx) => Promise<T>) => {
      txCounter += 1;
      const currentTxNumber = txCounter;
      const fakeTx = { __txNumber: currentTxNumber } as unknown as DrizzleTx;

      const paymentsSnapshot = new Map(
        [...paymentsStore.entries()].map(([k, v]) => [k, { ...v }]),
      );
      const attemptsSnapshot = new Map(
        [...attemptsStore.entries()].map(([k, v]) => [
          k,
          v.map((item) => ({ ...item })),
        ]),
      );
      const walletsSnapshot = new Map(
        [...walletsById.entries()].map(([k, v]) => [k, { ...v }]),
      );

      timeline.push(`tx#${currentTxNumber}:start`);
      try {
        const result = await work(fakeTx);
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
        attemptsStore.clear();
        for (const [k, v] of attemptsSnapshot) attemptsStore.set(k, v);
        walletsById.clear();
        for (const [k, v] of walletsSnapshot) walletsById.set(k, v);
        timeline.push(`tx#${currentTxNumber}:rollback`);
        throw error;
      }
    }),
  };

  const mockWalletsService = {
    placeHold: vi.fn(
      async (
        walletId: string,
        amount: string,
        _triggerId: string,
        tx: DrizzleTx,
      ) => {
        const txNum = (tx as unknown as { __txNumber: number }).__txNumber;
        timeline.push(`tx#${txNum}:wallet:placeHold`);
        const wallet = walletsById.get(walletId)!;
        walletsById.set(walletId, {
          ...wallet,
          availableBalance: subtractMoney(wallet.availableBalance, amount),
          heldBalance: addMoney(wallet.heldBalance, amount),
        });
        return {};
      },
    ),
    finalizeCharge: vi.fn(
      async (
        walletId: string,
        totalAmount: string,
        _feeAmount: string,
        _triggerId: string,
        tx: DrizzleTx,
      ) => {
        const txNum = (tx as unknown as { __txNumber: number }).__txNumber;
        timeline.push(`tx#${txNum}:wallet:finalizeCharge`);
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
        const txNum = (tx as unknown as { __txNumber: number }).__txNumber;
        timeline.push(`tx#${txNum}:wallet:creditCommission`);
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
        const txNum = (tx as unknown as { __txNumber: number }).__txNumber;
        timeline.push(`tx#${txNum}:wallet:releaseHold`);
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

  const inMemoryPaymentRepo = {
    findById: vi.fn(async (id: string) => paymentsStore.get(id) ?? null),
    findForUpdate: vi.fn(async (id: string) => {
      const found = paymentsStore.get(id);
      return found ? { ...found } : null;
    }),
    findByIdempotencyKey: vi.fn(async (key: string) => {
      for (const payment of paymentsStore.values()) {
        if (payment.idempotencyKey === key) {
          return { ...payment };
        }
      }
      return null;
    }),
    findByReference: vi.fn(async (ref: string) => {
      const lower = ref.trim().toLowerCase();
      for (const payment of paymentsStore.values()) {
        if (payment.paymentReference.toLowerCase() === lower) {
          return { ...payment };
        }
      }
      return null;
    }),
    sumDailyAmount: vi.fn(async (targetCustomerId: string) => {
      let total = '0.00';
      for (const payment of paymentsStore.values()) {
        if (
          payment.customerId === targetCustomerId &&
          (payment.status === 'FundsHeld' ||
            payment.status === 'SentToBiller' ||
            payment.status === 'Unknown' ||
            payment.status === 'Completed')
        ) {
          total = addMoney(total, payment.billAmount);
        }
      }
      return total;
    }),
    countRecentAttempts: vi.fn(
      async (targetCustomerId: string, since: Date) => {
        let count = 0;
        for (const payment of paymentsStore.values()) {
          if (
            payment.customerId === targetCustomerId &&
            payment.createdAt.getTime() >= since.getTime()
          ) {
            count += 1;
          }
        }
        return count;
      },
    ),
    save: vi.fn(async (input: NewPayment): Promise<Payment> => {
      const paymentId = input.paymentId ?? randomUUID();
      const now = new Date();
      const saved: Payment = {
        paymentId,
        idempotencyKey: input.idempotencyKey,
        paymentReference: input.paymentReference,
        customerId: input.customerId,
        agentId: input.agentId ?? null,
        serviceId: input.serviceId,
        customerIdentifier: input.customerIdentifier,
        billAmount: toMoney(input.billAmount),
        serviceFee: toMoney(input.serviceFee ?? '0.00'),
        totalAmount: toMoney(input.totalAmount),
        agentCommission: toMoney(input.agentCommission ?? '0.00'),
        status: input.status ?? 'Initiated',
        failureReason: input.failureReason ?? null,
        retryCount: input.retryCount ?? 0,
        nextRetryAt: input.nextRetryAt ?? null,
        version: input.version ?? 1,
        createdAt: input.createdAt ?? now,
        updatedAt: input.updatedAt ?? now,
      };
      paymentsStore.set(paymentId, saved);
      return { ...saved };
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

  const inMemoryAttemptRepo = {
    save: vi.fn(async (attempt: NewPaymentAttempt): Promise<PaymentAttempt> => {
      const saved: PaymentAttempt = {
        attemptId: attempt.attemptId ?? randomUUID(),
        paymentId: attempt.paymentId,
        attemptNumber: attempt.attemptNumber,
        requestPayloadHash: attempt.requestPayloadHash,
        billerTransactionId: attempt.billerTransactionId ?? null,
        outcome: attempt.outcome,
        errorCode: attempt.errorCode ?? null,
        attemptedAt: attempt.attemptedAt ?? new Date(),
      };
      const existing = attemptsStore.get(attempt.paymentId) ?? [];
      attemptsStore.set(attempt.paymentId, [...existing, saved]);
      return { ...saved };
    }),
    findByPaymentId: vi.fn(async (paymentId: string) =>
      (attemptsStore.get(paymentId) ?? []).map((item) => ({ ...item })),
    ),
  };

  function resetMutableState(): void {
    paymentsStore.clear();
    attemptsStore.clear();
    promotionsStore.clear();
    txCounter = 0;
    failOnCommitTxNumber = null;
    timeline = [];
    completedEvents = [];
    failedEvents = [];

    const now = new Date();
    usersStore.set(customerId, {
      userId: customerId,
      email: 'customer.e2e@paylink.eg',
      passwordHash: 'hashed',
      fullName: 'E2E Customer',
      phoneNumber: '+201001112233',
      role: 'Customer',
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: now,
    });
    usersStore.set(agentId, {
      userId: agentId,
      email: 'agent.e2e@paylink.eg',
      passwordHash: 'hashed',
      fullName: 'E2E Agent',
      phoneNumber: '+201004445566',
      role: 'Agent',
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: now,
    });
    usersStore.set(adminId, {
      userId: adminId,
      email: 'admin.e2e@paylink.eg',
      passwordHash: 'hashed',
      fullName: 'E2E Admin',
      phoneNumber: '+201007778899',
      role: 'Admin',
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: now,
    });

    walletsById.set(customerWalletId, {
      walletId: customerWalletId,
      userId: customerId,
      currency: 'EGP',
      availableBalance: '5000.00',
      heldBalance: '0.00',
      updatedAt: now,
    });
    walletsById.set(agentWalletId, {
      walletId: agentWalletId,
      userId: agentId,
      currency: 'EGP',
      availableBalance: '5000.00',
      heldBalance: '0.00',
      updatedAt: now,
    });

    mockWalletsService.placeHold.mockClear();
    mockWalletsService.finalizeCharge.mockClear();
    mockWalletsService.creditCommission.mockClear();
    mockWalletsService.releaseHold.mockClear();
    inMemoryPaymentRepo.save.mockClear();
    inMemoryAttemptRepo.save.mockClear();
  }

  beforeAll(async () => {
    mockElectroCo = await createElectroCoMockServer({
      timeoutDelayMs: 1_500,
      signingSecret: DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
    });
    mockAquaCo = await createAquaCoMockServer({
      defaultDelayMs: 0,
      timeoutDelayMs: 1_500,
    });

    const createdAt = new Date('2026-12-01T00:00:00.000Z');

    billersStore.set(electroCoBillerId, {
      billerId: electroCoBillerId,
      name: 'ElectroCo',
      category: 'Electricity',
      isActive: true,
      createdAt,
    });
    servicesStore.set(electroCoServiceId, {
      serviceId: electroCoServiceId,
      billerId: electroCoBillerId,
      serviceName: 'Electricity bills',
      requiredFieldsSchema: { meterNumber: 'string' },
      isActive: true,
    });
    limitsStore.set(electroCoServiceId, {
      minAmount: '5.00',
      maxAmount: '10000.00',
      supportsLiveInquiry: true,
    });
    feeRulesStore.set(electroCoBillerId, {
      ruleId: randomUUID(),
      billerId: electroCoBillerId,
      strategyType: 'FIXED',
      config: { fee: '2.50' },
      updatedAt: createdAt,
    });
    adaptersStore.set(electroCoBillerId, {
      adapterId: randomUUID(),
      billerId: electroCoBillerId,
      adapterType: 'REST_JSON',
      endpointUrl: mockElectroCo.baseUrl,
      isActive: true,
      updatedAt: createdAt,
    });

    billersStore.set(aquaCoBillerId, {
      billerId: aquaCoBillerId,
      name: 'AquaCo',
      category: 'Water',
      isActive: true,
      createdAt,
    });
    servicesStore.set(aquaCoServiceId, {
      serviceId: aquaCoServiceId,
      billerId: aquaCoBillerId,
      serviceName: 'Water bills',
      requiredFieldsSchema: { accountNumber: 'string' },
      isActive: true,
    });
    limitsStore.set(aquaCoServiceId, {
      minAmount: '5.00',
      maxAmount: '10000.00',
      supportsLiveInquiry: true,
    });
    feeRulesStore.set(aquaCoBillerId, {
      ruleId: randomUUID(),
      billerId: aquaCoBillerId,
      strategyType: 'FIXED',
      config: { fee: '2.50' },
      updatedAt: createdAt,
    });
    adaptersStore.set(aquaCoBillerId, {
      adapterId: randomUUID(),
      billerId: aquaCoBillerId,
      adapterType: 'SOAP_XML',
      endpointUrl: mockAquaCo.baseUrl,
      isActive: true,
      updatedAt: createdAt,
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getDrizzleToken())
      .useValue(mockDrizzle)
      .overrideProvider(BillerRepository)
      .useValue({
        findById: async (id: string) => billersStore.get(id) ?? null,
        findByName: async (name: string) =>
          [...billersStore.values()].find((b) => b.name === name) ?? null,
        findActiveWithServices: async () => [],
      })
      .overrideProvider(BillerServiceRepository)
      .useValue({
        findById: async (id: string) => servicesStore.get(id) ?? null,
        findByBillerId: async (billerId: string) =>
          [...servicesStore.values()].filter((s) => s.billerId === billerId),
      })
      .overrideProvider(CatalogMetaRepository)
      .useValue({
        findCodes: async () => new Map<string, string>(),
        findBillerIdByCode: async () => null,
        findLimits: async (ids: string[]) =>
          new Map(
            ids
              .filter((id) => limitsStore.has(id))
              .map((id) => [id, limitsStore.get(id)!]),
          ),
      })
      .overrideProvider(FeeRuleRepository)
      .useValue({
        findByBillerId: async (billerId: string) =>
          feeRulesStore.get(billerId) ?? null,
      })
      .overrideProvider(PromotionRepository)
      .useValue({
        findActiveForBiller: async (billerId: string, at: Date) =>
          [...promotionsStore.values()].find(
            (p) =>
              p.billerId === billerId &&
              p.isActive &&
              p.startAt.getTime() <= at.getTime() &&
              p.endAt.getTime() >= at.getTime(),
          ) ?? null,
      })
      .overrideProvider(BillerAdapterRepository)
      .useValue({
        findByBillerId: async (billerId: string) =>
          adaptersStore.get(billerId) ?? null,
      })
      .overrideProvider(UserRepository)
      .useValue({
        findById: async (id: string) => usersStore.get(id) ?? null,
        updateBlockStatus: async (
          id: string,
          isBlocked: boolean,
          blockedUntil: Date | null,
        ) => {
          const user = usersStore.get(id);
          if (!user) return null;
          const updated = { ...user, isBlocked, blockedUntil };
          usersStore.set(id, updated);
          return updated;
        },
      })
      .overrideProvider(WalletRepository)
      .useValue({
        findByUserId: async (userId: string) =>
          [...walletsById.values()].find((w) => w.userId === userId) ?? null,
      })
      .overrideProvider(WalletsService)
      .useValue(mockWalletsService)
      .overrideProvider(AuditService)
      .useValue({ logAction: vi.fn(async () => undefined) })
      .overrideProvider(PaymentRepository)
      .useValue(inMemoryPaymentRepo)
      .overrideProvider(PaymentAttemptRepository)
      .useValue(inMemoryAttemptRepo)
      .overrideProvider(PAYMENT_EVENT_PUBLISHER)
      .useValue(mockPaymentEventPublisher)
      .compile();

    // Configure real ElectroCoAdapter and AquaCoAdapter with a short HTTP
    // client timeout (250ms vs 1.5s mock timeout delay) so Hard Case 2 live
    // HTTP timeout executes quickly and deterministically in CI.
    const adapterFactory = moduleRef.get(BillerAdapterFactory);
    adapterFactory.registerCreator(
      'REST_JSON',
      ({ config, getHttpClient }) =>
        new ElectroCoAdapter({
          billerId: config.billerId,
          httpClient: getHttpClient({ timeoutMs: 250 }),
          config: DEFAULT_ELECTROCO_V2_CONFIG,
        }),
    );
    adapterFactory.registerCreator(
      'SOAP_XML',
      ({ config, getHttpClient }) =>
        new AquaCoAdapter({
          billerId: config.billerId,
          httpClient: getHttpClient({ timeoutMs: 250 }),
        }),
    );

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

    const accessToken = moduleRef.get<AuthenticationModuleOptions>(
      AUTHENTICATION_MODULE_OPTIONS,
    ).accessToken!;
    const sign = (sub: string, role: Role) =>
      new JwtSigner({
        key: accessToken.key,
        issuer: accessToken.issuer,
        audience: accessToken.audience,
        ttl: '15m',
      }).sign({ sub, role });

    customerToken = sign(customerId, Role.Customer);
    agentToken = sign(agentId, Role.Agent);
    adminToken = sign(adminId, Role.Admin);
  });

  beforeEach(() => {
    resetMutableState();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (mockElectroCo) {
      await mockElectroCo.close();
    }
    if (mockAquaCo) {
      await mockAquaCo.close();
    }
  });

  it('enforces authentication (401), RBAC (403 for Admin), and CreatePaymentDto Zod validation (400)', async () => {
    const http = app.getHttpServer();
    const validBody = {
      idempotencyKey: 'idem-auth-001',
      billerId: electroCoBillerId,
      serviceId: electroCoServiceId,
      customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
      billAmount: '100.00',
    };

    await request(http).post('/payments').send(validBody).expect(401);
    await request(http)
      .post('/payments')
      .set(bearer(adminToken))
      .send(validBody)
      .expect(403);
    await request(http)
      .post('/payments')
      .set(bearer(customerToken))
      .send({
        ...validBody,
        billAmount: '-10.00',
      })
      .expect(400);
  });

  it('Hard Case 1: replays duplicate idempotencyKey once without duplicate holds/charges/events, and returns 409 Conflict on mismatched payload', async () => {
    const http = app.getHttpServer();
    const payload = {
      idempotencyKey: 'idem-e2e-hc1-001',
      billerId: electroCoBillerId,
      serviceId: electroCoServiceId,
      customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
      billAmount: '350.25',
    };

    const firstRes = await request(http)
      .post('/payments')
      .set(bearer(customerToken))
      .send(payload)
      .expect(201);

    expect(firstRes.body).toMatchObject({
      status: 'Completed',
      isDuplicateReplay: false,
      billAmount: '350.25',
      serviceFee: '2.50',
      agentCommission: '0.00',
      totalAmount: '352.75',
    });

    const replayRes = await request(http)
      .post('/payments')
      .set(bearer(customerToken))
      .send(payload)
      .expect(201);

    expect(replayRes.body).toMatchObject({
      paymentId: firstRes.body.paymentId,
      paymentReference: firstRes.body.paymentReference,
      status: 'Completed',
      isDuplicateReplay: true,
      billAmount: '350.25',
      serviceFee: '2.50',
      agentCommission: '0.00',
      totalAmount: '352.75',
    });

    expect(paymentsStore.size).toBe(1);
    expect(mockWalletsService.placeHold).toHaveBeenCalledTimes(1);
    expect(mockWalletsService.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(completedEvents).toHaveLength(1);
    expect(failedEvents).toHaveLength(0);

    // Same idempotencyKey with different billAmount -> 409 Conflict
    const conflictRes = await request(http)
      .post('/payments')
      .set(bearer(customerToken))
      .send({
        ...payload,
        billAmount: '355.00',
      })
      .expect(409);

    expect(conflictRes.body.statusCode).toBe(409);
    expect(paymentsStore.size).toBe(1);
    expect(mockWalletsService.placeHold).toHaveBeenCalledTimes(1);
  });

  it('Hard Case 2: transitions live ElectroCo timeout to Unknown, keeps funds held, schedules 1/5/15m requery, and emits no terminal events', async () => {
    const res = await request(app.getHttpServer())
      .post('/payments')
      .set(bearer(customerToken))
      .send({
        idempotencyKey: 'idem-e2e-hc2-timeout',
        billerId: electroCoBillerId,
        serviceId: electroCoServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_TIMEOUT,
        billAmount: '200.00',
      })
      .expect(201);

    expect(res.body.status).toBe('Unknown');
    expect(res.body.nextRetryAt).toEqual(expect.any(String));
    expect(res.body.scheduledRequeryOffsetsMinutes).toEqual([1, 5, 15]);
    expect(String(res.body.message)).toMatch(/still being processed/i);

    const wallet = walletsById.get(customerWalletId)!;
    expect(wallet.availableBalance).toBe('4797.50');
    expect(wallet.heldBalance).toBe('202.50');
    expect(mockWalletsService.releaseHold).not.toHaveBeenCalled();
    expect(mockWalletsService.finalizeCharge).not.toHaveBeenCalled();

    const attempts = attemptsStore.get(res.body.paymentId) ?? [];
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
      outcome: 'Timeout',
    });

    expect(completedEvents).toHaveLength(0);
    expect(failedEvents).toHaveLength(0);
  });

  it('Hard Case 3: transitions live AquaCo refusal to Failed -> Refunded, releases hold in same tx, records attempt 0, and emits FAILED post-commit', async () => {
    const res = await request(app.getHttpServer())
      .post('/payments')
      .set(bearer(customerToken))
      .send({
        idempotencyKey: 'idem-e2e-hc3-aquaco-refusal',
        billerId: aquaCoBillerId,
        serviceId: aquaCoServiceId,
        customerIdentifier: AQUACO_FIXTURES.ACCOUNT_OVERPAY_XML,
        billAmount: '450.00',
      })
      .expect(201);

    expect(res.body.status).toBe('Refunded');
    expect(String(res.body.failureReason)).toMatch(/exceeds/i);

    const wallet = walletsById.get(customerWalletId)!;
    expect(wallet.availableBalance).toBe('5000.00');
    expect(wallet.heldBalance).toBe('0.00');
    expect(mockWalletsService.releaseHold).toHaveBeenCalledTimes(1);
    expect(mockWalletsService.finalizeCharge).not.toHaveBeenCalled();

    const attempts = attemptsStore.get(res.body.paymentId) ?? [];
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
      outcome: 'Refused',
    });

    expect(completedEvents).toHaveLength(0);
    expect(failedEvents).toHaveLength(1);
    const commitIdx = timeline.indexOf('tx#3:commit');
    const eventIdx = timeline.indexOf(`event:${PAYMENT_EVENTS.FAILED}`);
    expect(commitIdx).toBeGreaterThan(-1);
    expect(eventIdx).toBeGreaterThan(commitIdx);
  });

  it('Agent payment + 40% commission: snapshots exact decimals, calls finalizeCharge & creditCommission in same tx, and emits COMPLETED post-commit', async () => {
    const res = await request(app.getHttpServer())
      .post('/payments')
      .set(bearer(agentToken))
      .send({
        idempotencyKey: 'idem-e2e-agent-commission',
        billerId: electroCoBillerId,
        serviceId: electroCoServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS_EXACT,
        billAmount: '125.00',
        customerMobileNumber: '+201001234567',
      })
      .expect(201);

    expect(res.body).toMatchObject({
      status: 'Completed',
      agentId,
      billAmount: '125.00',
      serviceFee: '2.50',
      agentCommission: '1.00',
      totalAmount: '127.50',
    });

    const agentWallet = walletsById.get(agentWalletId)!;
    expect(agentWallet.availableBalance).toBe('4873.50');
    expect(agentWallet.heldBalance).toBe('0.00');
    expect(mockWalletsService.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(mockWalletsService.creditCommission).toHaveBeenCalledTimes(1);

    const finalizeIdx = timeline.indexOf('tx#3:wallet:finalizeCharge');
    const commIdx = timeline.indexOf('tx#3:wallet:creditCommission');
    const commitIdx = timeline.indexOf('tx#3:commit');
    const eventIdx = timeline.indexOf(`event:${PAYMENT_EVENTS.COMPLETED}`);
    expect(finalizeIdx).toBeGreaterThan(-1);
    expect(commIdx).toBeGreaterThan(finalizeIdx);
    expect(commitIdx).toBeGreaterThan(commIdx);
    expect(eventIdx).toBeGreaterThan(commitIdx);

    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0]).toMatchObject({
      paymentId: res.body.paymentId,
      agentId,
      billAmount: '125.00',
      serviceFee: '2.50',
      totalAmount: '127.50',
    });
  });

  it('Zero-fee promo payment: sets serviceFee and agentCommission to 0.00, skips creditCommission, and completes cleanly', async () => {
    const now = Date.now();
    const promotionId = randomUUID();
    promotionsStore.set(promotionId, {
      promotionId,
      billerId: electroCoBillerId,
      name: 'Zero Fee E2E Campaign',
      startAt: new Date(now - 60_000),
      endAt: new Date(now + 60_000),
      isActive: true,
    });

    const res = await request(app.getHttpServer())
      .post('/payments')
      .set(bearer(agentToken))
      .send({
        idempotencyKey: 'idem-e2e-zero-fee-promo',
        billerId: electroCoBillerId,
        serviceId: electroCoServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS_EXACT,
        billAmount: '125.00',
      })
      .expect(201);

    expect(res.body).toMatchObject({
      status: 'Completed',
      billAmount: '125.00',
      serviceFee: '0.00',
      agentCommission: '0.00',
      totalAmount: '125.00',
    });

    expect(mockWalletsService.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(mockWalletsService.creditCommission).not.toHaveBeenCalled();
    expect(walletsById.get(agentWalletId)!.availableBalance).toBe('4875.00');
    expect(completedEvents).toHaveLength(1);
  });

  it('Post-commit guarantee: emits zero PAYMENT_EVENTS if the outcome transaction rolls back', async () => {
    failOnCommitTxNumber = 3;

    await request(app.getHttpServer())
      .post('/payments')
      .set(bearer(customerToken))
      .send({
        idempotencyKey: 'idem-e2e-rollback-001',
        billerId: electroCoBillerId,
        serviceId: electroCoServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
        billAmount: '350.25',
      })
      .expect(500);

    expect(timeline).toContain('tx#3:rollback');
    expect(completedEvents).toHaveLength(0);
    expect(failedEvents).toHaveLength(0);
  });
});
