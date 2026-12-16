import { randomInt, randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import {
  type INestApplication,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import argon2 from 'argon2';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { vi } from 'vitest';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import {
  auditLogs,
  ledgerEntries,
  walletTopups,
  wallets,
  type User,
} from '../../../database/schema/index.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import {
  isSensitiveAuditKey,
  isValidLuhn,
} from '../../audit/utils/audit-redactor.util.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import { LedgerEntryRepository } from '../repositories/ledger-entry.repository.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WalletTopUpRepository } from '../repositories/wallet-topup.repository.js';
import { WalletRepository } from '../repositories/wallet.repository.js';

const SHARED_TEST_PASSWORD = 'Stage4TestPassword!2026';

function nextTestEmail(prefix: string): string {
  return `${prefix}.${randomUUID()}@paylink.eg`.toLowerCase();
}

function nextTestPhone(): string {
  const digits = randomInt(0, 100_000_000).toString().padStart(8, '0');
  return `+2011${digits}`;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const SIM_EXTERNAL_REF_PATTERN = /^SIM-(?:APR|DEC)-[0-9A-F]{12}$/;
const TOPUP_REF_CODE_PATTERN = /^TOP-CARD-[0-9A-F]{12}$/;

const FORBIDDEN_CARD_KEYS = new Set([
  'cardnumber',
  'card_number',
  'pan',
  'cvv',
  'cvv2',
  'cvc',
  'cvc2',
  'csc',
  'securitycode',
  'security_code',
  'expirymonth',
  'expiry_month',
  'expiryyear',
  'expiry_year',
  'card',
]);

const UUID_FIELDS = new Set([
  'auditId',
  'actorId',
  'targetId',
  'topUpId',
  'topupId',
  'walletId',
  'entryId',
  'triggerId',
  'userId',
]);

const TIMESTAMP_FIELDS = new Set(['createdAt', 'updatedAt']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function assertNoPanOrLuhnDigits(
  str: string,
  rawCardNumbers: readonly string[],
  fieldPath: string,
): void {
  const normalizedDigits = str.replace(/[ -]+/g, '');
  for (const pan of rawCardNumbers) {
    if (str.includes(pan) || normalizedDigits.includes(pan)) {
      throw new Error(`Raw PAN leaked in field "${fieldPath}"`);
    }
  }

  const candidateMatches = str.match(/\d(?:[ -]?\d){12,18}/g) ?? [];
  for (const candidate of candidateMatches) {
    const digitsOnly = candidate.replace(/[ -]/g, '');
    if (
      digitsOnly.length >= 13 &&
      digitsOnly.length <= 19 &&
      isValidLuhn(digitsOnly)
    ) {
      throw new Error(
        `Luhn-valid PAN sequence detected in field "${fieldPath}"`,
      );
    }
  }
}

function assertFieldAwareNoCardSecrets(
  record: unknown,
  opts: {
    rawCardNumbers: readonly string[];
    cvv: string;
    allowedTopLevelKeys?: readonly string[];
  },
): void {
  if (opts.allowedTopLevelKeys !== undefined) {
    if (!isPlainRecord(record)) {
      throw new Error('Expected plain object record for allowlist check');
    }
    const actualKeys = Object.keys(record).sort();
    const expectedKeys = [...opts.allowedTopLevelKeys].sort();
    expect(actualKeys).toEqual(expectedKeys);
  }

  const visit = (value: unknown, key: string | null, path: string): void => {
    if (value === null || value === undefined || typeof value === 'boolean') {
      return;
    }

    if (Array.isArray(value)) {
      value.forEach((item, idx) => visit(item, key, `${path}[${idx}]`));
      return;
    }

    if (value instanceof Date) {
      const iso = value.toISOString();
      assertNoPanOrLuhnDigits(iso, opts.rawCardNumbers, path);
      if (!TIMESTAMP_FIELDS.has(key ?? '') && iso.includes(opts.cvv)) {
        throw new Error(`CVV leaked in unexpected Date field "${path}"`);
      }
      return;
    }

    if (isPlainRecord(value)) {
      for (const [childKey, childVal] of Object.entries(value)) {
        const normalizedKey = childKey.toLowerCase();
        if (
          FORBIDDEN_CARD_KEYS.has(normalizedKey) ||
          isSensitiveAuditKey(childKey)
        ) {
          throw new Error(
            `Forbidden sensitive card key "${childKey}" found at "${path}.${childKey}"`,
          );
        }
        visit(childVal, childKey, `${path}.${childKey}`);
      }
      return;
    }

    if (typeof value === 'string' || typeof value === 'number') {
      const str = String(value);
      assertNoPanOrLuhnDigits(str, opts.rawCardNumbers, path);

      if (str.trim() === opts.cvv) {
        throw new Error(`Exact CVV value found in field "${path}"`);
      }

      if (key !== null && UUID_FIELDS.has(key)) {
        if (!UUID_PATTERN.test(str)) {
          throw new Error(`Expected UUID in field "${path}", got "${str}"`);
        }
        return;
      }

      if (key !== null && TIMESTAMP_FIELDS.has(key)) {
        if (!ISO_UTC_PATTERN.test(str)) {
          throw new Error(
            `Expected ISO-8601 UTC timestamp in field "${path}", got "${str}"`,
          );
        }
        return;
      }

      if (key === 'externalReference') {
        if (!SIM_EXTERNAL_REF_PATTERN.test(str)) {
          throw new Error(
            `Unexpected externalReference format in "${path}": "${str}"`,
          );
        }
        return;
      }

      if (key === 'referenceCode') {
        if (!TOPUP_REF_CODE_PATTERN.test(str)) {
          throw new Error(
            `Unexpected referenceCode format in "${path}": "${str}"`,
          );
        }
        return;
      }

      if (str.includes(opts.cvv)) {
        throw new Error(`CVV substring leaked in field "${path}"`);
      }
    }
  };

  visit(record, null, 'root');
}

describe('Stage 4 Wallet Operations & Concurrency (e2e)', () => {
  let moduleRef: TestingModule;
  let app: INestApplication;
  let db: DrizzleDb;
  let userRepo: UserRepository;
  let walletRepo: WalletRepository;
  let ledgerRepo: LedgerEntryRepository;
  let topUpRepo: WalletTopUpRepository;
  let billerRepo: BillerRepository;
  let serviceRepo: BillerServiceRepository;
  let paymentRepo: PaymentRepository;
  let sharedPasswordHash: string;

  let supportUser: User;
  let adminUser: User;
  let supportToken: string;
  let adminToken: string;

  async function seedUser(
    overrides: Partial<Omit<User, 'role'>> & { role?: User['role'] | Role } = {},
    withWallet = true,
  ): Promise<{ user: User; walletId: string | null }> {
    const { role: overrideRole, ...rest } = overrides;
    const user = await userRepo.save({
      userId: randomUUID(),
      fullName: 'Stage4 Test User',
      email: nextTestEmail('stage4'),
      phoneNumber: nextTestPhone(),
      passwordHash: sharedPasswordHash,
      role: (overrideRole ?? Role.Customer) as User['role'],
      verificationLevel: 'Basic',
      isBlocked: false,
      blockedUntil: null,
      ...rest,
    });

    if (!withWallet) {
      return { user, walletId: null };
    }

    const wallet = await walletRepo.save({
      walletId: randomUUID(),
      userId: user.userId,
      currency: 'EGP',
      availableBalance: '0.00',
      heldBalance: '0.00',
    });

    return { user, walletId: wallet.walletId };
  }

  async function loginAs(email: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ identifier: email, password: SHARED_TEST_PASSWORD })
      .expect(200);
    return res.body.accessToken as string;
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

    db = moduleRef.get<DrizzleDb>(getDrizzleToken());
    userRepo = moduleRef.get(UserRepository);
    walletRepo = moduleRef.get(WalletRepository);
    ledgerRepo = moduleRef.get(LedgerEntryRepository);
    topUpRepo = moduleRef.get(WalletTopUpRepository);
    billerRepo = moduleRef.get(BillerRepository);
    serviceRepo = moduleRef.get(BillerServiceRepository);
    paymentRepo = moduleRef.get(PaymentRepository);

    sharedPasswordHash = await argon2.hash(SHARED_TEST_PASSWORD, {
      type: argon2.argon2id,
    });

    supportUser = (
      await seedUser({
        fullName: 'Stage4 Support',
        role: Role.Support,
        verificationLevel: 'Verified',
      })
    ).user;
    adminUser = (
      await seedUser({
        fullName: 'Stage4 Admin',
        role: Role.Admin,
        verificationLevel: 'Verified',
      })
    ).user;

    supportToken = await loginAs(supportUser.email);
    adminToken = await loginAs(adminUser.email);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('FR-3 Wallet Balance & Unified Transaction History', () => {
    it('returns computed ledger balances (ignoring stale wallet columns), preserves read-only access for blocked Customer/Agent, and handles missing wallets (404)', async () => {
      const { user: customer, walletId } = await seedUser({
        fullName: 'Balance Customer',
      });
      const customerToken = await loginAs(customer.email);

      // Empty wallet -> 0.00 / 0.00
      const emptyRes = await request(app.getHttpServer())
        .get('/wallets/me/balance')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(200);
      expect(emptyRes.body).toEqual({
        walletId,
        currency: 'EGP',
        availableBalance: '0.00',
        heldBalance: '0.00',
      });

      // Empty history -> 200 OK with items: []
      const emptyHistRes = await request(app.getHttpServer())
        .get('/wallets/me/transactions')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(200);
      expect(emptyHistRes.body).toEqual({
        walletId,
        currency: 'EGP',
        items: [],
        pagination: {
          page: 1,
          pageSize: 20,
          totalItems: 0,
          totalPages: 0,
          hasNextPage: false,
          hasPreviousPage: false,
        },
      });

      // Seed TopUp + Hold ledger entries, and deliberately write stale materialized wallet columns
      const triggerId = randomUUID();
      await ledgerRepo.append({
        walletId: walletId!,
        triggerId: randomUUID(),
        entryType: 'TopUp',
        amount: '1250.50',
        referenceCode: `TOP-${randomUUID().slice(0, 8)}`,
      });
      await ledgerRepo.append({
        walletId: walletId!,
        triggerId,
        entryType: 'Hold',
        amount: '-350.25',
        referenceCode: `PAY-${randomUUID().slice(0, 8)}`,
      });
      await walletRepo.save({
        walletId: walletId!,
        userId: customer.userId,
        currency: 'EGP',
        availableBalance: '999999.00',
        heldBalance: '888888.00',
      });

      // Block the customer manually and verify read-only endpoints still succeed (200)
      await userRepo.save({ ...customer, isBlocked: true, blockedUntil: null });
      const blockedCustomerBalance = await request(app.getHttpServer())
        .get('/wallets/me/balance')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(200);
      expect(blockedCustomerBalance.body).toEqual({
        walletId,
        currency: 'EGP',
        availableBalance: '900.25',
        heldBalance: '350.25',
      });
      await request(app.getHttpServer())
        .get('/wallets/me/transactions')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(200);

      // Blocked Agent retains read-only access
      const { user: blockedAgent, walletId: agentWalletId } = await seedUser({
        role: Role.Agent,
        verificationLevel: 'Verified',
        isBlocked: true,
        blockedUntil: null,
      });
      const blockedAgentToken = await loginAs(blockedAgent.email);
      const agentBalRes = await request(app.getHttpServer())
        .get('/wallets/me/balance')
        .set('Authorization', `Bearer ${blockedAgentToken}`)
        .expect(200);
      expect(agentBalRes.body).toEqual({
        walletId: agentWalletId,
        currency: 'EGP',
        availableBalance: '0.00',
        heldBalance: '0.00',
      });

      // Missing wallet -> 404 on both endpoints
      const { user: walletlessUser } = await seedUser({}, false);
      const walletlessToken = await loginAs(walletlessUser.email);
      await request(app.getHttpServer())
        .get('/wallets/me/balance')
        .set('Authorization', `Bearer ${walletlessToken}`)
        .expect(404);
      await request(app.getHttpServer())
        .get('/wallets/me/transactions')
        .set('Authorization', `Bearer ${walletlessToken}`)
        .expect(404);
    });

    it('returns paginated unified history with top-ups, payments, zero-ledger rejected payments, Customer/Agent attribution, and deterministic ordering', async () => {
      const { user: customer, walletId: customerWalletId } = await seedUser({
        fullName: 'Unified History Customer',
      });
      const { user: agent, walletId: agentWalletId } = await seedUser({
        fullName: 'Unified History Agent',
        role: Role.Agent,
        verificationLevel: 'Verified',
      });

      const biller = await billerRepo.save({
        name: `Stage4-Biller-${randomUUID().slice(0, 8)}`,
        category: 'Electricity',
        isActive: true,
      });
      const service = await serviceRepo.save({
        billerId: biller.billerId,
        serviceName: 'Prepaid Electricity',
        requiredFieldsSchema: { meter: 'string' },
        isActive: true,
      });

      const t1 = new Date('2026-12-16T08:00:00.000Z');
      const t2 = new Date('2026-12-16T09:00:00.000Z');
      const t3 = new Date('2026-12-16T10:00:00.000Z');

      // 1. Top-up at t1
      const topUp = await topUpRepo.save({
        walletId: customerWalletId!,
        sourceType: 'SimulatedCard',
        amount: '800.00',
        status: 'Completed',
        externalReference: `SIM-${randomUUID().slice(0, 8)}`,
        createdAt: t1,
      });
      await ledgerRepo.append({
        entryId: randomUUID(),
        walletId: customerWalletId!,
        triggerId: topUp.topupId,
        entryType: 'TopUp',
        amount: '800.00',
        referenceCode: `TOP-${randomUUID().slice(0, 8)}`,
        createdAt: t1,
      });

      // 2. Customer Debit payment at t2
      const completedPay = await paymentRepo.save({
        paymentId: randomUUID(),
        idempotencyKey: `idem-${randomUUID()}`,
        paymentReference: `PAY-OK-${randomUUID().slice(0, 8)}`,
        customerId: customer.userId,
        serviceId: service.serviceId,
        customerIdentifier: 'MTR-42',
        billAmount: '200.00',
        serviceFee: '5.00',
        totalAmount: '205.00',
        status: 'Completed',
        createdAt: t2,
      });
      await ledgerRepo.append({
        entryId: randomUUID(),
        walletId: customerWalletId!,
        triggerId: completedPay.paymentId,
        entryType: 'Debit',
        amount: '-200.00',
        referenceCode: completedPay.paymentReference,
        createdAt: t2,
      });

      // 3. Direct Customer Rejected payment at t3 (zero synthetic ledger rows)
      const directRejected = await paymentRepo.save({
        paymentId: randomUUID(),
        idempotencyKey: `idem-${randomUUID()}`,
        paymentReference: `PAY-REJ-CUST-${randomUUID().slice(0, 8)}`,
        customerId: customer.userId,
        agentId: null,
        serviceId: service.serviceId,
        customerIdentifier: 'MTR-42',
        billAmount: '6000.00',
        serviceFee: '10.00',
        totalAmount: '6010.00',
        status: 'Rejected',
        failureReason: 'Daily limit exceeded',
        createdAt: t3,
      });

      // 4. Agent-initiated Rejected payment for the same customer -> attributed ONLY to Agent
      const agentRejected = await paymentRepo.save({
        paymentId: randomUUID(),
        idempotencyKey: `idem-${randomUUID()}`,
        paymentReference: `PAY-REJ-AGT-${randomUUID().slice(0, 8)}`,
        customerId: customer.userId,
        agentId: agent.userId,
        serviceId: service.serviceId,
        customerIdentifier: 'MTR-42',
        billAmount: '9000.00',
        serviceFee: '10.00',
        totalAmount: '9010.00',
        status: 'Rejected',
        failureReason: 'Velocity block triggered',
        createdAt: t3,
      });

      const customerToken = await loginAs(customer.email);
      const agentToken = await loginAs(agent.email);

      const page1 = await request(app.getHttpServer())
        .get('/wallets/me/transactions?page=1&pageSize=2')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(200);

      expect(page1.body.pagination).toEqual({
        page: 1,
        pageSize: 2,
        totalItems: 3,
        totalPages: 2,
        hasNextPage: true,
        hasPreviousPage: false,
      });
      expect(page1.body.items[0]).toMatchObject({
        recordType: 'RejectedPayment',
        entryId: null,
        triggerId: directRejected.paymentId,
        transactionType: 'Payment',
        ledgerAmount: null,
        billerName: biller.name,
        totalAmount: '6010.00',
        status: 'Rejected',
        failureReason: 'Daily limit exceeded',
        createdAt: t3.toISOString(),
      });
      expect(page1.body.items[1]).toMatchObject({
        recordType: 'LedgerEntry',
        triggerId: completedPay.paymentId,
        transactionType: 'Debit',
        ledgerAmount: '-200.00',
        billerName: biller.name,
        status: 'Completed',
      });

      const page2 = await request(app.getHttpServer())
        .get('/wallets/me/transactions?page=2&pageSize=2')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(200);

      expect(page2.body.items).toHaveLength(1);
      expect(page2.body.items[0]).toMatchObject({
        recordType: 'LedgerEntry',
        transactionType: 'TopUp',
        sourceType: 'SimulatedCard',
        ledgerAmount: '800.00',
      });

      // Verify zero synthetic ledger rows exist for rejected payments
      const customerLedgerRows = await db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.walletId, customerWalletId!));
      expect(customerLedgerRows).toHaveLength(2);

      // Verify Agent receives agent-initiated rejected payment (not direct customer ones)
      const agentHist = await request(app.getHttpServer())
        .get('/wallets/me/transactions')
        .set('Authorization', `Bearer ${agentToken}`)
        .expect(200);
      expect(agentHist.body.walletId).toBe(agentWalletId);
      expect(agentHist.body.items).toHaveLength(1);
      expect(agentHist.body.items[0].triggerId).toBe(agentRejected.paymentId);
    });

    it('rejects unbounded or non-positive pagination queries with 400 Bad Request instead of 500 and accepts MAX_WALLET_HISTORY_PAGE (200)', async () => {
      const { user: customer } = await seedUser({
        fullName: 'Pagination Bounds Customer',
      });
      const customerToken = await loginAs(customer.email);

      for (const invalidQuery of [
        'page=99999999999999999999',
        'page=9007199254740992',
        `page=${'9'.repeat(100)}`,
        'page=1000001',
        'page=1.5',
        'page=-1',
        'page=0',
        'pageSize=0',
        'pageSize=101',
        'pageSize=99999999999999999999',
      ]) {
        const res = await request(app.getHttpServer())
          .get(`/wallets/me/transactions?${invalidQuery}`)
          .set('Authorization', `Bearer ${customerToken}`);
        expect(res.status).toBe(400);
      }

      const maxPageRes = await request(app.getHttpServer())
        .get('/wallets/me/transactions?page=1000000&pageSize=100')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(200);

      expect(maxPageRes.body.items).toEqual([]);
      expect(maxPageRes.body.pagination).toEqual({
        page: 1_000_000,
        pageSize: 100,
        totalItems: 0,
        totalPages: 0,
        hasNextPage: false,
        hasPreviousPage: false,
      });
    });
  });

  describe('FR-4 Customer Simulated Card Top-Up — POST /wallets/topup/card', () => {
    it('credits Customer wallet on approved card, stores WalletTopUp + TopUp ledger + audit with cardLast4 only (zero PAN/CVV), and rejects invalid/unauthorized requests', async () => {
      const { user: customer, walletId } = await seedUser({
        fullName: 'Card TopUp Customer',
      });
      const { user: agent } = await seedUser({
        role: Role.Agent,
        verificationLevel: 'Verified',
      });
      const customerToken = await loginAs(customer.email);
      const agentToken = await loginAs(agent.email);

      // Auth / RBAC / DTO checks
      await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .send({
          amount: '100.00',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        })
        .expect(401);

      await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${agentToken}`)
        .send({
          amount: '100.00',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        })
        .expect(403);

      // Numeric JSON amount rejected -> 400
      await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          amount: 100,
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        })
        .expect(400);

      // Expired card -> 400 and zero wallet_topups rows created
      await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          amount: '100.00',
          cardNumber: '4242424242424242',
          expiryMonth: 1,
          expiryYear: 2020,
          cvv: '123',
        })
        .expect(400);

      // Approved card -> 201 Created
      const res = await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          amount: '500.5',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '789',
        })
        .expect(201);

      expect(res.body).toMatchObject({
        walletId,
        currency: 'EGP',
        sourceType: 'SimulatedCard',
        status: 'Completed',
        amount: '500.50',
        fee: '0.00',
        commission: '0.00',
        cardLast4: '4242',
        availableBalance: '500.50',
        heldBalance: '0.00',
      });
      expect(res.body.externalReference).toMatch(SIM_EXTERNAL_REF_PATTERN);
      expect(res.body.referenceCode).toMatch(TOPUP_REF_CODE_PATTERN);
      assertFieldAwareNoCardSecrets(res.body, {
        rawCardNumbers: ['4242424242424242'],
        cvv: '789',
        allowedTopLevelKeys: [
          'amount',
          'availableBalance',
          'cardLast4',
          'commission',
          'createdAt',
          'currency',
          'externalReference',
          'fee',
          'heldBalance',
          'referenceCode',
          'sourceType',
          'status',
          'topUpId',
          'walletId',
        ],
      });

      const [walletRow] = await db
        .select()
        .from(wallets)
        .where(eq(wallets.walletId, walletId!));
      expect(walletRow?.availableBalance).toBe('500.50');

      const topUpRows = await db
        .select()
        .from(walletTopups)
        .where(eq(walletTopups.walletId, walletId!));
      expect(topUpRows).toHaveLength(1);
      expect(topUpRows[0]?.status).toBe('Completed');
      assertFieldAwareNoCardSecrets(topUpRows[0], {
        rawCardNumbers: ['4242424242424242'],
        cvv: '789',
        allowedTopLevelKeys: [
          'amount',
          'createdAt',
          'externalReference',
          'sourceType',
          'status',
          'topupId',
          'walletId',
        ],
      });

      const ledgerRows = await db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.walletId, walletId!));
      expect(ledgerRows).toHaveLength(1);
      expect(ledgerRows[0]?.entryType).toBe('TopUp');
      expect(ledgerRows[0]?.amount).toBe('500.50');
      assertFieldAwareNoCardSecrets(ledgerRows[0], {
        rawCardNumbers: ['4242424242424242'],
        cvv: '789',
        allowedTopLevelKeys: [
          'amount',
          'createdAt',
          'entryId',
          'entryType',
          'referenceCode',
          'triggerId',
          'walletId',
        ],
      });

      const audits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, walletId!),
            eq(auditLogs.actionType, AUDIT_ACTION_TYPES.MoneyMovement),
          ),
        );
      expect(audits).toHaveLength(1);
      expect(audits[0]?.actorRole).toBe(Role.Customer);
      expect(audits[0]?.actorId).toBe(customer.userId);
      expect(audits[0]?.targetEntity).toBe(AUDIT_TARGET_ENTITIES.Wallet);
      expect(audits[0]?.reason).toBe('Customer simulated card wallet top-up');
      expect(audits[0]?.oldValue).toEqual({
        availableBalance: '0.00',
        heldBalance: '0.00',
      });
      expect(audits[0]?.newValue).toMatchObject({
        cardLast4: '4242',
        fee: '0.00',
        commission: '0.00',
      });
      assertFieldAwareNoCardSecrets(audits[0]?.oldValue, {
        rawCardNumbers: ['4242424242424242'],
        cvv: '789',
        allowedTopLevelKeys: ['availableBalance', 'heldBalance'],
      });
      assertFieldAwareNoCardSecrets(audits[0]?.newValue, {
        rawCardNumbers: ['4242424242424242'],
        cvv: '789',
        allowedTopLevelKeys: [
          'amount',
          'availableBalance',
          'cardLast4',
          'commission',
          'externalReference',
          'fee',
          'heldBalance',
          'referenceCode',
          'sourceType',
          'topUpId',
        ],
      });
      assertFieldAwareNoCardSecrets(audits[0], {
        rawCardNumbers: ['4242424242424242'],
        cvv: '789',
      });
    });

    it('commits Failed WalletTopUp durably on declined or unknown Luhn-valid cards before returning 422, with zero ledger entries and unchanged balance', async () => {
      const { user: customer, walletId } = await seedUser({});
      const customerToken = await loginAs(customer.email);
      const declinedCards = [
        '4000000000000002',
        '4000000000009995',
        '5500000000000004',
        '4532015112830366', // Unknown Luhn-valid card must decline
      ] as const;

      const declineBodies: unknown[] = [];
      for (const declinedCard of declinedCards) {
        const declineRes = await request(app.getHttpServer())
          .post('/wallets/topup/card')
          .set('Authorization', `Bearer ${customerToken}`)
          .send({
            amount: '200.00',
            cardNumber: declinedCard,
            expiryMonth: 12,
            expiryYear: 2028,
            cvv: '654',
          })
          .expect(422);
        declineBodies.push(declineRes.body);
      }

      for (const body of declineBodies) {
        assertFieldAwareNoCardSecrets(body, {
          rawCardNumbers: declinedCards,
          cvv: '654',
          allowedTopLevelKeys: ['code', 'error', 'message', 'statusCode'],
        });
      }

      const failedTopUps = await db
        .select()
        .from(walletTopups)
        .where(eq(walletTopups.walletId, walletId!));
      expect(failedTopUps).toHaveLength(4);
      expect(failedTopUps.every((t) => t.status === 'Failed')).toBe(true);
      for (const row of failedTopUps) {
        expect(row.externalReference).toMatch(/^SIM-DEC-[0-9A-F]{12}$/);
        assertFieldAwareNoCardSecrets(row, {
          rawCardNumbers: declinedCards,
          cvv: '654',
          allowedTopLevelKeys: [
            'amount',
            'createdAt',
            'externalReference',
            'sourceType',
            'status',
            'topupId',
            'walletId',
          ],
        });
      }

      const ledgerRows = await db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.walletId, walletId!));
      expect(ledgerRows).toHaveLength(0);

      const declinedAudits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, walletId!));
      expect(declinedAudits).toHaveLength(0);

      const bal = await ledgerRepo.computeBalances(walletId!);
      expect(bal).toEqual({ availableBalance: '0.00', heldBalance: '0.00' });
    });

    it('F-01 regression: UUIDs, timestamps, or opaque hex refs containing digits "789" or "654" do not trigger false failures while real card leaks fail', async () => {
      const { user: customer } = await seedUser(
        {
          userId: `a7890654-0789-4654-8789-${randomUUID().slice(24)}`,
        },
        false,
      );
      const wallet = await walletRepo.save({
        walletId: `b6540789-0654-4789-8654-${randomUUID().slice(24)}`,
        userId: customer.userId,
        currency: 'EGP',
        availableBalance: '0.00',
        heldBalance: '0.00',
      });
      const customerToken = await loginAs(customer.email);

      const approvedRes = await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          amount: '150.00',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '789',
        })
        .expect(201);

      // Confirm raw JSON legitimately contains '789' and '654' via walletId (which broke naive JSON.stringify assertions)
      expect(JSON.stringify(approvedRes.body)).toContain('789');
      expect(JSON.stringify(approvedRes.body)).toContain('654');

      assertFieldAwareNoCardSecrets(approvedRes.body, {
        rawCardNumbers: ['4242424242424242'],
        cvv: '789',
        allowedTopLevelKeys: [
          'amount',
          'availableBalance',
          'cardLast4',
          'commission',
          'createdAt',
          'currency',
          'externalReference',
          'fee',
          'heldBalance',
          'referenceCode',
          'sourceType',
          'status',
          'topUpId',
          'walletId',
        ],
      });

      const declinedRes = await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          amount: '75.00',
          cardNumber: '4000000000000002',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '654',
        })
        .expect(422);

      assertFieldAwareNoCardSecrets(declinedRes.body, {
        rawCardNumbers: ['4000000000000002'],
        cvv: '654',
        allowedTopLevelKeys: ['code', 'error', 'message', 'statusCode'],
      });

      const topUpRows = await db
        .select()
        .from(walletTopups)
        .where(eq(walletTopups.walletId, wallet.walletId));
      expect(topUpRows).toHaveLength(2);
      expect(JSON.stringify(topUpRows)).toContain('789');
      expect(JSON.stringify(topUpRows)).toContain('654');
      for (const row of topUpRows) {
        assertFieldAwareNoCardSecrets(row, {
          rawCardNumbers: ['4242424242424242', '4000000000000002'],
          cvv: row.status === 'Completed' ? '789' : '654',
        });
      }

      const auditRows = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, wallet.walletId));
      expect(auditRows).toHaveLength(1);
      expect(JSON.stringify(auditRows[0])).toContain('789');
      assertFieldAwareNoCardSecrets(auditRows[0], {
        rawCardNumbers: ['4242424242424242'],
        cvv: '789',
      });

      // Synthetic UUID + ISO timestamp + generated ref containing '789' and '654' must pass
      expect(() =>
        assertFieldAwareNoCardSecrets(
          {
            auditId: '11111789-2222-4654-8789-333333654444',
            actorId: customer.userId,
            targetId: wallet.walletId,
            externalReference: 'SIM-APR-A1789B654C12',
            referenceCode: 'TOP-CARD-789654ABCDEF',
            createdAt: '2026-12-16T12:34:56.789Z',
            newValue: {
              cardLast4: '4242',
            },
          },
          { rawCardNumbers: ['4242424242424242'], cvv: '789' },
        ),
      ).not.toThrow();

      // Negative control: leaked cardNumber, pan, cvv, or CVV in non-opaque field must fail
      expect(() =>
        assertFieldAwareNoCardSecrets(
          { cardNumber: '4242424242424242' },
          { rawCardNumbers: ['4242424242424242'], cvv: '789' },
        ),
      ).toThrow();
      expect(() =>
        assertFieldAwareNoCardSecrets(
          { newValue: { pan: '4242424242424242' } },
          { rawCardNumbers: ['4242424242424242'], cvv: '789' },
        ),
      ).toThrow();
      expect(() =>
        assertFieldAwareNoCardSecrets(
          { newValue: { cvv: '789' } },
          { rawCardNumbers: ['4242424242424242'], cvv: '789' },
        ),
      ).toThrow();
      expect(() =>
        assertFieldAwareNoCardSecrets(
          { reason: 'Card top-up with cvv 789' },
          { rawCardNumbers: ['4242424242424242'], cvv: '789' },
        ),
      ).toThrow();
    });

    it('rejects blocked Customer with 403 and rolls back entire card top-up when audit logging fails', async () => {
      const { user: customer, walletId } = await seedUser({});
      const customerToken = await loginAs(customer.email);

      // Rollback when audit fails
      vi.spyOn(AuditService.prototype, 'logAction').mockRejectedValueOnce(
        new Error('Simulated audit failure on card top-up'),
      );
      await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          amount: '300.00',
          cardNumber: '4111111111111111',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        })
        .expect(500);

      expect(
        await db
          .select()
          .from(walletTopups)
          .where(eq(walletTopups.walletId, walletId!)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(ledgerEntries)
          .where(eq(ledgerEntries.walletId, walletId!)),
      ).toHaveLength(0);

      // Manual block -> 403
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Block before card top-up' })
        .expect(200);

      await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          amount: '300.00',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        })
        .expect(403);
    });
  });

  describe('FR-4 Agent Cash Top-Up — POST /wallets/topup/agent-cash', () => {
    it('credits target Customer wallet with zero fee/commission, records Agent & Customer in audit, enforces 404/400/403, and rolls back on audit failure', async () => {
      const { user: agent } = await seedUser({
        role: Role.Agent,
        verificationLevel: 'Verified',
      });
      const { user: customer, walletId: customerWalletId } = await seedUser({});
      const agentToken = await loginAs(agent.email);
      const customerToken = await loginAs(customer.email);

      // Role checks (Customer/Admin/Unauth -> 401/403)
      await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .send({ targetUserId: customer.userId, amount: '150.00' })
        .expect(401);

      await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ targetUserId: customer.userId, amount: '150.00' })
        .expect(403);

      await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ targetUserId: customer.userId, amount: '150.00' })
        .expect(403);

      // Missing target -> 404
      await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${agentToken}`)
        .send({ targetUserId: randomUUID(), amount: '150.00' })
        .expect(404);

      // Non-Customer target (Agent or Admin) -> 400
      await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${agentToken}`)
        .send({ targetUserId: adminUser.userId, amount: '150.00' })
        .expect(400);

      // Audit failure rolls back Agent cash top-up atomically
      vi.spyOn(AuditService.prototype, 'logAction').mockRejectedValueOnce(
        new Error('Simulated audit failure on cash top-up'),
      );
      await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${agentToken}`)
        .send({ targetUserId: customer.userId, amount: '150.00' })
        .expect(500);

      expect(
        await db
          .select()
          .from(walletTopups)
          .where(eq(walletTopups.walletId, customerWalletId!)),
      ).toHaveLength(0);

      // Happy path Agent cash top-up -> 201 Created
      const res = await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${agentToken}`)
        .send({
          targetUserId: customer.userId,
          amount: '425.75',
          externalReference: 'KIOSK-TX-8891',
        })
        .expect(201);

      expect(res.body).toMatchObject({
        walletId: customerWalletId,
        customerId: customer.userId,
        agentId: agent.userId,
        currency: 'EGP',
        sourceType: 'AgentCash',
        status: 'Completed',
        amount: '425.75',
        fee: '0.00',
        commission: '0.00',
        externalReference: 'KIOSK-TX-8891',
        availableBalance: '425.75',
        heldBalance: '0.00',
      });

      const audits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, customerWalletId!),
            eq(auditLogs.actionType, AUDIT_ACTION_TYPES.MoneyMovement),
          ),
        );
      expect(audits).toHaveLength(1);
      expect(audits[0]?.actorRole).toBe(Role.Agent);
      expect(audits[0]?.actorId).toBe(agent.userId);
      expect(audits[0]?.newValue).toMatchObject({
        agentId: agent.userId,
        customerId: customer.userId,
        sourceType: 'AgentCash',
        fee: '0.00',
        commission: '0.00',
      });

      // Blocked Customer -> 403
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Block target customer' })
        .expect(200);
      await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${agentToken}`)
        .send({ targetUserId: customer.userId, amount: '50.00' })
        .expect(403);

      // Blocked Agent -> 403 (unblock customer first to prove Agent block causes 403)
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/unblock`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Unblock target customer' })
        .expect(200);
      await request(app.getHttpServer())
        .patch(`/users/${agent.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Block acting agent' })
        .expect(200);

      await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${agentToken}`)
        .send({ targetUserId: customer.userId, amount: '50.00' })
        .expect(403);
    });
  });

  describe('PostgreSQL Row-Locking & Concurrency Serialization (Block vs Top-Up)', () => {
    it('serializes Card Top-Up behind an uncommitted Support block lock in PostgreSQL and rejects with 403 after commit', async () => {
      const { user: customer, walletId } = await seedUser({});
      const customerToken = await loginAs(customer.email);

      let signalLockAcquired!: () => void;
      const lockAcquired = new Promise<void>((resolve) => {
        signalLockAcquired = resolve;
      });

      const lockHolderTx = db.transaction(async (tx) => {
        const locked = await userRepo.findForUpdate(customer.userId, tx);
        expect(locked).not.toBeNull();
        await userRepo.save(
          { ...locked!, isBlocked: true, blockedUntil: null },
          tx,
        );
        signalLockAcquired();
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      await lockAcquired;

      const cardTopUpPromise = request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          amount: '125.00',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        });

      const [, topUpRes] = await Promise.all([lockHolderTx, cardTopUpPromise]);
      expect(topUpRes.status).toBe(403);

      expect(
        await db
          .select()
          .from(walletTopups)
          .where(eq(walletTopups.walletId, walletId!)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(ledgerEntries)
          .where(eq(ledgerEntries.walletId, walletId!)),
      ).toHaveLength(0);
    });

    it('serializes Agent Cash Top-Up behind an uncommitted Support block on Customer in PostgreSQL and rejects with 403 after commit', async () => {
      const { user: agent } = await seedUser({
        role: Role.Agent,
        verificationLevel: 'Verified',
      });
      const { user: customer, walletId } = await seedUser({});
      const agentToken = await loginAs(agent.email);

      let signalLockAcquired!: () => void;
      const lockAcquired = new Promise<void>((resolve) => {
        signalLockAcquired = resolve;
      });

      const lockHolderTx = db.transaction(async (tx) => {
        const locked = await userRepo.findForUpdate(customer.userId, tx);
        await userRepo.save(
          { ...locked!, isBlocked: true, blockedUntil: null },
          tx,
        );
        signalLockAcquired();
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      await lockAcquired;

      const cashTopUpPromise = request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${agentToken}`)
        .send({
          targetUserId: customer.userId,
          amount: '200.00',
        });

      const [, cashRes] = await Promise.all([lockHolderTx, cashTopUpPromise]);
      expect(cashRes.status).toBe(403);

      expect(
        await db
          .select()
          .from(walletTopups)
          .where(eq(walletTopups.walletId, walletId!)),
      ).toHaveLength(0);
    });

    it('handles simultaneous Support block vs Card Top-Up and Agent Cash Top-Up without deadlocks and preserves ledger/balance consistency', async () => {
      const { user: customerA, walletId: walletA } = await seedUser({});
      const { user: customerB, walletId: walletB } = await seedUser({});
      const { user: agent } = await seedUser({
        role: Role.Agent,
        verificationLevel: 'Verified',
      });

      const tokenA = await loginAs(customerA.email);
      const agentToken = await loginAs(agent.email);

      const [blockA, cardRes] = await Promise.all([
        request(app.getHttpServer())
          .patch(`/users/${customerA.userId}/block`)
          .set('Authorization', `Bearer ${supportToken}`)
          .send({ reason: 'Concurrent block vs card top-up' }),
        request(app.getHttpServer())
          .post('/wallets/topup/card')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({
            amount: '400.00',
            cardNumber: '5555555555554444',
            expiryMonth: 12,
            expiryYear: 2028,
            cvv: '321',
          }),
      ]);

      expect(blockA.status).toBe(200);
      expect([201, 403]).toContain(cardRes.status);
      const expectedBalanceA = cardRes.status === 201 ? '400.00' : '0.00';
      expect((await ledgerRepo.computeBalances(walletA!)).availableBalance).toBe(
        expectedBalanceA,
      );

      const [blockB, cashRes] = await Promise.all([
        request(app.getHttpServer())
          .patch(`/users/${customerB.userId}/block`)
          .set('Authorization', `Bearer ${supportToken}`)
          .send({ reason: 'Concurrent block vs agent cash top-up' }),
        request(app.getHttpServer())
          .post('/wallets/topup/agent-cash')
          .set('Authorization', `Bearer ${agentToken}`)
          .send({
            targetUserId: customerB.userId,
            amount: '300.00',
          }),
      ]);

      expect(blockB.status).toBe(200);
      expect([201, 403]).toContain(cashRes.status);
      const expectedBalanceB = cashRes.status === 201 ? '300.00' : '0.00';
      expect((await ledgerRepo.computeBalances(walletB!)).availableBalance).toBe(
        expectedBalanceB,
      );
    });
  });
});
