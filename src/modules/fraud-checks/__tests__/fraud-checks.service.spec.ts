import { getDrizzleToken } from '@nestjs/drizzle';
import type { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import { addMoney } from '../../../common/utils/money.util.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  Payment,
  PaymentStatus,
  User,
} from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { AccountLimitsService } from '../../accounts-wallet/utils/account-limits.util.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import {
  FraudConfigService,
  SINGLE_PAYMENT_MAX_ENV_KEY,
  SINGLE_PAYMENT_MIN_ENV_KEY,
  VELOCITY_BLOCK_MINUTES_ENV_KEY,
  VELOCITY_MAX_REQUESTS_ENV_KEY,
  VELOCITY_WINDOW_SECONDS_ENV_KEY,
  validateSinglePaymentLimitsConfig,
  validateVelocityPolicyConfig,
} from '../config/fraud-limits.config.js';
import { FraudChecksModule } from '../fraud-checks.module.js';
import { FraudChecksService } from '../fraud-checks.service.js';
import { BlockedAccountRule } from '../rules/blocked-account.rule.js';
import {
  DailyLimitRule,
  toCairoCalendarDate,
} from '../rules/daily-limit.rule.js';
import { SingleLimitRule } from '../rules/single-limit.rule.js';
import { VelocityRule } from '../rules/velocity.rule.js';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    userId: '00000000-0000-4000-8000-000000000001',
    fullName: 'Sara Ahmed',
    phoneNumber: '+201001234567',
    email: 'sara@example.com',
    passwordHash: 'argon2-hash',
    role: Role.Customer,
    verificationLevel: 'Basic',
    isBlocked: false,
    blockedUntil: null,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  };
}

function makeExistingPayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: '00000000-0000-4000-8000-000000000501',
    idempotencyKey: 'idem-existing-5',
    paymentReference: 'PAY-20261217-0005',
    customerId: '00000000-0000-4000-8000-000000000001',
    agentId: null,
    serviceId: '00000000-0000-4000-8000-000000000301',
    customerIdentifier: 'MTR-1001',
    billAmount: '100.00',
    serviceFee: '2.50',
    totalAmount: '102.50',
    agentCommission: '0.00',
    status: 'Completed',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 1,
    createdAt: new Date('2026-12-17T12:00:30.000Z'),
    updatedAt: new Date('2026-12-17T12:00:30.000Z'),
    ...overrides,
  };
}

