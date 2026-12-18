import {
  AUTHENTICATION_MODULE_OPTIONS, JwtSigner, type AuthenticationModuleOptions,
} from '@nestjs/authentication';
import { type INestApplication, StandardSchemaValidationPipe } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { vi } from 'vitest';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { User } from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { AuditService } from '../../audit/audit.service.js';
import { FeeRuleRepository } from '../../fees-commissions/repositories/fee-rule.repository.js';
import { PromotionRepository } from '../../fees-commissions/repositories/promotion.repository.js';
import { BillerServiceRepository } from '../repositories/biller-service.repository.js';
import { BillerRepository } from '../repositories/biller.repository.js';
import { CatalogMetaRepository } from '../repositories/catalog-meta.repository.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const store = {
  billers: new Map<string, any>(), services: new Map<string, any>(),
  promotions: new Map<string, any>(), rules: new Map<string, any>(),
};
const upsertBy = (m: Map<string, any>, key: string, row: any) => {
  const saved = { [key]: randomUUID(), ...row };
  m.set(saved[key], saved);
  return saved;
};
const all = (m: Map<string, any>) => [...m.values()];

const fakeBillers = {
  findActiveWithServices: async () =>
    all(store.billers).filter((b) => b.isActive)
      .map((b) => ({ ...b, services: all(store.services).filter((s) => s.billerId === b.billerId && s.isActive) }))
      .filter((b) => b.services.length > 0),
  findAllWithServices: async () =>
    all(store.billers).map((b) => ({
      ...b,
      services: all(store.services).filter((s) => s.billerId === b.billerId),
    })),
  findById: async (id: string) => store.billers.get(id) ?? null,
  findByName: async (n: string) => all(store.billers).find((b) => b.name === n) ?? null,
  save: async (b: any) => upsertBy(store.billers, 'billerId', { createdAt: new Date(), ...b }),
};
const fakeServices = {
  findById: async (id: string) => store.services.get(id) ?? null,
  findByBillerId: async (id: string) => all(store.services).filter((s) => s.billerId === id),
  save: async (s: any) => upsertBy(store.services, 'serviceId', s),
};
const fakeRules = {
  findByBillerId: async (id: string) => all(store.rules).find((r) => r.billerId === id) ?? null,
  upsert: async (r: any) => {
    const existing = all(store.rules).find((x) => x.billerId === r.billerId);
    return upsertBy(store.rules, 'ruleId', { ...existing, ...r });
  },
};
const fakePromotions = {
  findActiveForBiller: async () => null,
  findById: async (id: string) => store.promotions.get(id) ?? null,
  findOverlapping: async (billerId: string, s: Date, e: Date, exclude?: string) =>
    all(store.promotions).find(
      (p) => p.billerId === billerId && p.isActive && p.promotionId !== exclude && p.startAt <= e && p.endAt >= s,
    ) ?? null,
  save: async (p: any) => upsertBy(store.promotions, 'promotionId', p),
};
const codes = new Map<string, string>();
const limits = new Map<string, any>();
const fakeMeta = {
  findCodes: async (ids: string[]) =>
    new Map(ids.filter((i) => codes.has(i)).map((i) => [i, codes.get(i)] as [string, string])),
  findBillerIdByCode: async (c: string) => [...codes].find(([, v]) => v === c)?.[0] ?? null,
  saveCode: async (id: string, c: string) => { codes.set(id, c); },
  findLimits: async (ids: string[]) =>
    new Map(ids.filter((i) => limits.has(i)).map((i) => [i, limits.get(i)] as [string, any])),
  saveLimits: async (id: string, l: any) => { limits.set(id, l); },
};

