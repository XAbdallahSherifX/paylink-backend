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
import { Role } from '../../../common/enums/role.enum.js';
import type { PaymentStatus, User } from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { WalletTopUpRepository } from '../../accounts-wallet/repositories/wallet-topup.repository.js';
import {
  BillerRepository,
  type BillerWithServices,
} from '../../biller-catalog/repositories/biller.repository.js';

interface DailyPaymentReportRow {
  readonly billerName: string;
  readonly status: PaymentStatus;
  readonly billAmount: string;
  readonly serviceFee: string;
  readonly agentCommission: string;
}

const CREATED_AT = new Date('2026-11-01T00:00:00.000Z');

function createActiveBillers(): BillerWithServices[] {
  return [
    {
      billerId: '00000000-0000-4000-8000-000000001401',
      name: 'ElectroCo',
      category: 'Electricity',
      isActive: true,
      createdAt: CREATED_AT,
      services: [
        {
          serviceId: '00000000-0000-4000-8000-000000002401',
          billerId: '00000000-0000-4000-8000-000000001401',
          serviceName: 'Electricity Bills',
          requiredFieldsSchema: { meterNumber: 'string' },
          isActive: true,
        },
      ],
    },
    {
      billerId: '00000000-0000-4000-8000-000000001402',
      name: 'AquaCo',
      category: 'Water',
      isActive: true,
      createdAt: CREATED_AT,
      services: [
        {
          serviceId: '00000000-0000-4000-8000-000000002402',
          billerId: '00000000-0000-4000-8000-000000001402',
          serviceName: 'Water Bills',
          requiredFieldsSchema: { accountNumber: 'string' },
          isActive: true,
        },
      ],
    },
    {
      billerId: '00000000-0000-4000-8000-000000001403',
      name: 'TopUpNet',
      category: 'Mobile',
      isActive: true,
      createdAt: CREATED_AT,
      services: [
        {
          serviceId: '00000000-0000-4000-8000-000000002403',
          billerId: '00000000-0000-4000-8000-000000001403',
          serviceName: 'Mobile Recharge',
          requiredFieldsSchema: { msisdn: 'string' },
          isActive: true,
        },
      ],
    },
  ];
}