describe('FraudChecksService & Fraud Rule Chain (FR-18 & FR-19)', () => {
  const fixedNow = new Date('2026-12-17T12:00:50.000Z');
  const mockTx = { __tx: true } as unknown as DrizzleTx;

  let paymentRepository: {
    sumDailyAmount: ReturnType<typeof vi.fn>;
    countRecentAttempts: ReturnType<typeof vi.fn>;
    findByIdempotencyKey: ReturnType<typeof vi.fn>;
  };
  let userRepository: {
    findById: ReturnType<typeof vi.fn>;
    findForUpdate: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
  };
  let auditService: {
    logAction: ReturnType<typeof vi.fn>;
  };
  let mockDb: {
    transaction: ReturnType<typeof vi.fn>;
  };
  let service: FraudChecksService;

  beforeEach(() => {
    paymentRepository = {
      sumDailyAmount: vi.fn().mockResolvedValue('0.00'),
      countRecentAttempts: vi.fn().mockResolvedValue(0),
      findByIdempotencyKey: vi.fn().mockResolvedValue(null),
    };

    userRepository = {
      findById: vi.fn(),
      findForUpdate: vi.fn(),
      save: vi
        .fn()
        .mockImplementation((user: User) => Promise.resolve({ ...user })),
    };

    auditService = {
      logAction: vi.fn().mockResolvedValue({}),
    };

    mockDb = {
      transaction: vi.fn(async (cb: (tx: DrizzleTx) => Promise<unknown>) =>
        cb(mockTx),
      ),
    };

    const fraudConfig = new FraudConfigService();
    const accountLimits = new AccountLimitsService();

    service = new FraudChecksService(
      new BlockedAccountRule(),
      new SingleLimitRule(fraudConfig),
      new DailyLimitRule(
        paymentRepository as unknown as PaymentRepository,
        accountLimits,
      ),
      new VelocityRule(
        mockDb as unknown as DrizzleDb,
        paymentRepository as unknown as PaymentRepository,
        userRepository as unknown as UserRepository,
        auditService as unknown as AuditService,
        fraudConfig,
      ),
    );
  });

  describe('BlockedAccountRule', () => {
    it('rejects manually blocked accounts (isBlocked=true, blockedUntil=null) before querying limits or velocity', async () => {
      const blockedUser = makeUser({ isBlocked: true, blockedUntil: null });

      const result = await service.validatePayment({
        user: blockedUser,
        billAmount: '350.00',
        now: fixedNow,
        tx: mockTx,
      });

      expect(result.passed).toBe(false);
      if (!result.passed) {
        expect(result.code).toBe('ACCOUNT_BLOCKED');
        expect(result.ruleName).toBe('BlockedAccountRule');
        expect(result.blockedUntil).toBeNull();
        expect(result.reason).toMatch(/blocked/i);
      }
      expect(paymentRepository.sumDailyAmount).not.toHaveBeenCalled();
      expect(paymentRepository.countRecentAttempts).not.toHaveBeenCalled();
    });

    it('rejects accounts with active future velocity block (blockedUntil > now) and includes expiry time', async () => {
      const futureBlock = new Date('2026-12-17T12:10:50.000Z');
      const blockedUser = makeUser({
        isBlocked: true,
        blockedUntil: futureBlock,
      });

      const result = await service.validatePayment({
        user: blockedUser,
        billAmount: '350.00',
        now: fixedNow,
        tx: mockTx,
      });

      expect(result.passed).toBe(false);
      if (!result.passed) {
        expect(result.code).toBe('ACCOUNT_BLOCKED');
        expect(result.ruleName).toBe('BlockedAccountRule');
        expect(result.blockedUntil).toEqual(futureBlock);
        expect(result.reason).toContain(futureBlock.toISOString());
      }
    });

    it('automatically treats expired velocity blocks (blockedUntil <= now) as unblocked', async () => {
      const expiredAtExactNow = makeUser({
        isBlocked: true,
        blockedUntil: fixedNow,
      });
      const expiredInPast = makeUser({
        isBlocked: true,
        blockedUntil: new Date('2026-12-17T11:55:00.000Z'),
      });

      for (const user of [expiredAtExactNow, expiredInPast]) {
        const result = await service.validatePayment({
          user,
          billAmount: '100.00',
          now: fixedNow,
          tx: mockTx,
        });

        expect(result.passed).toBe(true);
      }
    });
  });

  describe('SingleLimitRule', () => {
    it('accepts exact 5.00 EGP minimum and 10,000.00 EGP maximum boundaries', async () => {
      const verifiedUser = makeUser({ verificationLevel: 'Verified' });

      const minResult = await service.validatePayment({
        user: verifiedUser,
        billAmount: '5.00',
        now: fixedNow,
        tx: mockTx,
      });
      const maxResult = await service.validatePayment({
        user: verifiedUser,
        billAmount: '10000.00',
        now: fixedNow,
        tx: mockTx,
      });

      expect(minResult.passed).toBe(true);
      expect(maxResult.passed).toBe(true);
    });

    it.each([
      {
        amount: '4.99',
        expectedMatch: /minimum single-payment limit of 5\.00/i,
      },
      {
        amount: '10000.01',
        expectedMatch: /maximum single-payment limit of 10000\.00/i,
      },
      { amount: '0.00', expectedMatch: /greater than 0\.00/i },
      { amount: '-10.00', expectedMatch: /non-negative/i },
      { amount: '10.555', expectedMatch: /two decimal places/i },
    ])(
      'rejects out-of-bounds or malformed billAmount $amount before querying daily spending limits',
      async ({ amount, expectedMatch }) => {
        const result = await service.validatePayment({
          user: makeUser({ verificationLevel: 'Verified' }),
          billAmount: amount,
          now: fixedNow,
          tx: mockTx,
        });

        expect(result.passed).toBe(false);
        if (!result.passed) {
          expect(result.code).toBe('SINGLE_LIMIT_EXCEEDED');
          expect(result.ruleName).toBe('SingleLimitRule');
          expect(result.reason).toMatch(expectedMatch);
        }
        expect(paymentRepository.sumDailyAmount).not.toHaveBeenCalled();
      },
    );

    it('intersects optional service-specific bounds with platform single-payment bounds', async () => {
      const user = makeUser({ verificationLevel: 'Verified' });

      const belowServiceMin = await service.validatePayment({
        user,
        billAmount: '19.99',
        serviceLimits: { minAmount: '20.00', maxAmount: '500.00' },
        now: fixedNow,
        tx: mockTx,
      });
      expect(belowServiceMin.passed).toBe(false);
      if (!belowServiceMin.passed) {
        expect(belowServiceMin.code).toBe('SINGLE_LIMIT_EXCEEDED');
        expect(belowServiceMin.reason).toContain('20.00 EGP');
      }

      const aboveServiceMax = await service.validatePayment({
        user,
        billAmount: '500.01',
        serviceLimits: { minAmount: '20.00', maxAmount: '500.00' },
        now: fixedNow,
        tx: mockTx,
      });
      expect(aboveServiceMax.passed).toBe(false);
      if (!aboveServiceMax.passed) {
        expect(aboveServiceMax.code).toBe('SINGLE_LIMIT_EXCEEDED');
        expect(aboveServiceMax.reason).toContain('500.00 EGP');
      }

      // Platform bounds remain enforced even if service bounds are wider
      const belowPlatformMin = await service.validatePayment({
        user,
        billAmount: '4.00',
        serviceLimits: { minAmount: '1.00', maxAmount: '20000.00' },
        now: fixedNow,
        tx: mockTx,
      });
      expect(belowPlatformMin.passed).toBe(false);
      if (!belowPlatformMin.passed) {
        expect(belowPlatformMin.reason).toContain('5.00 EGP');
      }
    });
  });

  describe('DailyLimitRule (Africa/Cairo calendar day)', () => {
    it('computes Africa/Cairo calendar date across UTC midnight boundaries', () => {
      // Winter in Egypt is UTC+2: 21:59:59Z is still Dec 17 23:59:59 in Cairo
      expect(toCairoCalendarDate(new Date('2026-12-17T21:59:59.000Z'))).toBe(
        '2026-12-17',
      );
      // 22:00:00Z is Dec 18 00:00:00 in Cairo
      expect(toCairoCalendarDate(new Date('2026-12-17T22:00:00.000Z'))).toBe(
        '2026-12-18',
      );
    });

    it('rejects Basic customer exceeding 5,000.00 EGP (4,800.00 + 300.00) and allows exact 5,000.00 EGP', async () => {
      const basicUser = makeUser({ verificationLevel: 'Basic' });
      paymentRepository.sumDailyAmount.mockResolvedValue('4800.00');

      const over = await service.validatePayment({
        user: basicUser,
        billAmount: '300.00',
        now: new Date('2026-12-17T22:30:00.000Z'),
        tx: mockTx,
      });

      expect(paymentRepository.sumDailyAmount).toHaveBeenCalledWith(
        basicUser.userId,
        '2026-12-18',
        mockTx,
      );
      expect(over.passed).toBe(false);
      if (!over.passed) {
        expect(over.code).toBe('DAILY_LIMIT_EXCEEDED');
        expect(over.ruleName).toBe('DailyLimitRule');
        expect(over.reason).toContain('5000.00 EGP');
      }

      const exact = await service.validatePayment({
        user: basicUser,
        billAmount: '200.00',
        now: new Date('2026-12-17T22:30:00.000Z'),
        tx: mockTx,
      });
      expect(exact.passed).toBe(true);
    });

    it('enforces 30,000.00 EGP daily limit for Verified customers and Agents using exact decimal arithmetic', async () => {
      const verifiedUser = makeUser({ verificationLevel: 'Verified' });
      const agentUser = makeUser({
        role: Role.Agent,
        verificationLevel: 'Basic',
      });

      paymentRepository.sumDailyAmount.mockResolvedValue('6000.00');
      expect(
        (
          await service.validatePayment({
            user: verifiedUser,
            billAmount: '4000.00',
            now: fixedNow,
            tx: mockTx,
          })
        ).passed,
      ).toBe(true);

      paymentRepository.sumDailyAmount.mockResolvedValue('25000.00');
      for (const actor of [verifiedUser, agentUser]) {
        const exactMax = await service.validatePayment({
          user: actor,
          billAmount: '5000.00',
          now: fixedNow,
          tx: mockTx,
        });
        expect(exactMax.passed).toBe(true);

        const pennyOver = await service.validatePayment({
          user: actor,
          billAmount: '5000.01',
          now: fixedNow,
          tx: mockTx,
        });
        expect(pennyOver.passed).toBe(false);
        if (!pennyOver.passed) {
          expect(pennyOver.code).toBe('DAILY_LIMIT_EXCEEDED');
          expect(pennyOver.reason).toContain('30000.00 EGP');
        }
      }
    });
  });

  describe('VelocityRule (rolling 60s window & 10-minute automated block)', () => {
    it('allows up to 5 distinct requests within 60 seconds without blocking or auditing', async () => {
      const user = makeUser();
      paymentRepository.countRecentAttempts.mockResolvedValue(4);

      const fifthNewRequest = await service.validatePayment({
        user,
        billAmount: '100.00',
        idempotencyKey: 'idem-5',
        now: fixedNow,
        tx: mockTx,
      });

      expect(fifthNewRequest.passed).toBe(true);
      expect(paymentRepository.countRecentAttempts).toHaveBeenCalledWith(
        user.userId,
        new Date('2026-12-17T11:59:50.000Z'),
        mockTx,
      );
      expect(userRepository.save).not.toHaveBeenCalled();
      expect(auditService.logAction).not.toHaveBeenCalled();
    });

    it('deduplicates idempotent retries sharing an existing idempotencyKey so the 5th payment retry does not trigger block', async () => {
      const user = makeUser();
      paymentRepository.countRecentAttempts.mockResolvedValue(5);
      paymentRepository.findByIdempotencyKey.mockResolvedValue(
        makeExistingPayment({
          customerId: user.userId,
          idempotencyKey: 'idem-5',
        }),
      );

      const retryResult = await service.validatePayment({
        user,
        billAmount: '100.00',
        idempotencyKey: 'idem-5',
        now: fixedNow,
        tx: mockTx,
      });

      expect(retryResult.passed).toBe(true);
      expect(userRepository.save).not.toHaveBeenCalled();
      expect(auditService.logAction).not.toHaveBeenCalled();
    });

    it('blocks account for 10 minutes, writes System AccountBlock audit log, and rejects on 6th distinct request', async () => {
      const user = makeUser();
      const expectedBlockedUntil = new Date('2026-12-17T12:10:50.000Z');
      paymentRepository.countRecentAttempts.mockResolvedValue(5);
      paymentRepository.findByIdempotencyKey.mockResolvedValue(null);
      userRepository.findForUpdate.mockResolvedValue(user);

      const result = await service.validatePayment({
        user,
        billAmount: '100.00',
        idempotencyKey: 'idem-6',
        now: fixedNow,
        tx: mockTx,
      });

      expect(result.passed).toBe(false);
      if (!result.passed) {
        expect(result.code).toBe('VELOCITY_LIMIT_EXCEEDED');
        expect(result.ruleName).toBe('VelocityRule');
        expect(result.blockedUntil).toEqual(expectedBlockedUntil);
        expect(result.user.isBlocked).toBe(true);
        expect(result.user.blockedUntil).toEqual(expectedBlockedUntil);
      }

      // Does not mutate caller's input object in place
      expect(user.isBlocked).toBe(false);
      expect(user.blockedUntil).toBeNull();

      expect(userRepository.findForUpdate).toHaveBeenCalledWith(
        user.userId,
        mockTx,
      );
      expect(userRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: user.userId,
          isBlocked: true,
          blockedUntil: expectedBlockedUntil,
        }),
        mockTx,
      );
      expect(auditService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          actionType: AUDIT_ACTION_TYPES.AccountBlock,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: user.userId,
          newValue: expect.objectContaining({
            isBlocked: true,
            blockedUntil: expectedBlockedUntil.toISOString(),
            blockStatus: 'VelocityBlocked',
            distinctRequestCount: 6,
          }),
        }),
        mockTx,
      );
    });

    it('supports callers that already persisted the 6th Initiated payment (currentPaymentPersisted=true)', async () => {
      const user = makeUser();
      const expectedBlockedUntil = new Date('2026-12-17T12:10:50.000Z');
      paymentRepository.countRecentAttempts.mockResolvedValue(6);
      userRepository.findForUpdate.mockResolvedValue(user);

      const result = await service.validatePayment({
        user,
        billAmount: '100.00',
        currentPaymentPersisted: true,
        now: fixedNow,
      });

      expect(result.passed).toBe(false);
      if (!result.passed) {
        expect(result.code).toBe('VELOCITY_LIMIT_EXCEEDED');
        expect(result.blockedUntil).toEqual(expectedBlockedUntil);
      }
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      expect(userRepository.findForUpdate).toHaveBeenCalledWith(
        user.userId,
        mockTx,
      );
      expect(auditService.logAction).toHaveBeenCalledTimes(1);
    });

    it('does not overwrite a concurrent manual Support block (blockedUntil=null) inside the lock', async () => {
      const staleUser = makeUser({ isBlocked: false, blockedUntil: null });
      const manuallyBlockedInDb = makeUser({
        isBlocked: true,
        blockedUntil: null,
      });

      paymentRepository.countRecentAttempts.mockResolvedValue(5);
      userRepository.findForUpdate.mockResolvedValue(manuallyBlockedInDb);

      const result = await service.validatePayment({
        user: staleUser,
        billAmount: '100.00',
        idempotencyKey: 'idem-6',
        now: fixedNow,
        tx: mockTx,
      });

      expect(result.passed).toBe(false);
      if (!result.passed) {
        expect(result.code).toBe('ACCOUNT_BLOCKED');
        expect(result.blockedUntil).toBeNull();
      }
      expect(userRepository.save).not.toHaveBeenCalled();
      expect(auditService.logAction).not.toHaveBeenCalled();
    });

    it('allows a fresh velocity block after a previous expired velocity block clears', async () => {
      const expiredUser = makeUser({
        isBlocked: true,
        blockedUntil: new Date('2026-12-17T11:50:00.000Z'),
      });
      const newBlockedUntil = new Date('2026-12-17T12:10:50.000Z');
      paymentRepository.countRecentAttempts.mockResolvedValue(5);
      userRepository.findForUpdate.mockResolvedValue(expiredUser);

      const result = await service.validatePayment({
        user: expiredUser,
        billAmount: '100.00',
        idempotencyKey: 'idem-burst-6',
        now: fixedNow,
        tx: mockTx,
      });

      expect(result.passed).toBe(false);
      if (!result.passed) {
        expect(result.code).toBe('VELOCITY_LIMIT_EXCEEDED');
        expect(result.blockedUntil).toEqual(newBlockedUntil);
      }
      expect(userRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          isBlocked: true,
          blockedUntil: newBlockedUntil,
        }),
        mockTx,
      );
    });

    it('triggers 10-minute velocity block on 6th rapid request even when billAmount violates SingleLimitRule', async () => {
      const user = makeUser();
      const expectedBlockedUntil = new Date('2026-12-17T12:10:50.000Z');
      paymentRepository.countRecentAttempts.mockResolvedValue(5);
      paymentRepository.findByIdempotencyKey.mockResolvedValue(null);
      userRepository.findForUpdate.mockResolvedValue(user);

      const result = await service.validatePayment({
        user,
        billAmount: '2.00',
        idempotencyKey: 'idem-burst-under-min-6',
        now: fixedNow,
        tx: mockTx,
      });

      expect(result.passed).toBe(false);
      if (!result.passed) {
        expect(result.code).toBe('VELOCITY_LIMIT_EXCEEDED');
        expect(result.ruleName).toBe('VelocityRule');
        expect(result.blockedUntil).toEqual(expectedBlockedUntil);
      }
      expect(paymentRepository.sumDailyAmount).not.toHaveBeenCalled();
      expect(auditService.logAction).toHaveBeenCalledTimes(1);
    });
  });

  describe('FraudConfigService & NestJS module integration', () => {
    it('validates custom single-payment and velocity config bounds and fails fast on invalid values', () => {
      const configService = {
        get: (key: string) => {
          if (key === SINGLE_PAYMENT_MIN_ENV_KEY) return '10';
          if (key === SINGLE_PAYMENT_MAX_ENV_KEY) return '2500.5';
          if (key === VELOCITY_MAX_REQUESTS_ENV_KEY) return '8';
          if (key === VELOCITY_WINDOW_SECONDS_ENV_KEY) return '120';
          if (key === VELOCITY_BLOCK_MINUTES_ENV_KEY) return '15';
          return undefined;
        },
      } as unknown as ConfigService;

      const cfg = new FraudConfigService(configService);
      expect(cfg.getPolicy()).toEqual({
        singlePayment: { minAmount: '10.00', maxAmount: '2500.50' },
        velocity: { maxRequests: 8, windowSeconds: 120, blockMinutes: 15 },
      });

      expect(() =>
        validateSinglePaymentLimitsConfig('500.00', '100.00'),
      ).toThrow(/must not exceed/i);
      expect(() =>
        validateVelocityPolicyConfig({ rawMaxRequests: '0' }),
      ).toThrow();
    });

    it('resolves FraudChecksModule and FraudChecksService cleanly via Nest DI', async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [FraudChecksModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return mockDb;
          }
          return undefined;
        })
        .compile();

      const resolvedService = moduleRef.get(FraudChecksService);
      expect(resolvedService).toBeInstanceOf(FraudChecksService);
    });
  });

  describe('stateful end-to-end fraud & limit lifecycle scenarios', () => {
    const DAILY_COUNTED_STATUSES = new Set<PaymentStatus>([
      'FundsHeld',
      'SentToBiller',
      'Unknown',
      'Completed',
    ]);

    function createStatefulHarness(initialUsers: User[]) {
      const users = new Map<string, User>(
        initialUsers.map((user) => [user.userId, { ...user }]),
      );
      const payments: Payment[] = [];
      const audits: unknown[] = [];

      const statefulPaymentRepo = {
        async sumDailyAmount(
          customerId: string,
          cairoDate: string,
        ): Promise<string> {
          let total = '0.00';
          for (const payment of payments) {
            if (
              payment.customerId === customerId &&
              DAILY_COUNTED_STATUSES.has(payment.status) &&
              toCairoCalendarDate(payment.createdAt) === cairoDate
            ) {
              total = addMoney(total, payment.billAmount);
            }
          }
          return total;
        },
        async countRecentAttempts(
          customerId: string,
          since: Date,
        ): Promise<number> {
          const distinctKeys = new Set<string>();
          for (const payment of payments) {
            if (
              payment.customerId === customerId &&
              payment.createdAt.getTime() >= since.getTime()
            ) {
              distinctKeys.add(payment.idempotencyKey);
            }
          }
          return distinctKeys.size;
        },
        async findByIdempotencyKey(key: string): Promise<Payment | null> {
          return (
            payments.find((payment) => payment.idempotencyKey === key) ?? null
          );
        },
      };

      const statefulUserRepo = {
        async findById(userId: string): Promise<User | null> {
          const found = users.get(userId);
          return found ? { ...found } : null;
        },
        async findForUpdate(userId: string): Promise<User | null> {
          const found = users.get(userId);
          return found ? { ...found } : null;
        },
        async save(user: User): Promise<User> {
          const saved = { ...user };
          users.set(saved.userId, saved);
          return { ...saved };
        },
      };

      const statefulAuditService = {
        logAction: vi.fn(async (input: unknown) => {
          audits.push(input);
          return {};
        }),
      };

      const fraudConfig = new FraudConfigService();
      const accountLimits = new AccountLimitsService();
      const statefulService = new FraudChecksService(
        new BlockedAccountRule(),
        new SingleLimitRule(fraudConfig),
        new DailyLimitRule(
          statefulPaymentRepo as unknown as PaymentRepository,
          accountLimits,
        ),
        new VelocityRule(
          mockDb as unknown as DrizzleDb,
          statefulPaymentRepo as unknown as PaymentRepository,
          statefulUserRepo as unknown as UserRepository,
          statefulAuditService as unknown as AuditService,
          fraudConfig,
        ),
      );

      return {
        statefulService,
        users,
        payments,
        audits,
        statefulAuditService,
      };
    }

    it('counts Completed and in-flight (FundsHeld, SentToBiller, Unknown) payments toward Basic (5,000.00) and Verified (30,000.00) daily limits while excluding Rejected/Failed/Refunded and prior Cairo days', async () => {
      const basicUser = makeUser({
        userId: '00000000-0000-4000-8000-000000000701',
        verificationLevel: 'Basic',
      });
      const verifiedUser = makeUser({
        userId: '00000000-0000-4000-8000-000000000702',
        verificationLevel: 'Verified',
      });

      const harness = createStatefulHarness([basicUser, verifiedUser]);
      const todayAtNoon = new Date('2026-12-17T12:00:00.000Z');
      const previousCairoDay = new Date('2026-12-16T18:00:00.000Z');

      // Basic user: 1,500 Completed + 1,000 FundsHeld + 1,200 SentToBiller + 1,100 Unknown = 4,800.00 EGP today
      // Excluded: 900 Rejected, 800 Failed, 700 Refunded, 2,000 Completed yesterday
      harness.payments.push(
        makeExistingPayment({
          customerId: basicUser.userId,
          idempotencyKey: 'basic-1',
          billAmount: '1500.00',
          status: 'Completed',
          createdAt: new Date('2026-12-17T08:00:00.000Z'),
        }),
        makeExistingPayment({
          customerId: basicUser.userId,
          idempotencyKey: 'basic-2',
          billAmount: '1000.00',
          status: 'FundsHeld',
          createdAt: new Date('2026-12-17T09:00:00.000Z'),
        }),
        makeExistingPayment({
          customerId: basicUser.userId,
          idempotencyKey: 'basic-3',
          billAmount: '1200.00',
          status: 'SentToBiller',
          createdAt: new Date('2026-12-17T10:00:00.000Z'),
        }),
        makeExistingPayment({
          customerId: basicUser.userId,
          idempotencyKey: 'basic-4',
          billAmount: '1100.00',
          status: 'Unknown',
          createdAt: new Date('2026-12-17T11:00:00.000Z'),
        }),
        makeExistingPayment({
          customerId: basicUser.userId,
          idempotencyKey: 'basic-rej',
          billAmount: '900.00',
          status: 'Rejected',
          createdAt: new Date('2026-12-17T11:10:00.000Z'),
        }),
        makeExistingPayment({
          customerId: basicUser.userId,
          idempotencyKey: 'basic-fail',
          billAmount: '800.00',
          status: 'Failed',
          createdAt: new Date('2026-12-17T11:20:00.000Z'),
        }),
        makeExistingPayment({
          customerId: basicUser.userId,
          idempotencyKey: 'basic-ref',
          billAmount: '700.00',
          status: 'Refunded',
          createdAt: new Date('2026-12-17T11:30:00.000Z'),
        }),
        makeExistingPayment({
          customerId: basicUser.userId,
          idempotencyKey: 'basic-prev',
          billAmount: '2000.00',
          status: 'Completed',
          createdAt: previousCairoDay,
        }),
      );

      // Exact remaining 200.00 EGP passes; 200.01 EGP exceeds Basic 5,000.00 EGP limit
      const basicAtCap = await harness.statefulService.validatePayment({
        user: basicUser,
        billAmount: '200.00',
        idempotencyKey: 'basic-ok',
        now: todayAtNoon,
        tx: mockTx,
      });
      expect(basicAtCap.passed).toBe(true);

      const basicOverCap = await harness.statefulService.validatePayment({
        user: basicUser,
        billAmount: '200.01',
        idempotencyKey: 'basic-over',
        now: todayAtNoon,
        tx: mockTx,
      });
      expect(basicOverCap.passed).toBe(false);
      if (!basicOverCap.passed) {
        expect(basicOverCap.code).toBe('DAILY_LIMIT_EXCEEDED');
        expect(basicOverCap.reason).toContain('4800.00 EGP');
        expect(basicOverCap.reason).toContain('5000.00 EGP');
      }

      // Verified user: 10,000 Completed + 10,000 FundsHeld + 5,000 Unknown = 25,000.00 EGP today
      harness.payments.push(
        makeExistingPayment({
          customerId: verifiedUser.userId,
          idempotencyKey: 'ver-1',
          billAmount: '10000.00',
          status: 'Completed',
          createdAt: new Date('2026-12-17T08:00:00.000Z'),
        }),
        makeExistingPayment({
          customerId: verifiedUser.userId,
          idempotencyKey: 'ver-2',
          billAmount: '10000.00',
          status: 'FundsHeld',
          createdAt: new Date('2026-12-17T09:00:00.000Z'),
        }),
        makeExistingPayment({
          customerId: verifiedUser.userId,
          idempotencyKey: 'ver-3',
          billAmount: '5000.00',
          status: 'Unknown',
          createdAt: new Date('2026-12-17T10:00:00.000Z'),
        }),
      );

      // Exact remaining 5,000.00 EGP passes; 5,000.01 EGP exceeds Verified 30,000.00 EGP limit
      expect(
        (
          await harness.statefulService.validatePayment({
            user: verifiedUser,
            billAmount: '5000.00',
            idempotencyKey: 'ver-ok',
            now: todayAtNoon,
            tx: mockTx,
          })
        ).passed,
      ).toBe(true);

      const verifiedOverCap = await harness.statefulService.validatePayment({
        user: verifiedUser,
        billAmount: '5000.01',
        idempotencyKey: 'ver-over',
        now: todayAtNoon,
        tx: mockTx,
      });
      expect(verifiedOverCap.passed).toBe(false);
      if (!verifiedOverCap.passed) {
        expect(verifiedOverCap.code).toBe('DAILY_LIMIT_EXCEEDED');
        expect(verifiedOverCap.reason).toContain('25000.00 EGP');
        expect(verifiedOverCap.reason).toContain('30000.00 EGP');
      }
    });

    it('enforces the full 5-in-60s velocity lifecycle: 1st-5th pass, 6th triggers 10-minute block, blocked during window, and expires after 10 minutes', async () => {
      const user = makeUser({
        userId: '00000000-0000-4000-8000-000000000703',
      });
      const harness = createStatefulHarness([user]);
      const baseMs = Date.parse('2026-12-17T12:00:00.000Z');

      // Requests 1 through 5 within 40 seconds all pass
      for (let i = 1; i <= 5; i += 1) {
        const at = new Date(baseMs + i * 8_000);
        const currentUser = harness.users.get(user.userId)!;

        const res = await harness.statefulService.validatePayment({
          user: currentUser,
          billAmount: '50.00',
          idempotencyKey: `vel-key-${i}`,
          now: at,
          tx: mockTx,
        });
        expect(res.passed).toBe(true);

        harness.payments.push(
          makeExistingPayment({
            customerId: user.userId,
            idempotencyKey: `vel-key-${i}`,
            billAmount: '50.00',
            status: 'Completed',
            createdAt: at,
          }),
        );
      }

      expect(harness.statefulAuditService.logAction).not.toHaveBeenCalled();

      // 6th distinct request at +50s triggers 10-minute block until 12:10:50Z
      const sixthAt = new Date(baseMs + 50_000);
      const expectedBlockedUntil = new Date(sixthAt.getTime() + 10 * 60_000);
      const sixthRes = await harness.statefulService.validatePayment({
        user: harness.users.get(user.userId)!,
        billAmount: '50.00',
        idempotencyKey: 'vel-key-6',
        now: sixthAt,
        tx: mockTx,
      });

      expect(sixthRes.passed).toBe(false);
      if (!sixthRes.passed) {
        expect(sixthRes.code).toBe('VELOCITY_LIMIT_EXCEEDED');
        expect(sixthRes.blockedUntil).toEqual(expectedBlockedUntil);
      }
      expect(harness.users.get(user.userId)).toMatchObject({
        isBlocked: true,
        blockedUntil: expectedBlockedUntil,
      });
      expect(harness.statefulAuditService.logAction).toHaveBeenCalledTimes(1);

      // Attempt 5 minutes later (still inside 10-minute block) is rejected by BlockedAccountRule
      const duringBlockAt = new Date(sixthAt.getTime() + 5 * 60_000);
      const duringBlockRes = await harness.statefulService.validatePayment({
        user: harness.users.get(user.userId)!,
        billAmount: '50.00',
        idempotencyKey: 'vel-key-7',
        now: duringBlockAt,
        tx: mockTx,
      });

      expect(duringBlockRes.passed).toBe(false);
      if (!duringBlockRes.passed) {
        expect(duringBlockRes.code).toBe('ACCOUNT_BLOCKED');
        expect(duringBlockRes.ruleName).toBe('BlockedAccountRule');
        expect(duringBlockRes.blockedUntil).toEqual(expectedBlockedUntil);
      }

      // Attempt right after 10 minutes elapse (+10m + 1s): block auto-expires and request passes
      const afterExpiryAt = new Date(expectedBlockedUntil.getTime() + 1_000);
      const afterExpiryRes = await harness.statefulService.validatePayment({
        user: harness.users.get(user.userId)!,
        billAmount: '50.00',
        idempotencyKey: 'vel-key-8',
        now: afterExpiryAt,
        tx: mockTx,
      });

      expect(afterExpiryRes.passed).toBe(true);
    });
  });
});
