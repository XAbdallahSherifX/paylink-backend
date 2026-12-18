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
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import type {
  AuditLog,
  LedgerEntry,
  Notification,
  Payment,
  PaymentAttempt,
  User,
  Wallet,
} from '../../../database/schema/index.js';
import { LedgerEntryRepository } from '../../accounts-wallet/repositories/ledger-entry.repository.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_REDACTED_PLACEHOLDER,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { AuditLogRepository } from '../../audit/repositories/audit-log.repository.js';
import { PaymentAttemptRepository } from '../repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../repositories/payment.repository.js';

const PAYMENT_ID = '00000000-0000-4000-8000-000000009201';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000003201';
const CUSTOMER_WALLET_ID = '00000000-0000-4000-8000-000000004201';
const SERVICE_ID = '00000000-0000-4000-8000-000000002201';
const SUPPORT_USER_ID = '00000000-0000-4000-8000-000000003299';
const CANONICAL_REFERENCE = 'PAY-20260415-0042';

const T0 = new Date('2026-04-15T10:00:00.000Z');
const T1 = new Date('2026-04-15T10:00:02.000Z');
const T2 = new Date('2026-04-15T10:00:12.000Z');
const T3 = new Date('2026-04-15T10:01:12.000Z');
const T4 = new Date('2026-04-15T10:01:13.000Z');

function createFixturePayment(): Payment {
  return {
    paymentId: PAYMENT_ID,
    idempotencyKey: 'idem-support-lookup-001',
    paymentReference: CANONICAL_REFERENCE,
    customerId: CUSTOMER_ID,
    agentId: null,
    serviceId: SERVICE_ID,
    customerIdentifier: 'MTR-1001',
    billAmount: '350.25',
    serviceFee: '2.50',
    totalAmount: '352.75',
    agentCommission: '0.00',
    status: 'Completed',
    failureReason: null,
    retryCount: 1,
    nextRetryAt: null,
    version: 4,
    createdAt: T0,
    updatedAt: T3,
  };
}

function createFixtureWallet(): Wallet {
  return {
    walletId: CUSTOMER_WALLET_ID,
    userId: CUSTOMER_ID,
    currency: 'EGP',
    availableBalance: '647.25',
    heldBalance: '0.00',
    updatedAt: T3,
  };
}

function createFixtureLedgerEntries(): LedgerEntry[] {
  return [
    {
      entryId: '00000000-0000-4000-8000-000000005201',
      walletId: CUSTOMER_WALLET_ID,
      triggerId: PAYMENT_ID,
      entryType: 'Hold',
      amount: '-352.75',
      referenceCode: CANONICAL_REFERENCE,
      createdAt: T1,
    },
    {
      entryId: '00000000-0000-4000-8000-000000005202',
      walletId: CUSTOMER_WALLET_ID,
      triggerId: PAYMENT_ID,
      entryType: 'Debit',
      amount: '-350.25',
      referenceCode: CANONICAL_REFERENCE,
      createdAt: T3,
    },
    {
      entryId: '00000000-0000-4000-8000-000000005203',
      walletId: CUSTOMER_WALLET_ID,
      triggerId: PAYMENT_ID,
      entryType: 'Fee',
      amount: '-2.50',
      referenceCode: CANONICAL_REFERENCE,
      createdAt: T3,
    },
  ];
}

function createFixtureAttempts(): PaymentAttempt[] {
  return [
    {
      attemptId: '00000000-0000-4000-8000-000000006201',
      paymentId: PAYMENT_ID,
      attemptNumber: 0,
      requestPayloadHash: `PaymentRequest:${'a'.repeat(64)}`,
      billerTransactionId: null,
      outcome: 'Timeout',
      errorCode: 'ETIMEDOUT',
      attemptedAt: T2,
    },
    {
      attemptId: '00000000-0000-4000-8000-000000006202',
      paymentId: PAYMENT_ID,
      attemptNumber: 1,
      requestPayloadHash: `ReQuery:1:${'b'.repeat(64)}`,
      billerTransactionId: 'ELC-TXN-8842',
      outcome: 'Confirmed',
      errorCode: null,
      attemptedAt: T3,
    },
  ];
}