describe('GET /admin/reports/daily-totals (FR-28 — Admin Daily Operational Totals)', () => {
  let app: INestApplication;
  let signToken: (sub: string, role: Role) => string;
  let adminToken: string;
  let customerToken: string;
  let agentToken: string;
  let supportToken: string;

  let activeBillers: BillerWithServices[] = [];
  let dailyPaymentRows: DailyPaymentReportRow[] = [];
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

  const billerRepository = {
    findActiveWithServices: vi.fn(async () => activeBillers),
  };

  const walletTopUpRepository = {
    findById: vi.fn(),
    save: vi.fn(),
  };

  // Supports Drizzle query: db.select(...).from(payments).innerJoin(billerServices, ...).innerJoin(billers, ...).where(...)
  const mockDrizzle = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          innerJoin: vi.fn(() => ({
            where: vi.fn(async () => dailyPaymentRows),
          })),
        })),
      })),
    })),
  };

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getDrizzleToken())
      .useValue(mockDrizzle)
      .overrideProvider(BillerRepository)
      .useValue(billerRepository)
      .overrideProvider(WalletTopUpRepository)
      .useValue(walletTopUpRepository)
      .overrideProvider(UserRepository)
      .useValue({
        findById: vi.fn(async (id: string) => testUsers.get(id) ?? null),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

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
    // Fix Date only (keep real network/socket timers for Supertest)
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-23T12:00:00.000Z'));

    testUsers.clear();
    adminToken = signToken(randomUUID(), Role.Admin);
    customerToken = signToken(randomUUID(), Role.Customer);
    agentToken = signToken(randomUUID(), Role.Agent);
    supportToken = signToken(randomUUID(), Role.Support);

    activeBillers = createActiveBillers();
    dailyPaymentRows = [];
    mockDrizzle.select.mockClear();
    billerRepository.findActiveWithServices.mockClear();
    walletTopUpRepository.findById.mockClear();
    walletTopUpRepository.save.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  describe('1. Authentication & Admin-only RBAC', () => {
    it('returns 401 Unauthorized when unauthenticated', async () => {
      await request(app.getHttpServer())
        .get('/admin/reports/daily-totals?date=2026-11-23')
        .expect(401);

      expect(mockDrizzle.select).not.toHaveBeenCalled();
      expect(billerRepository.findActiveWithServices).not.toHaveBeenCalled();
    });

    it('returns 403 Forbidden for Customer, Agent, and Support roles without triggering report queries', async () => {
      const http = app.getHttpServer();

      for (const token of [customerToken, agentToken, supportToken]) {
        await request(http)
          .get('/admin/reports/daily-totals?date=2026-11-23')
          .set(bearer(token))
          .expect(403);
      }

      expect(mockDrizzle.select).not.toHaveBeenCalled();
      expect(billerRepository.findActiveWithServices).not.toHaveBeenCalled();
    });

    it('allows Admin role (200 OK)', async () => {
      await request(app.getHttpServer())
        .get('/admin/reports/daily-totals?date=2026-11-23')
        .set(bearer(adminToken))
        .expect(200);
    });
  });

  describe('2. Date validation (YYYY-MM-DD & Africa/Cairo boundary)', () => {
    it.each([
      ['missing date query param', ''],
      ['blank date', '?date='],
      ['whitespace date', '?date=%20%20%20'],
      ['slash-delimited date', '?date=2026/11/23'],
      ['day-first format', '?date=23-11-2026'],
      ['non-date string', '?date=not-a-date'],
      ['unpadded month/day', '?date=2026-1-5'],
      ['impossible calendar date Feb 30', '?date=2026-02-30'],
      ['impossible calendar date month 13', '?date=2026-13-45'],
      ['future date', '?date=2026-12-31'],
    ])(
      'returns 400 Bad Request for invalid or future date (%s)',
      async (_label, query) => {
        await request(app.getHttpServer())
          .get(`/admin/reports/daily-totals${query}`)
          .set(bearer(adminToken))
          .expect(400);

        expect(mockDrizzle.select).not.toHaveBeenCalled();
      },
    );

    it('accepts current Africa/Cairo date across UTC midnight boundary and rejects next Cairo day', async () => {
      // 2026-11-23T22:30:00Z is already 2026-11-24 00:30 in Africa/Cairo (UTC+2)
      vi.setSystemTime(new Date('2026-11-23T22:30:00.000Z'));
      const boundaryAdminToken = signToken(randomUUID(), Role.Admin);

      const todayRes = await request(app.getHttpServer())
        .get('/admin/reports/daily-totals?date=2026-11-24')
        .set(bearer(boundaryAdminToken))
        .expect(200);

      expect(todayRes.body.date).toBe('2026-11-24');
      expect(todayRes.body.timezone).toBe('Africa/Cairo');

      // 2026-11-25 is strictly in the future relative to Africa/Cairo (2026-11-24)
      await request(app.getHttpServer())
        .get('/admin/reports/daily-totals?date=2026-11-25')
        .set(bearer(boundaryAdminToken))
        .expect(400);
    });
  });

  describe('3. Exact decimal totals, exclusions, and per-biller failures', () => {
    it('computes exact DECIMAL(19, 2) totals for US-28 Scenario 1, excluding Unknown/in-flight/Rejected payments and top-ups', async () => {
      dailyPaymentRows = [
        // 3 Completed bill payments
        {
          billerName: 'ElectroCo',
          status: 'Completed',
          billAmount: '350.00',
          serviceFee: '2.50',
          agentCommission: '0.00',
        },
        {
          billerName: 'TopUpNet',
          status: 'Completed',
          billAmount: '100.00',
          serviceFee: '1.50',
          agentCommission: '0.60',
        },
        {
          billerName: 'AquaCo',
          status: 'Completed',
          billAmount: '200.00',
          serviceFee: '2.50',
          agentCommission: '1.00',
        },
        // 2 AquaCo failures (Failed + Refunded) and 1 TopUpNet failure (Refunded)
        {
          billerName: 'AquaCo',
          status: 'Failed',
          billAmount: '180.00',
          serviceFee: '2.50',
          agentCommission: '0.00',
        },
        {
          billerName: 'AquaCo',
          status: 'Refunded',
          billAmount: '220.00',
          serviceFee: '2.50',
          agentCommission: '0.00',
        },
        {
          billerName: 'TopUpNet',
          status: 'Refunded',
          billAmount: '75.00',
          serviceFee: '1.13',
          agentCommission: '0.45',
        },
        // In-flight Unknown payment (must be excluded from completed totals AND failures)
        {
          billerName: 'ElectroCo',
          status: 'Unknown',
          billAmount: '400.00',
          serviceFee: '2.50',
          agentCommission: '1.00',
        },
        // Other non-Completed / non-biller-failure lifecycle states (excluded)
        {
          billerName: 'ElectroCo',
          status: 'Initiated',
          billAmount: '90.00',
          serviceFee: '2.50',
          agentCommission: '0.00',
        },
        {
          billerName: 'ElectroCo',
          status: 'FundsHeld',
          billAmount: '110.00',
          serviceFee: '2.50',
          agentCommission: '0.00',
        },
        {
          billerName: 'ElectroCo',
          status: 'SentToBiller',
          billAmount: '130.00',
          serviceFee: '2.50',
          agentCommission: '0.00',
        },
        {
          billerName: 'AquaCo',
          status: 'Rejected',
          billAmount: '50.00',
          serviceFee: '2.50',
          agentCommission: '0.00',
        },
      ];

      const res = await request(app.getHttpServer())
        .get('/admin/reports/daily-totals?date=2026-11-23')
        .set(bearer(adminToken))
        .expect(200);

      expect(res.body).toEqual({
        date: '2026-11-23',
        timezone: 'Africa/Cairo',
        completedCount: 3,
        totalBillVolume: '650.00',
        grossFeesEarned: '6.50',
        agentCommissionsPaid: '1.60',
        failuresByBiller: {
          ElectroCo: 0,
          AquaCo: 2,
          TopUpNet: 1,
        },
      });

      // Top-ups are stored in wallet_topups and must never be queried or included
      expect(walletTopUpRepository.findById).not.toHaveBeenCalled();
    });

    it('preserves exact 2-decimal precision without IEEE-754 floating-point drift (0.10 + 0.20 = 0.30)', async () => {
      dailyPaymentRows = [
        {
          billerName: 'ElectroCo',
          status: 'Completed',
          billAmount: '10.10',
          serviceFee: '0.10',
          agentCommission: '0.04',
        },
        {
          billerName: 'ElectroCo',
          status: 'Completed',
          billAmount: '20.20',
          serviceFee: '0.20',
          agentCommission: '0.08',
        },
      ];

      const res = await request(app.getHttpServer())
        .get('/admin/reports/daily-totals?date=2026-11-23')
        .set(bearer(adminToken))
        .expect(200);

      expect(res.body).toMatchObject({
        completedCount: 2,
        totalBillVolume: '30.30',
        grossFeesEarned: '0.30',
        agentCommissionsPaid: '0.12',
      });
    });
  });

  describe('4. Zero-fee promo day & empty day', () => {
    it('returns exact totals with 0.00 fees and 0.00 commissions on a zero-fee promotion day', async () => {
      dailyPaymentRows = [
        {
          billerName: 'ElectroCo',
          status: 'Completed',
          billAmount: '300.00',
          serviceFee: '0.00',
          agentCommission: '0.00',
        },
      ];

      const res = await request(app.getHttpServer())
        .get('/admin/reports/daily-totals?date=2026-11-21')
        .set(bearer(adminToken))
        .expect(200);

      expect(res.body).toEqual({
        date: '2026-11-21',
        timezone: 'Africa/Cairo',
        completedCount: 1,
        totalBillVolume: '300.00',
        grossFeesEarned: '0.00',
        agentCommissionsPaid: '0.00',
        failuresByBiller: {
          ElectroCo: 0,
          AquaCo: 0,
          TopUpNet: 0,
        },
      });
    });

    it('returns 200 OK with zero counts, 0.00 monetary strings, and 0 failures per active biller on an empty day', async () => {
      dailyPaymentRows = [];

      const res = await request(app.getHttpServer())
        .get('/admin/reports/daily-totals?date=2026-11-22')
        .set(bearer(adminToken))
        .expect(200);

      expect(res.body).toEqual({
        date: '2026-11-22',
        timezone: 'Africa/Cairo',
        completedCount: 0,
        totalBillVolume: '0.00',
        grossFeesEarned: '0.00',
        agentCommissionsPaid: '0.00',
        failuresByBiller: {
          ElectroCo: 0,
          AquaCo: 0,
          TopUpNet: 0,
        },
      });
    });

    it('returns empty failuresByBiller object when no active billers exist and no payments occurred', async () => {
      activeBillers = [];
      dailyPaymentRows = [];

      const res = await request(app.getHttpServer())
        .get('/admin/reports/daily-totals?date=2026-11-22')
        .set(bearer(adminToken))
        .expect(200);

      expect(res.body).toEqual({
        date: '2026-11-22',
        timezone: 'Africa/Cairo',
        completedCount: 0,
        totalBillVolume: '0.00',
        grossFeesEarned: '0.00',
        agentCommissionsPaid: '0.00',
        failuresByBiller: {},
      });
    });
  });
});
