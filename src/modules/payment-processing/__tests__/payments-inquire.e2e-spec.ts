import {
  AUTHENTICATION_MODULE_OPTIONS,
  JwtSigner,
  type AuthenticationModuleOptions,
} from '@nestjs/authentication';
import {
  StandardSchemaValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { vi } from 'vitest';
import { createElectroCoMockServer } from '../../../../mock-billers/electroco.mock.js';
import { ELECTROCO_FIXTURES } from '../../../../mock-billers/fixtures.js';
import type { MockBillerServerHandle } from '../../../../mock-billers/http-server.util.js';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import type {
  Biller,
  BillerAdapter,
  BillerFeeRule,
  BillerService,
  Promotion,
  User,
} from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import {
  CatalogMetaRepository,
  type ServiceLimits,
} from '../../biller-catalog/repositories/catalog-meta.repository.js';
import { ElectroCoAdapter } from '../../biller-integration/adapters/electroco/electroco.adapter.js';
import {
  DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
  DEFAULT_ELECTROCO_V2_CONFIG,
} from '../../biller-integration/adapters/electroco/electroco.config.js';
import { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import { BillerAdapterRepository } from '../../biller-integration/repositories/biller-adapter.repository.js';
import { FeeRuleRepository } from '../../fees-commissions/repositories/fee-rule.repository.js';
import { PromotionRepository } from '../../fees-commissions/repositories/promotion.repository.js';
import { FraudChecksService } from '../../fraud-checks/fraud-checks.service.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';

describe('POST /payments/inquire (e2e)', () => {
  const activeBillerId = '00000000-0000-4000-8000-000000001001';
  const activeServiceId = '00000000-0000-4000-8000-000000002001';
  const disabledBillerId = '00000000-0000-4000-8000-000000001002';
  const disabledBillerServiceId = '00000000-0000-4000-8000-000000002002';

  const billersStore = new Map<string, Biller>();
  const servicesStore = new Map<string, BillerService>();
  const limitsStore = new Map<string, ServiceLimits>();
  const feeRulesStore = new Map<string, BillerFeeRule>();
  const promotionsStore = new Map<string, Promotion>();
  const adaptersStore = new Map<string, BillerAdapter>();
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

  let mockElectroCo: MockBillerServerHandle;
  let app: INestApplication;
  let walletsService: WalletsService;
  let fraudChecksService: FraudChecksService;
  let paymentStateMachine: PaymentStateMachine;
  let placeHoldSpy: ReturnType<typeof vi.spyOn>;
  let finalizeChargeSpy: ReturnType<typeof vi.spyOn>;
  let releaseHoldSpy: ReturnType<typeof vi.spyOn>;
  let customerToken: string;
  let agentToken: string;
  let adminToken: string;

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  const inMemoryBillerRepo = {
    findById: async (id: string) => billersStore.get(id) ?? null,
    findByName: async (name: string) =>
      [...billersStore.values()].find((b) => b.name === name) ?? null,
    findActiveWithServices: async () => [],
  };

  const inMemoryServiceRepo = {
    findById: async (id: string) => servicesStore.get(id) ?? null,
    findByBillerId: async (billerId: string) =>
      [...servicesStore.values()].filter((s) => s.billerId === billerId),
  };

  const inMemoryCatalogMetaRepo = {
    findCodes: async () => new Map<string, string>(),
    findBillerIdByCode: async () => null,
    findLimits: async (ids: string[]) =>
      new Map(
        ids
          .filter((id) => limitsStore.has(id))
          .map((id) => [id, limitsStore.get(id)!]),
      ),
  };

  const inMemoryFeeRuleRepo = {
    findByBillerId: async (billerId: string) =>
      feeRulesStore.get(billerId) ?? null,
  };

  const inMemoryPromotionRepo = {
    findActiveForBiller: async (billerId: string, at: Date) =>
      [...promotionsStore.values()].find(
        (p) =>
          p.billerId === billerId &&
          p.isActive &&
          p.startAt.getTime() <= at.getTime() &&
          p.endAt.getTime() >= at.getTime(),
      ) ?? null,
  };

  const inMemoryAdapterRepo = {
    findByBillerId: async (billerId: string) =>
      adaptersStore.get(billerId) ?? null,
  };

  beforeAll(async () => {
    mockElectroCo = await createElectroCoMockServer({
      timeoutDelayMs: 1_500,
      signingSecret: DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
    });

    billersStore.set(activeBillerId, {
      billerId: activeBillerId,
      name: 'ElectroCo',
      category: 'Electricity',
      isActive: true,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    servicesStore.set(activeServiceId, {
      serviceId: activeServiceId,
      billerId: activeBillerId,
      serviceName: 'Electricity bills',
      requiredFieldsSchema: { meterNumber: 'string' },
      isActive: true,
    });
    limitsStore.set(activeServiceId, {
      minAmount: '5.00',
      maxAmount: '10000.00',
      supportsLiveInquiry: true,
    });
    feeRulesStore.set(activeBillerId, {
      ruleId: randomUUID(),
      billerId: activeBillerId,
      strategyType: 'FIXED',
      config: { fee: '2.50' },
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    adaptersStore.set(activeBillerId, {
      adapterId: randomUUID(),
      billerId: activeBillerId,
      adapterType: 'REST_JSON',
      endpointUrl: mockElectroCo.baseUrl,
      isActive: true,
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    });

    billersStore.set(disabledBillerId, {
      billerId: disabledBillerId,
      name: 'DisabledPowerCo',
      category: 'Electricity',
      isActive: false,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    servicesStore.set(disabledBillerServiceId, {
      serviceId: disabledBillerServiceId,
      billerId: disabledBillerId,
      serviceName: 'Disabled Electricity',
      requiredFieldsSchema: { meterNumber: 'string' },
      isActive: true,
    });
    limitsStore.set(disabledBillerServiceId, {
      minAmount: '5.00',
      maxAmount: '10000.00',
      supportsLiveInquiry: true,
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(BillerRepository)
      .useValue(inMemoryBillerRepo)
      .overrideProvider(BillerServiceRepository)
      .useValue(inMemoryServiceRepo)
      .overrideProvider(CatalogMetaRepository)
      .useValue(inMemoryCatalogMetaRepo)
      .overrideProvider(FeeRuleRepository)
      .useValue(inMemoryFeeRuleRepo)
      .overrideProvider(PromotionRepository)
      .useValue(inMemoryPromotionRepo)
      .overrideProvider(BillerAdapterRepository)
      .useValue(inMemoryAdapterRepo)
      .overrideProvider(UserRepository)
      .useValue({
        findById: vi.fn(async (id: string) => testUsers.get(id) ?? null),
      })
      .compile();

    // Use real ElectroCoAdapter + real BillerHttpClient with a short timeout
    // so the live HTTP timeout test triggers deterministically without waiting 10s.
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

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

    walletsService = moduleRef.get(WalletsService);
    fraudChecksService = moduleRef.get(FraudChecksService);
    paymentStateMachine = moduleRef.get(PaymentStateMachine);
    placeHoldSpy = vi.spyOn(walletsService, 'placeHold');
    finalizeChargeSpy = vi.spyOn(walletsService, 'finalizeCharge');
    releaseHoldSpy = vi.spyOn(walletsService, 'releaseHold');

    const accessToken = moduleRef.get<AuthenticationModuleOptions>(
      AUTHENTICATION_MODULE_OPTIONS,
    ).accessToken!;
    const sign = (role: Role) => {
      const sub = randomUUID();
      testUsers.set(sub, makeActiveUser(sub, role));
      return new JwtSigner({
        key: accessToken.key,
        issuer: accessToken.issuer,
        audience: accessToken.audience,
        ttl: '15m',
      }).sign({ sub, role });
    };

    customerToken = sign(Role.Customer);
    agentToken = sign(Role.Agent);
    adminToken = sign(Role.Admin);
  });

  afterEach(() => {
    promotionsStore.clear();
    expect(placeHoldSpy).not.toHaveBeenCalled();
    expect(finalizeChargeSpy).not.toHaveBeenCalled();
    expect(releaseHoldSpy).not.toHaveBeenCalled();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (mockElectroCo) {
      await mockElectroCo.close();
    }
  });

  it('returns 200 OK with exact billAmount, standard 2.50 EGP serviceFee, and totalAmount from live ElectroCo mock', async () => {
    const http = app.getHttpServer();

    const customerRes = await request(http)
      .post('/payments/inquire')
      .set(bearer(customerToken))
      .send({
        billerId: activeBillerId,
        serviceId: activeServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
      })
      .expect(200);

    expect(customerRes.body).toEqual({
      billAmount: '350.25',
      serviceFee: '2.50',
      totalAmount: '352.75',
    });

    const agentRes = await request(http)
      .post('/payments/inquire')
      .set(bearer(agentToken))
      .send({
        billerId: activeBillerId,
        serviceId: activeServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS_EXACT,
      })
      .expect(200);

    expect(agentRes.body).toEqual({
      billAmount: '125.00',
      serviceFee: '2.50',
      totalAmount: '127.50',
    });
  });

  it('returns 0.00 EGP serviceFee and totalAmount equal to billAmount during an active promotion period', async () => {
    const now = Date.now();
    const promotionId = randomUUID();
    promotionsStore.set(promotionId, {
      promotionId,
      billerId: activeBillerId,
      name: 'Zero Fee ElectroCo Campaign',
      startAt: new Date(now - 60_000),
      endAt: new Date(now + 60_000),
      isActive: true,
    });

    const res = await request(app.getHttpServer())
      .post('/payments/inquire')
      .set(bearer(customerToken))
      .send({
        billerId: activeBillerId,
        serviceId: activeServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
      })
      .expect(200);

    expect(res.body).toEqual({
      billAmount: '350.25',
      serviceFee: '0.00',
      totalAmount: '350.25',
    });
  });

  it('returns 504 Gateway Timeout with customer-safe message when live biller times out', async () => {
    const res = await request(app.getHttpServer())
      .post('/payments/inquire')
      .set(bearer(customerToken))
      .send({
        billerId: activeBillerId,
        serviceId: activeServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_TIMEOUT,
      })
      .expect(504);

    expect(res.body.statusCode).toBe(504);
    expect(String(res.body.message)).toMatch(/did not respond in time/i);
    expect(String(res.body.message)).not.toContain('ETIMEDOUT');
  });

  it('returns 400 Bad Request with customer-safe message when biller is disabled', async () => {
    const res = await request(app.getHttpServer())
      .post('/payments/inquire')
      .set(bearer(customerToken))
      .send({
        billerId: disabledBillerId,
        serviceId: disabledBillerServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
      })
      .expect(400);

    expect(res.body.statusCode).toBe(400);
    expect(String(res.body.message)).toMatch(/disabled/i);
  });

  it('enforces authentication (401), RBAC (403 for Admin), and Zod validation (400)', async () => {
    const http = app.getHttpServer();
    const validPayload = {
      billerId: activeBillerId,
      serviceId: activeServiceId,
      customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
    };

    await request(http)
      .post('/payments/inquire')
      .send(validPayload)
      .expect(401);
    await request(http)
      .post('/payments/inquire')
      .set(bearer(adminToken))
      .send(validPayload)
      .expect(403);
    await request(http)
      .post('/payments/inquire')
      .set(bearer(customerToken))
      .send({
        billerId: 'bad-id',
        serviceId: activeServiceId,
        customerIdentifier: '',
      })
      .expect(400);
  });

  it('wires FraudChecksModule and PaymentStateMachine cleanly inside AppModule', () => {
    expect(fraudChecksService).toBeInstanceOf(FraudChecksService);
    expect(paymentStateMachine).toBeInstanceOf(PaymentStateMachine);
    expect(paymentStateMachine.canTransition('Initiated', 'FundsHeld')).toBe(
      true,
    );
    expect(paymentStateMachine.canTransition('Initiated', 'Completed')).toBe(
      false,
    );
  });
});