function createFixtureNotifications(): Notification[] {
  return [
    {
      notificationId: '00000000-0000-4000-8000-000000007201',
      paymentId: PAYMENT_ID,
      paymentReference: CANONICAL_REFERENCE,
      userId: CUSTOMER_ID,
      outcome: 'Completed',
      channel: 'Push',
      recipientAddress: 'push-token-device-1',
      messageBody: 'Your payment PAY-20260415-0042 was completed.',
      status: 'Delivered',
      retryCount: 0,
      lastError: null,
      nextRetryAt: null,
      deliveredAt: T4,
      createdAt: T4,
    },
    {
      notificationId: '00000000-0000-4000-8000-000000007202',
      paymentId: PAYMENT_ID,
      paymentReference: CANONICAL_REFERENCE,
      userId: CUSTOMER_ID,
      outcome: 'Completed',
      channel: 'SMS',
      recipientAddress: '+201001234567',
      messageBody: 'Receipt for PAY-20260415-0042: 352.75 EGP.',
      status: 'Undelivered',
      retryCount: 2,
      lastError: 'SMS gateway timeout',
      nextRetryAt: null,
      deliveredAt: null,
      createdAt: new Date(T4.getTime() + 1_000),
    },
  ];
}

/**
 * Intentionally returned DESC (matching AuditLogRepository.findByTarget) and
 * containing raw secret-like fields so the lookup endpoint must sort ASC and
 * redact all sensitive keys before returning to Support.
 */
function createFixtureAuditLogsDescending(): AuditLog[] {
  return [
    {
      auditId: '00000000-0000-4000-8000-000000008202',
      actorRole: AUDIT_ACTOR_ROLES.System,
      actorId: null,
      actionType: 'PaymentCompleted',
      targetEntity: AUDIT_TARGET_ENTITIES.Payment,
      targetId: PAYMENT_ID,
      oldValue: {
        status: 'Unknown',
        authorization: 'Bearer super-secret-jwt-token',
      },
      newValue: {
        status: 'Completed',
        apiKey: 'elc-live-api-key-99999',
        hmacSecret: 'topupnet-hmac-signing-secret',
        passwordHash: '$argon2id$v=19$m=65536$leaked-hash',
      },
      reason: 'Confirmed via ReQuery attempt #1',
      createdAt: T3,
    },
    {
      auditId: '00000000-0000-4000-8000-000000008201',
      actorRole: AUDIT_ACTOR_ROLES.System,
      actorId: null,
      actionType: 'PaymentTimeoutUnknown',
      targetEntity: AUDIT_TARGET_ENTITIES.Payment,
      targetId: PAYMENT_ID,
      oldValue: { status: 'SentToBiller' },
      newValue: {
        status: 'Unknown',
        webhookSecret: 'raw-webhook-secret-xyz',
      },
      reason: 'Biller timed out after 10000ms',
      createdAt: T2,
    },
  ];
}