describe('Catalog & fees HTTP (e2e)', () => {
  let app: INestApplication;
  let adminToken: string, customerToken: string, agentToken: string;
  const testUsers = new Map<string, User>();
  const makeActiveUser = (userId: string, role: Role): User => ({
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
  });
  const audit = { logAction: vi.fn().mockResolvedValue({}) };
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  let billerId: string, serviceId: string;

  const service = {
    serviceName: 'Gas Bill', requiredFieldsSchema: { accountNumber: 'string' },
    supportsLiveInquiry: true, minAmount: '5.00', maxAmount: '10000.00', reason: 'Add service',
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getDrizzleToken()).useValue({ transaction: async (fn: (tx: unknown) => unknown) => fn({}) })
      .overrideProvider(BillerRepository).useValue(fakeBillers)
      .overrideProvider(BillerServiceRepository).useValue(fakeServices)
      .overrideProvider(CatalogMetaRepository).useValue(fakeMeta)
      .overrideProvider(FeeRuleRepository).useValue(fakeRules)
      .overrideProvider(PromotionRepository).useValue(fakePromotions)
      .overrideProvider(UserRepository).useValue({
        findById: vi.fn(async (id: string) => testUsers.get(id) ?? null),
      })
      .overrideProvider(AuditService).useValue(audit)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

    const o = moduleRef.get<AuthenticationModuleOptions>(AUTHENTICATION_MODULE_OPTIONS).accessToken!;
    const sign = (role: Role) => {
      const sub = randomUUID();
      testUsers.set(sub, makeActiveUser(sub, role));
      return new JwtSigner({ key: o.key, issuer: o.issuer, audience: o.audience, ttl: '15m' }).sign({ sub, role });
    };
    adminToken = sign(Role.Admin);
    customerToken = sign(Role.Customer);
    agentToken = sign(Role.Agent);
  });

  afterAll(async () => app.close());

  it('401 without a token, 403 for wrong roles', async () => {
    const http = app.getHttpServer();
    await request(http).get('/billers').expect(401);
    await request(http).post('/admin/billers').send({}).expect(401);
    await request(http).post('/admin/billers').set(bearer(customerToken)).send({}).expect(403);
    await request(http).put(`/admin/billers/${randomUUID()}/fee-rule`).set(bearer(agentToken)).send({}).expect(403);
    await request(http).get('/billers').set(bearer(adminToken)).expect(403);
  });

  it('GET /billers on an empty catalog -> 200 with message', async () => {
    const res = await request(app.getHttpServer()).get('/billers').set(bearer(customerToken)).expect(200);
    expect(res.body.billers).toEqual([]);
    expect(res.body.message).toMatch(/no billers/i);
  });

  it('creates a biller: reason required, duplicate code -> 409, reason audited', async () => {
    const http = app.getHttpServer();
    const body = { code: 'GASCO', name: 'GasCo', category: 'Electricity' };
    await request(http).post('/admin/billers').set(bearer(adminToken)).send(body).expect(400);
    const res = await request(http).post('/admin/billers').set(bearer(adminToken)).send({ ...body, reason: 'Onboarding' }).expect(201);
    billerId = res.body.billerId;
    expect(audit.logAction).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'BILLER_CREATED', reason: 'Onboarding' }),
      expect.anything(),
    );
    await request(http).post('/admin/billers').set(bearer(adminToken)).send({ ...body, name: 'Other', reason: 'x' }).expect(409);
  });

  it('service validation: empty fields, bad bounds named per field, unknown biller', async () => {
    const http = app.getHttpServer();
    const url = `/admin/billers/${billerId}/services`;
    await request(http).post(url).set(bearer(adminToken)).send({ ...service, requiredFieldsSchema: {} }).expect(400);
    const bad = await request(http).post(url).set(bearer(adminToken))
      .send({ ...service, minAmount: '4.99', maxAmount: '10000.01' }).expect(400);
    expect(JSON.stringify(bad.body)).toContain('minAmount');
    expect(JSON.stringify(bad.body)).toContain('maxAmount');
    await request(http).post(`/admin/billers/${randomUUID()}/services`).set(bearer(adminToken)).send(service).expect(404);

    const ok = await request(http).post(url).set(bearer(adminToken)).send(service).expect(201);
    serviceId = ok.body.serviceId;
    await request(http).post(url).set(bearer(adminToken)).send(service).expect(409);
  });

  it('GET /billers returns the catalog contract', async () => {
    const res = await request(app.getHttpServer()).get('/billers').set(bearer(agentToken)).expect(200);
    expect(res.body.billers[0].code).toBe('GASCO');
    expect(res.body.billers[0].services[0]).toMatchObject({
      serviceName: 'Gas Bill', supportsLiveInquiry: true, minAmount: '5.00', maxAmount: '10000.00',
      requiredFieldsSchema: { accountNumber: 'string' },
    });
  });

  it('disable twice -> 409, re-enable works, unknown service -> 404', async () => {
    const http = app.getHttpServer();
    const off = `/admin/biller-services/${serviceId}/disable`;
    await request(http).post(off).set(bearer(adminToken)).send({}).expect(400); // reason missing
    await request(http).post(off).set(bearer(adminToken)).send({ reason: 'Paused' }).expect(200);
    await request(http).post(off).set(bearer(adminToken)).send({ reason: 'Again' }).expect(409);
    await request(http).post(`/admin/biller-services/${serviceId}/enable`).set(bearer(adminToken)).send({ reason: 'Resume' }).expect(200);
    await request(http).post(`/admin/biller-services/${randomUUID()}/disable`).set(bearer(adminToken)).send({ reason: 'x' }).expect(404);

    await request(http).post(`/admin/billers/${billerId}/disable`).set(bearer(adminToken)).send({ reason: 'Paused' }).expect(200);
    await request(http).post(`/admin/billers/${billerId}/disable`).set(bearer(adminToken)).send({ reason: 'Again' }).expect(409);
    await request(http).post(`/admin/billers/${billerId}/enable`).set(bearer(adminToken)).send({ reason: 'Resume' }).expect(200);
  });

  it('fee rules: invalid percentage 400, unknown biller 404, valid 200 with reason audited', async () => {
    const http = app.getHttpServer();
    const url = `/admin/billers/${billerId}/fee-rule`;
    await request(http).put(url).set(bearer(adminToken)).send({ strategyType: 'PERCENTAGE', config: { percent: '150' }, reason: 'r' }).expect(400);
    await request(http).put(`/admin/billers/${randomUUID()}/fee-rule`).set(bearer(adminToken))
      .send({ strategyType: 'FIXED', config: { fee: '2.00' }, reason: 'r' }).expect(404);
    await request(http).put(url).set(bearer(adminToken))
      .send({ strategyType: 'PERCENTAGE', config: { percent: '1.5' }, reason: 'Q1 pricing' }).expect(200);
    expect(audit.logAction).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'FEE_RULE_UPDATED', reason: 'Q1 pricing' }),
      expect.anything(),
    );
    const got = await request(http).get(url).set(bearer(adminToken)).expect(200);
    expect(got.body.config).toMatchObject({ percent: '1.5', minFee: '1.00' });
  });

  it('promotions: end<start 400 with no audit, overlap 409', async () => {
    const http = app.getHttpServer();
    const url = `/admin/billers/${billerId}/promotions`;
    const calls = audit.logAction.mock.calls.length;
    await request(http).post(url).set(bearer(adminToken))
      .send({ name: 'Bad', startAt: '2026-03-10', endAt: '2026-03-01', reason: 'r' }).expect(400);
    expect(audit.logAction.mock.calls.length).toBe(calls);

    const p = { name: 'Ramadan', startAt: '2026-03-01', endAt: '2026-03-10', reason: 'Campaign' };
    const created = await request(http).post(url).set(bearer(adminToken)).send(p).expect(201);
    await request(http).post(url).set(bearer(adminToken)).send({ ...p, startAt: '2026-03-10', endAt: '2026-03-20' }).expect(409); // touching = overlap
    await request(http).patch(`/admin/promotions/${created.body.promotionId}`).set(bearer(adminToken))
      .send({ endAt: '2026-02-01', reason: 'r' }).expect(400);
  });

  it('GET /admin/billers is Admin-only and returns inactive billers too', async () => {
    const http = app.getHttpServer();
    await request(http).get('/admin/billers').set(bearer(customerToken)).expect(403);
    await request(http).get('/admin/billers').set(bearer(agentToken)).expect(403);

    await request(http).post(`/admin/billers/${billerId}/disable`).set(bearer(adminToken)).send({ reason: 'Maintenance' }).expect(200);
    const activeOnly = await request(http).get('/billers').set(bearer(customerToken)).expect(200);
    expect(activeOnly.body.billers).toEqual([]);

    const adminAll = await request(http).get('/admin/billers').set(bearer(adminToken)).expect(200);
    expect(adminAll.body.billers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          billerId,
          code: 'GASCO',
          isActive: false,
        }),
      ]),
    );

    await request(http).post(`/admin/billers/${billerId}/enable`).set(bearer(adminToken)).send({ reason: 'Restored' }).expect(200);
  });
});