describe('GET /support/payments/:reference (FR-20 — Support Payment Lookup)', () => {
  let app: INestApplication;
  let supportToken: string;
  let customerToken: string;
  let agentToken: string;
  let adminToken: string;

  let fixtureNotifications: Notification[];

  const paymentRepository = {
    findByReference: vi.fn(),
  };

  const paymentAttemptRepository = {
    findByPaymentId: vi.fn(),
  };

  const walletRepository = {
    findByUserId: vi.fn(),
  };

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

  const ledgerEntryRepository = {
    findByWalletAndTrigger: vi.fn(),
  };

  const auditLogRepository = {
    findByTarget: vi.fn(),
    append: vi.fn(),
  };

  const auditService = {
    logAction: vi.fn(),
  };

  // Supports Drizzle query chain for `notifications` lookup without touching NotificationsModule
  const mockDrizzle = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          orderBy: vi.fn(async () => fixtureNotifications),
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
      .overrideProvider(PaymentRepository)
      .useValue(paymentRepository)
      .overrideProvider(PaymentAttemptRepository)
      .useValue(paymentAttemptRepository)
      .overrideProvider(WalletRepository)
      .useValue(walletRepository)
      .overrideProvider(UserRepository)
      .useValue({
        findById: vi.fn(async (id: string) => testUsers.get(id) ?? null),
      })
      .overrideProvider(LedgerEntryRepository)
      .useValue(ledgerEntryRepository)
      .overrideProvider(AuditLogRepository)
      .useValue(auditLogRepository)
      .overrideProvider(AuditService)
      .useValue(auditService)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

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

    supportToken = sign(SUPPORT_USER_ID, Role.Support);
    customerToken = sign(CUSTOMER_ID, Role.Customer);
    agentToken = sign(randomUUID(), Role.Agent);
    adminToken = sign(randomUUID(), Role.Admin);
  });

  beforeEach(() => {
    fixtureNotifications = createFixtureNotifications();
    paymentRepository.findByReference.mockReset();
    paymentAttemptRepository.findByPaymentId.mockReset();
    walletRepository.findByUserId.mockReset();
    ledgerEntryRepository.findByWalletAndTrigger.mockReset();
    auditLogRepository.findByTarget.mockReset();
    auditService.logAction.mockReset();

    paymentRepository.findByReference.mockImplementation(
      async (ref: string) => {
        if (ref.trim().toUpperCase() === CANONICAL_REFERENCE) {
          return createFixturePayment();
        }
        return null;
      },
    );
    paymentAttemptRepository.findByPaymentId.mockResolvedValue(
      createFixtureAttempts(),
    );
    walletRepository.findByUserId.mockResolvedValue(createFixtureWallet());
    ledgerEntryRepository.findByWalletAndTrigger.mockResolvedValue(
      createFixtureLedgerEntries(),
    );
    auditLogRepository.findByTarget.mockResolvedValue(
      createFixtureAuditLogsDescending(),
    );
    auditService.logAction.mockResolvedValue({});
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  describe('1. Authentication & Support-only RBAC', () => {
    it('returns 401 Unauthorized when unauthenticated', async () => {
      await request(app.getHttpServer())
        .get(`/support/payments/${CANONICAL_REFERENCE}`)
        .expect(401);

      expect(paymentRepository.findByReference).not.toHaveBeenCalled();
      expect(auditService.logAction).not.toHaveBeenCalled();
    });

    it('returns 403 Forbidden for Customer, Agent, and Admin roles', async () => {
      const http = app.getHttpServer();

      for (const token of [customerToken, agentToken, adminToken]) {
        await request(http)
          .get(`/support/payments/${CANONICAL_REFERENCE}`)
          .set(bearer(token))
          .expect(403);
      }

      expect(paymentRepository.findByReference).not.toHaveBeenCalled();
      expect(auditService.logAction).not.toHaveBeenCalled();
    });
  });

  describe('2. Exact PayLink reference validation (400 & 404)', () => {
    it.each([
      ['blank whitespace', '%20%20%20'],
      ['symbols only', '%23%23%23'],
      ['wildcard pattern', 'PAY-202604*'],
      ['partial reference', 'PAY-20260415'],
      ['invalid calendar date', 'PAY-20261399-0001'],
      ['wallet top-up reference', 'TOP-CARD-0001'],
      ['external biller reference', 'ELC-999999'],
      ['too many sequence digits', 'PAY-20260415-12345'],
    ])(
      'returns 400 Bad Request for malformed reference (%s)',
      async (_label, rawSegment) => {
        await request(app.getHttpServer())
          .get(`/support/payments/${rawSegment}`)
          .set(bearer(supportToken))
          .expect(400);

        expect(paymentRepository.findByReference).not.toHaveBeenCalled();
        expect(auditService.logAction).not.toHaveBeenCalled();
      },
    );

    it('returns 404 Not Found when a valid-format reference does not exist in PaymentRepository', async () => {
      const missingRef = 'PAY-20260415-9999';

      await request(app.getHttpServer())
        .get(`/support/payments/${missingRef}`)
        .set(bearer(supportToken))
        .expect(404);

      expect(paymentRepository.findByReference).toHaveBeenCalledWith(
        missingRef,
      );
      expect(auditService.logAction).not.toHaveBeenCalled();
    });
  });

  describe('3. Complete chronological lookup, redaction, and audit logging (200 OK)', () => {
    it('accepts trimmed case-insensitive PAY-YYYYMMDD-NNNN and returns full chronological lifecycle history including raw biller error codes', async () => {
      const res = await request(app.getHttpServer())
        .get('/support/payments/%20%20pay-20260415-0042%20%20')
        .set(bearer(supportToken))
        .expect(200);

      expect(paymentRepository.findByReference).toHaveBeenCalledWith(
        CANONICAL_REFERENCE,
      );

      // Payment summary with exact 2-decimal EGP amounts
      expect(res.body.payment).toEqual({
        paymentId: PAYMENT_ID,
        paymentReference: CANONICAL_REFERENCE,
        customerId: CUSTOMER_ID,
        agentId: null,
        serviceId: SERVICE_ID,
        customerIdentifier: 'MTR-1001',
        billAmount: '350.25',
        serviceFee: '2.50',
        agentCommission: '0.00',
        totalAmount: '352.75',
        status: 'Completed',
        failureReason: null,
        retryCount: 1,
        nextRetryAt: null,
        createdAt: T0.toISOString(),
        updatedAt: T3.toISOString(),
      });

      // State timeline sorted chronologically ascending (oldest first)
      expect(res.body.stateTimeline).toHaveLength(2);
      expect(res.body.stateTimeline[0].auditId).toBe(
        '00000000-0000-4000-8000-000000008201',
      );
      expect(res.body.stateTimeline[1].auditId).toBe(
        '00000000-0000-4000-8000-000000008202',
      );
      expect(
        new Date(res.body.stateTimeline[0].createdAt).getTime(),
      ).toBeLessThanOrEqual(
        new Date(res.body.stateTimeline[1].createdAt).getTime(),
      );

      // Chronological ledger entries
      expect(res.body.ledgerEntries).toEqual([
        {
          entryId: '00000000-0000-4000-8000-000000005201',
          walletId: CUSTOMER_WALLET_ID,
          entryType: 'Hold',
          amount: '-352.75',
          referenceCode: CANONICAL_REFERENCE,
          createdAt: T1.toISOString(),
        },
        {
          entryId: '00000000-0000-4000-8000-000000005202',
          walletId: CUSTOMER_WALLET_ID,
          entryType: 'Debit',
          amount: '-350.25',
          referenceCode: CANONICAL_REFERENCE,
          createdAt: T3.toISOString(),
        },
        {
          entryId: '00000000-0000-4000-8000-000000005203',
          walletId: CUSTOMER_WALLET_ID,
          entryType: 'Fee',
          amount: '-2.50',
          referenceCode: CANONICAL_REFERENCE,
          createdAt: T3.toISOString(),
        },
      ]);

      // Chronological biller attempts preserving raw error codes for Support diagnostics
      expect(res.body.billerAttempts).toEqual([
        {
          attemptId: '00000000-0000-4000-8000-000000006201',
          attemptNumber: 0,
          billerTransactionId: null,
          outcome: 'Timeout',
          errorCode: 'ETIMEDOUT',
          attemptedAt: T2.toISOString(),
        },
        {
          attemptId: '00000000-0000-4000-8000-000000006202',
          attemptNumber: 1,
          billerTransactionId: 'ELC-TXN-8842',
          outcome: 'Confirmed',
          errorCode: null,
          attemptedAt: T3.toISOString(),
        },
      ]);

      // Chronological notification delivery statuses
      expect(res.body.notifications).toEqual([
        {
          notificationId: '00000000-0000-4000-8000-000000007201',
          channel: 'Push',
          recipientAddress: 'push-token-device-1',
          status: 'Delivered',
          retryCount: 0,
          createdAt: T4.toISOString(),
        },
        {
          notificationId: '00000000-0000-4000-8000-000000007202',
          channel: 'SMS',
          recipientAddress: '+201001234567',
          status: 'Undelivered',
          retryCount: 2,
          createdAt: new Date(T4.getTime() + 1_000).toISOString(),
        },
      ]);
    });

    it('redacts credentials, secrets, API keys, HMAC secrets, and auth tokens from the lookup response', async () => {
      const res = await request(app.getHttpServer())
        .get(`/support/payments/${CANONICAL_REFERENCE}`)
        .set(bearer(supportToken))
        .expect(200);

      const serializedBody = JSON.stringify(res.body);
      expect(serializedBody).not.toContain('super-secret-jwt-token');
      expect(serializedBody).not.toContain('elc-live-api-key-99999');
      expect(serializedBody).not.toContain('topupnet-hmac-signing-secret');
      expect(serializedBody).not.toContain('leaked-hash');
      expect(serializedBody).not.toContain('raw-webhook-secret-xyz');

      expect(res.body.stateTimeline[0].newValue.webhookSecret).toBe(
        AUDIT_REDACTED_PLACEHOLDER,
      );
      expect(res.body.stateTimeline[1].oldValue.authorization).toBe(
        AUDIT_REDACTED_PLACEHOLDER,
      );
      expect(res.body.stateTimeline[1].newValue.apiKey).toBe(
        AUDIT_REDACTED_PLACEHOLDER,
      );
      expect(res.body.stateTimeline[1].newValue.hmacSecret).toBe(
        AUDIT_REDACTED_PLACEHOLDER,
      );
      expect(res.body.stateTimeline[1].newValue.passwordHash).toBe(
        AUDIT_REDACTED_PLACEHOLDER,
      );
    });

    it('logs the Support lookup via AuditService.logAction with Support actor and SupportLookup action type', async () => {
      await request(app.getHttpServer())
        .get(`/support/payments/${CANONICAL_REFERENCE}`)
        .set(bearer(supportToken))
        .expect(200);

      expect(auditService.logAction).toHaveBeenCalledTimes(1);
      expect(auditService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.Support,
          actorId: SUPPORT_USER_ID,
          actionType: AUDIT_ACTION_TYPES.SupportLookup,
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: PAYMENT_ID,
        }),
      );
    });
  });
});
