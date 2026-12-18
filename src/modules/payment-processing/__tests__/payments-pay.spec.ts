import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import {
  addMoney,
  subtractMoney,
  toMoney,
} from '../../../common/utils/money.util.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  Biller,
  BillerService,
  NewPayment,
  NewPaymentAttempt,
  Payment,
  PaymentAttempt,
  User,
  Wallet,
} from '../../../database/schema/index.js';
import type { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import type { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import type { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import type { AuditService } from '../../audit/audit.service.js';
import type { BillerCatalogService } from '../../biller-catalog/biller-catalog.service.js';
import type { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import {
  DEFAULT_REQUERY_SCHEDULE_CONFIG,
  computeInitialRequeryAt,
  computeNextRequeryAt,
} from '../../biller-integration/commands/requery-payment.config.js';
import {
  CURRENCY_EGP,
  STRICT_BILLER_TIMEOUT_MS,
} from '../../biller-integration/constants/biller-integration.constants.js';
import {
  BILLER_RESULT_STATUS,
  type BillerPaymentResult,
} from '../../biller-integration/dto/biller-result.dto.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../../biller-integration/errors/biller-error.types.js';
import type { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import type { IBillerAdapter } from '../../biller-integration/interfaces/biller-adapter.interface.js';
import { FeesService } from '../../fees-commissions/fees.service.js';
import type { FeeRuleRepository } from '../../fees-commissions/repositories/fee-rule.repository.js';
import type { PromotionRepository } from '../../fees-commissions/repositories/promotion.repository.js';
import type { FraudChecksService } from '../../fraud-checks/fraud-checks.service.js';
import type { CreatePaymentDto } from '../dto/create-payment.dto.js';
import { IdempotencyConflictException } from '../errors/payment-processing.errors.js';
import type { PaymentEventPublisher } from '../ports/payment-event-publisher.port.js';
import type { PaymentAttemptRepository } from '../repositories/payment-attempt.repository.js';
import type { PaymentRepository } from '../repositories/payment.repository.js';
import {
  INITIAL_DISPATCH_ATTEMPT_NUMBER,
  PaymentExecutionService,
} from '../services/payment-execution.service.js';
import { PaymentIdempotencyService } from '../services/payment-idempotency.service.js';
import { PaymentPreparationService } from '../services/payment-preparation.service.js';
import { PaymentsService } from '../services/payments.service.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';

const ELECTROCO_BILLER_ID = '00000000-0000-4000-8000-000000001001';
const ELECTROCO_SERVICE_ID = '00000000-0000-4000-8000-000000002001';
const AQUACO_BILLER_ID = '00000000-0000-4000-8000-000000001002';
const AQUACO_SERVICE_ID = '00000000-0000-4000-8000-000000002002';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000003001';
const CUSTOMER_WALLET_ID = '00000000-0000-4000-8000-000000004001';
const AGENT_ID = '00000000-0000-4000-8000-000000003002';
const AGENT_WALLET_ID = '00000000-0000-4000-8000-000000004002';

const FIXED_NOW = new Date('2026-04-15T12:00:00.000Z');
const ELECTROCO_DELAY_12S_MS = 12_000;

interface WalletState {
  wallet: Wallet;
}

function createEndToEndUnitHarness(options?: {
  activePromo?: boolean;
  failOnCommitTxNumber?: number;
  electroCoPayImpl?: IBillerAdapter['pay'];
  aquaCoPayImpl?: IBillerAdapter['pay'];
}) {
  const paymentsById = new Map<string, Payment>();
  const attemptsByPaymentId = new Map<string, PaymentAttempt[]>();
  const timeline: string[] = [];
  const emittedCompleted: PaymentCompletedEvent[] = [];
  const emittedFailed: PaymentFailedEvent[] = [];

  const users = new Map<string, User>([
    [
      CUSTOMER_ID,
      {
        userId: CUSTOMER_ID,
        email: 'customer@paylink.eg',
        passwordHash: 'hashed',
        fullName: 'Customer User',
        phoneNumber: '+201001111111',
        role: 'Customer',
        verificationLevel: 'Verified',
        isBlocked: false,
        blockedUntil: null,
        createdAt: FIXED_NOW,
      },
    ],
    [
      AGENT_ID,
      {
        userId: AGENT_ID,
        email: 'agent@paylink.eg',
        passwordHash: 'hashed',
        fullName: 'Agent User',
        phoneNumber: '+201002222222',
        role: 'Agent',
        verificationLevel: 'Verified',
        isBlocked: false,
        blockedUntil: null,
        createdAt: FIXED_NOW,
      },
    ],
  ]);

  const walletsByUserId = new Map<string, WalletState>([
    [
      CUSTOMER_ID,
      {
        wallet: {
          walletId: CUSTOMER_WALLET_ID,
          userId: CUSTOMER_ID,
          currency: CURRENCY_EGP,
          availableBalance: '5000.00',
          heldBalance: '0.00',
          updatedAt: FIXED_NOW,
        },
      },
    ],
    [
      AGENT_ID,
      {
        wallet: {
          walletId: AGENT_WALLET_ID,
          userId: AGENT_ID,
          currency: CURRENCY_EGP,
          availableBalance: '5000.00',
          heldBalance: '0.00',
          updatedAt: FIXED_NOW,
        },
      },
    ],
  ]);

  const walletsById = new Map<string, WalletState>([
    [CUSTOMER_WALLET_ID, walletsByUserId.get(CUSTOMER_ID)!],
    [AGENT_WALLET_ID, walletsByUserId.get(AGENT_ID)!],
  ]);

  const billers = new Map<string, Biller>([
    [
      ELECTROCO_BILLER_ID,
      {
        billerId: ELECTROCO_BILLER_ID,
        name: 'ElectroCo',
        category: 'Electricity',
        isActive: true,
        createdAt: FIXED_NOW,
      },
    ],
    [
      AQUACO_BILLER_ID,
      {
        billerId: AQUACO_BILLER_ID,
        name: 'AquaCo',
        category: 'Water',
        isActive: true,
        createdAt: FIXED_NOW,
      },
    ],
  ]);

  const services = new Map<string, BillerService>([
    [
      ELECTROCO_SERVICE_ID,
      {
        serviceId: ELECTROCO_SERVICE_ID,
        billerId: ELECTROCO_BILLER_ID,
        serviceName: 'Electricity Bills',
        requiredFieldsSchema: { meterNumber: 'string' },
        isActive: true,
      },
    ],
    [
      AQUACO_SERVICE_ID,
      {
        serviceId: AQUACO_SERVICE_ID,
        billerId: AQUACO_BILLER_ID,
        serviceName: 'Water Bills',
        requiredFieldsSchema: { accountNumber: 'string' },
        isActive: true,
      },
    ],
  ]);

  let txCounter = 0;

  const db = {
    transaction: vi.fn(async <T>(work: (tx: DrizzleTx) => Promise<T>) => {
      txCounter += 1;
      const currentTxNumber = txCounter;
      const fakeTx = { __txNumber: currentTxNumber } as unknown as DrizzleTx;

      // Snapshot state so a rollback restores all in-memory stores cleanly
      const paymentsSnapshot = new Map(
        [...paymentsById.entries()].map(([k, v]) => [k, { ...v }]),
      );
      const attemptsSnapshot = new Map(
        [...attemptsByPaymentId.entries()].map(([k, v]) => [
          k,
          v.map((item) => ({ ...item })),
        ]),
      );
      const walletsSnapshot = new Map(
        [...walletsById.entries()].map(([k, v]) => [k, { ...v.wallet }]),
      );

      timeline.push(`tx#${currentTxNumber}:start`);
      try {
        const result = await work(fakeTx);
        if (options?.failOnCommitTxNumber === currentTxNumber) {
          throw new Error(
            `Simulated DB commit failure on tx#${currentTxNumber}`,
          );
        }
        timeline.push(`tx#${currentTxNumber}:commit`);
        return result;
      } catch (error) {
        paymentsById.clear();
        for (const [k, v] of paymentsSnapshot) paymentsById.set(k, v);
        attemptsByPaymentId.clear();
        for (const [k, v] of attemptsSnapshot) attemptsByPaymentId.set(k, v);
        for (const [k, v] of walletsSnapshot) {
          walletsById.get(k)!.wallet = v;
        }
        timeline.push(`tx#${currentTxNumber}:rollback`);
        throw error;
      }
    }),
  } as unknown as DrizzleDb;

  const paymentRepository = {
    findById: vi.fn(async (id: string) => paymentsById.get(id) ?? null),
    findForUpdate: vi.fn(async (id: string) => {
      const found = paymentsById.get(id);
      return found ? { ...found } : null;
    }),
    findByIdempotencyKey: vi.fn(async (key: string) => {
      for (const payment of paymentsById.values()) {
        if (payment.idempotencyKey === key) {
          return { ...payment };
        }
      }
      return null;
    }),
    save: vi.fn(async (input: NewPayment): Promise<Payment> => {
      const paymentId = input.paymentId ?? randomUUID();
      const now = new Date(FIXED_NOW.getTime());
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
      paymentsById.set(paymentId, saved);
      return { ...saved };
    }),
    updateWithVersion: vi.fn(
      async (
        paymentId: string,
        expectedVersion: number,
        patch: Partial<Payment>,
      ): Promise<Payment | null> => {
        const existing = paymentsById.get(paymentId);
        if (!existing || existing.version !== expectedVersion) {
          return null;
        }
        const updated: Payment = {
          ...existing,
          ...patch,
          version: expectedVersion + 1,
          updatedAt: new Date(FIXED_NOW.getTime()),
        };
        paymentsById.set(paymentId, updated);
        return { ...updated };
      },
    ),
  };

  const paymentAttemptRepository = {
    save: vi.fn(async (attempt: NewPaymentAttempt): Promise<PaymentAttempt> => {
      const saved: PaymentAttempt = {
        attemptId: attempt.attemptId ?? randomUUID(),
        paymentId: attempt.paymentId,
        attemptNumber: attempt.attemptNumber,
        requestPayloadHash: attempt.requestPayloadHash,
        billerTransactionId: attempt.billerTransactionId ?? null,
        outcome: attempt.outcome,
        errorCode: attempt.errorCode ?? null,
        attemptedAt: attempt.attemptedAt ?? new Date(FIXED_NOW.getTime()),
      };
      const existing = attemptsByPaymentId.get(attempt.paymentId) ?? [];
      attemptsByPaymentId.set(attempt.paymentId, [...existing, saved]);
      return { ...saved };
    }),
    findByPaymentId: vi.fn(async (paymentId: string) =>
      (attemptsByPaymentId.get(paymentId) ?? []).map((item) => ({ ...item })),
    ),
  };

  const billerServiceRepository = {
    findById: vi.fn(async (id: string) => services.get(id) ?? null),
  };

  const billerCatalogService = {
    getBiller: vi.fn(async (id: string) => billers.get(id)!),
    getServiceLimits: vi.fn(async () => ({
      minAmount: '5.00',
      maxAmount: '10000.00',
      supportsLiveInquiry: true,
    })),
  };

  const feeRuleRepository = {
    findByBillerId: vi.fn(async (billerId: string) => ({
      ruleId: randomUUID(),
      billerId,
      strategyType: 'FIXED' as const,
      config: { fee: '2.50' },
      updatedAt: FIXED_NOW,
    })),
  };

  const promotionRepository = {
    findActiveForBiller: vi.fn(async (billerId: string) =>
      options?.activePromo
        ? {
            promotionId: randomUUID(),
            billerId,
            name: 'Zero Fee Campaign',
            startAt: new Date(FIXED_NOW.getTime() - 60_000),
            endAt: new Date(FIXED_NOW.getTime() + 60_000),
            isActive: true,
          }
        : null,
    ),
  };

  const auditService = {
    logAction: vi.fn(async () => undefined),
  };

  const feesService = new FeesService(
    db,
    promotionRepository as unknown as PromotionRepository,
    feeRuleRepository as unknown as FeeRuleRepository,
    billerCatalogService as unknown as BillerCatalogService,
    auditService as unknown as AuditService,
  );

  const electroCoPay = vi.fn(
    async (input: Parameters<IBillerAdapter['pay']>[0]) => {
      timeline.push('biller:electroco:pay');
      if (options?.electroCoPayImpl) {
        return options.electroCoPayImpl(input);
      }
      return {
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: input.paymentReference,
        billerTransactionId: 'ELC-CONF-1001',
        amount: input.amount,
        currency: CURRENCY_EGP,
        confirmedAt: FIXED_NOW,
        receiptNumber: 'ELC-RCPT-1001',
      };
    },
  );

  const aquaCoPay = vi.fn(
    async (input: Parameters<IBillerAdapter['pay']>[0]) => {
      timeline.push('biller:aquaco:pay');
      if (options?.aquaCoPayImpl) {
        return options.aquaCoPayImpl(input);
      }
      return {
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: input.paymentReference,
        billerTransactionId: 'AQC-REF-2001',
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
        customerSafeReason:
          'Payment amount exceeds the outstanding bill balance.',
        rawBillerErrorCode: 'ERR_OVERPAYMENT',
      };
    },
  );

  const adapters = new Map<string, IBillerAdapter>([
    [
      ELECTROCO_BILLER_ID,
      {
        billerId: ELECTROCO_BILLER_ID,
        adapterType: 'REST_JSON',
        inquire: vi.fn(),
        pay: electroCoPay,
        requery: vi.fn(),
      },
    ],
    [
      AQUACO_BILLER_ID,
      {
        billerId: AQUACO_BILLER_ID,
        adapterType: 'SOAP_XML',
        inquire: vi.fn(),
        pay: aquaCoPay,
        requery: vi.fn(),
      },
    ],
  ]);

  const billerAdapterFactory = {
    resolve: vi.fn(async (billerId: string) => adapters.get(billerId)!),
  };

  const walletsService = {
    placeHold: vi.fn(
      async (
        walletId: string,
        amount: string,
        _triggerId: string,
        tx: DrizzleTx,
      ) => {
        const txNum = (tx as unknown as { __txNumber: number }).__txNumber;
        timeline.push(`tx#${txNum}:wallet:placeHold`);
        const state = walletsById.get(walletId)!;
        state.wallet = {
          ...state.wallet,
          availableBalance: subtractMoney(
            state.wallet.availableBalance,
            amount,
          ),
          heldBalance: addMoney(state.wallet.heldBalance, amount),
        };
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
        const state = walletsById.get(walletId)!;
        state.wallet = {
          ...state.wallet,
          heldBalance: subtractMoney(state.wallet.heldBalance, totalAmount),
        };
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
        const state = walletsById.get(walletId)!;
        state.wallet = {
          ...state.wallet,
          availableBalance: addMoney(
            state.wallet.availableBalance,
            commissionAmount,
          ),
        };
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
        const state = walletsById.get(walletId)!;
        state.wallet = {
          ...state.wallet,
          heldBalance: subtractMoney(state.wallet.heldBalance, amount),
          availableBalance: addMoney(state.wallet.availableBalance, amount),
        };
        return {};
      },
    ),
  };

  const userRepository = {
    findById: vi.fn(async (id: string) => users.get(id) ?? null),
  };

  const walletRepository = {
    findByUserId: vi.fn(
      async (userId: string) => walletsByUserId.get(userId)?.wallet ?? null,
    ),
  };

  const fraudChecksService = {
    validatePayment: vi.fn(async () => ({ passed: true as const })),
  };

  const paymentEventPublisher: PaymentEventPublisher = {
    publishCompleted: vi.fn((payload: PaymentCompletedEvent) => {
      timeline.push(`event:${PAYMENT_EVENTS.COMPLETED}`);
      emittedCompleted.push(payload);
    }),
    publishFailed: vi.fn((payload: PaymentFailedEvent) => {
      timeline.push(`event:${PAYMENT_EVENTS.FAILED}`);
      emittedFailed.push(payload);
    }),
  };

  const paymentStateMachine = new PaymentStateMachine();

  const paymentIdempotencyService = new PaymentIdempotencyService(
    paymentRepository as unknown as PaymentRepository,
    paymentAttemptRepository as unknown as PaymentAttemptRepository,
    billerServiceRepository as unknown as BillerServiceRepository,
  );

  const paymentPreparationService = new PaymentPreparationService(
    db,
    paymentRepository as unknown as PaymentRepository,
    paymentStateMachine,
    paymentIdempotencyService,
    billerCatalogService as unknown as BillerCatalogService,
    billerServiceRepository as unknown as BillerServiceRepository,
    billerAdapterFactory as unknown as BillerAdapterFactory,
    feesService,
    fraudChecksService as unknown as FraudChecksService,
    userRepository as unknown as UserRepository,
    walletRepository as unknown as WalletRepository,
    walletsService as unknown as WalletsService,
    auditService as unknown as AuditService,
  );

  const paymentExecutionService = new PaymentExecutionService(
    db,
    paymentRepository as unknown as PaymentRepository,
    paymentAttemptRepository as unknown as PaymentAttemptRepository,
    paymentStateMachine,
    billerAdapterFactory as unknown as BillerAdapterFactory,
    walletsService as unknown as WalletsService,
    paymentEventPublisher,
    DEFAULT_REQUERY_SCHEDULE_CONFIG,
  );

  const paymentsService = new PaymentsService(
    billerCatalogService as unknown as BillerCatalogService,
    billerServiceRepository as unknown as BillerServiceRepository,
    billerAdapterFactory as unknown as BillerAdapterFactory,
    feesService,
    paymentPreparationService,
    paymentExecutionService,
  );

  return {
    paymentsService,
    paymentsById,
    attemptsByPaymentId,
    walletsById,
    walletsService,
    electroCoPay,
    aquaCoPay,
    timeline,
    emittedCompleted,
    emittedFailed,
  };
}

const customerActor: AuthenticatedUser = {
  userId: CUSTOMER_ID,
  role: Role.Customer,
};

const agentActor: AuthenticatedUser = {
  userId: AGENT_ID,
  role: Role.Agent,
};

describe('PaymentsService.pay — End-to-End Unit Flows', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('Hard Case 1: replays identical idempotencyKey once without duplicate rows, holds, biller calls, or events, and rejects mismatched payload with 409 Conflict', async () => {
    const harness = createEndToEndUnitHarness();
    const dto: CreatePaymentDto = {
      idempotencyKey: 'idem-hc1-unique-001',
      billerId: ELECTROCO_BILLER_ID,
      serviceId: ELECTROCO_SERVICE_ID,
      customerIdentifier: 'MTR-1001',
      billAmount: '350.25',
    };

    const first = await harness.paymentsService.pay(
      customerActor,
      dto,
      FIXED_NOW,
    );
    const replay = await harness.paymentsService.pay(
      customerActor,
      dto,
      FIXED_NOW,
    );

    expect(first.status).toBe('Completed');
    expect(first.isDuplicateReplay).toBe(false);
    expect(first.billAmount).toBe('350.25');
    expect(first.serviceFee).toBe('2.50');
    expect(first.agentCommission).toBe('0.00');
    expect(first.totalAmount).toBe('352.75');

    expect(replay.isDuplicateReplay).toBe(true);
    expect(replay.paymentId).toBe(first.paymentId);
    expect(replay.paymentReference).toBe(first.paymentReference);
    expect(replay.status).toBe('Completed');
    expect(replay.billAmount).toBe(first.billAmount);
    expect(replay.serviceFee).toBe(first.serviceFee);
    expect(replay.agentCommission).toBe(first.agentCommission);
    expect(replay.totalAmount).toBe(first.totalAmount);

    // Strictly single payment row, single wallet hold/charge, single biller call, single event
    expect(harness.paymentsById.size).toBe(1);
    expect(harness.walletsService.placeHold).toHaveBeenCalledTimes(1);
    expect(harness.walletsService.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(harness.electroCoPay).toHaveBeenCalledTimes(1);
    expect(harness.emittedCompleted).toHaveLength(1);
    expect(harness.emittedFailed).toHaveLength(0);

    // Reusing the same idempotencyKey with a different payload must throw 409 Conflict
    await expect(
      harness.paymentsService.pay(
        customerActor,
        {
          ...dto,
          billAmount: '400.00',
        },
        FIXED_NOW,
      ),
    ).rejects.toBeInstanceOf(IdempotencyConflictException);

    expect(harness.paymentsById.size).toBe(1);
    expect(harness.walletsService.placeHold).toHaveBeenCalledTimes(1);
    expect(harness.electroCoPay).toHaveBeenCalledTimes(1);
  });

  it('Hard Case 2: times out a 12-second ElectroCo delay at 10s, transitions to Unknown with funds held, schedules 1/5/15m requery, and emits no events', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);

    let delayedHandle: ReturnType<typeof setTimeout> | undefined;
    const harness = createEndToEndUnitHarness({
      electroCoPayImpl: (input) =>
        new Promise<BillerPaymentResult>((resolve) => {
          delayedHandle = setTimeout(() => {
            resolve({
              status: BILLER_RESULT_STATUS.Confirmed,
              paymentReference: input.paymentReference,
              billerTransactionId: 'LATE-TX-12S',
              amount: input.amount,
              currency: CURRENCY_EGP,
              confirmedAt: new Date(),
            });
          }, ELECTROCO_DELAY_12S_MS);
        }),
    });

    const pendingPay = harness.paymentsService.pay(customerActor, {
      idempotencyKey: 'idem-hc2-timeout-001',
      billerId: ELECTROCO_BILLER_ID,
      serviceId: ELECTROCO_SERVICE_ID,
      customerIdentifier: 'MTR-TIMEOUT',
      billAmount: '200.00',
    });

    await vi.advanceTimersByTimeAsync(STRICT_BILLER_TIMEOUT_MS);
    const result = await pendingPay;
    if (delayedHandle !== undefined) {
      clearTimeout(delayedHandle);
    }

    const timeoutAt = new Date(FIXED_NOW.getTime() + STRICT_BILLER_TIMEOUT_MS);
    const expectedFirstRetry = computeInitialRequeryAt(timeoutAt);

    expect(result.status).toBe('Unknown');
    expect(result.nextRetryAt).toBe(expectedFirstRetry.toISOString());
    expect(result.scheduledRequeryOffsetsMinutes).toEqual([1, 5, 15]);
    expect(result.message).toMatch(/still being processed/i);

    // Verify 1 / 5 / 15 minute requery offsets measured strictly from timeoutAt
    expect(expectedFirstRetry.toISOString()).toBe('2026-04-15T12:01:10.000Z');
    expect(computeNextRequeryAt(timeoutAt, 1)?.toISOString()).toBe(
      '2026-04-15T12:05:10.000Z',
    );
    expect(computeNextRequeryAt(timeoutAt, 2)?.toISOString()).toBe(
      '2026-04-15T12:15:10.000Z',
    );
    expect(computeNextRequeryAt(timeoutAt, 3)).toBeNull();

    // Funds remain locked in held_balance (zero automatic refund!)
    const wallet = harness.walletsById.get(CUSTOMER_WALLET_ID)!.wallet;
    expect(wallet.availableBalance).toBe('4797.50');
    expect(wallet.heldBalance).toBe('202.50');
    expect(harness.walletsService.releaseHold).not.toHaveBeenCalled();
    expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();

    // PaymentAttempt #0 recorded with outcome = Timeout and attemptedAt = timeoutAt
    const attempts = harness.attemptsByPaymentId.get(result.paymentId) ?? [];
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
      outcome: 'Timeout',
      errorCode: 'ETIMEDOUT',
      attemptedAt: timeoutAt,
    });

    // Zero COMPLETED or FAILED events emitted for Unknown
    expect(harness.emittedCompleted).toHaveLength(0);
    expect(harness.emittedFailed).toHaveLength(0);
  });

  it('Hard Case 3: transitions AquaCo refusal SentToBiller -> Failed -> Refunded, releases hold in same tx, logs attempt 0, and emits FAILED strictly after commit', async () => {
    const harness = createEndToEndUnitHarness();

    const result = await harness.paymentsService.pay(
      customerActor,
      {
        idempotencyKey: 'idem-hc3-aquaco-refuse-001',
        billerId: AQUACO_BILLER_ID,
        serviceId: AQUACO_SERVICE_ID,
        customerIdentifier: 'WTR-OVERPAY',
        billAmount: '500.00',
      },
      FIXED_NOW,
    );

    expect(result.status).toBe('Refunded');
    expect(result.failureReason).toBe(
      'Payment amount exceeds the outstanding bill balance.',
    );

    // Wallet hold released in same tx, full balance restored
    const wallet = harness.walletsById.get(CUSTOMER_WALLET_ID)!.wallet;
    expect(wallet.availableBalance).toBe('5000.00');
    expect(wallet.heldBalance).toBe('0.00');
    expect(harness.walletsService.releaseHold).toHaveBeenCalledTimes(1);
    expect(harness.walletsService.finalizeCharge).not.toHaveBeenCalled();

    const attempts = harness.attemptsByPaymentId.get(result.paymentId) ?? [];
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
      outcome: 'Refused',
      errorCode: 'ERR_OVERPAYMENT',
      billerTransactionId: 'AQC-REF-2001',
    });

    // FAILED emitted strictly after tx#3 commit
    expect(harness.emittedCompleted).toHaveLength(0);
    expect(harness.emittedFailed).toHaveLength(1);
    expect(harness.emittedFailed[0]).toMatchObject({
      paymentId: result.paymentId,
      paymentReference: result.paymentReference,
      customerId: CUSTOMER_ID,
      totalAmount: '502.50',
      failureReason: 'Payment amount exceeds the outstanding bill balance.',
    });

    const commitIdx = harness.timeline.indexOf('tx#3:commit');
    const eventIdx = harness.timeline.indexOf(`event:${PAYMENT_EVENTS.FAILED}`);
    expect(commitIdx).toBeGreaterThan(-1);
    expect(eventIdx).toBeGreaterThan(commitIdx);
  });

  it('Agent payment + 40% commission: snapshots exact decimals, calls finalizeCharge & creditCommission in same tx, and emits COMPLETED post-commit', async () => {
    const harness = createEndToEndUnitHarness();

    const result = await harness.paymentsService.pay(
      agentActor,
      {
        idempotencyKey: 'idem-agent-comm-001',
        billerId: ELECTROCO_BILLER_ID,
        serviceId: ELECTROCO_SERVICE_ID,
        customerIdentifier: 'MTR-1002',
        billAmount: '125.00',
        customerMobileNumber: '+201009998877',
      },
      FIXED_NOW,
    );

    expect(result.status).toBe('Completed');
    expect(result.agentId).toBe(AGENT_ID);
    expect(result.billAmount).toBe('125.00');
    expect(result.serviceFee).toBe('2.50');
    expect(result.agentCommission).toBe('1.00');
    expect(result.totalAmount).toBe('127.50');

    // Finalized 127.50 + credited 1.00 commission => 5000.00 - 127.50 + 1.00 = 4873.50
    const agentWallet = harness.walletsById.get(AGENT_WALLET_ID)!.wallet;
    expect(agentWallet.availableBalance).toBe('4873.50');
    expect(agentWallet.heldBalance).toBe('0.00');

    expect(harness.walletsService.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(harness.walletsService.creditCommission).toHaveBeenCalledTimes(1);

    // Same transaction (tx#3) contains both finalizeCharge and creditCommission before commit
    const finalizeIdx = harness.timeline.indexOf('tx#3:wallet:finalizeCharge');
    const commIdx = harness.timeline.indexOf('tx#3:wallet:creditCommission');
    const commitIdx = harness.timeline.indexOf('tx#3:commit');
    const eventIdx = harness.timeline.indexOf(
      `event:${PAYMENT_EVENTS.COMPLETED}`,
    );
    expect(finalizeIdx).toBeGreaterThan(-1);
    expect(commIdx).toBeGreaterThan(finalizeIdx);
    expect(commitIdx).toBeGreaterThan(commIdx);
    expect(eventIdx).toBeGreaterThan(commitIdx);

    expect(harness.emittedCompleted).toHaveLength(1);
    expect(harness.emittedCompleted[0]).toMatchObject({
      paymentId: result.paymentId,
      agentId: AGENT_ID,
      billAmount: '125.00',
      serviceFee: '2.50',
      totalAmount: '127.50',
    });
  });

  it('Zero-fee promo payment: snapshots 0.00 serviceFee and 0.00 agentCommission, skips creditCommission, and completes cleanly', async () => {
    const harness = createEndToEndUnitHarness({ activePromo: true });

    const result = await harness.paymentsService.pay(
      agentActor,
      {
        idempotencyKey: 'idem-promo-zero-fee-001',
        billerId: ELECTROCO_BILLER_ID,
        serviceId: ELECTROCO_SERVICE_ID,
        customerIdentifier: 'MTR-1002',
        billAmount: '125.00',
      },
      FIXED_NOW,
    );

    expect(result.status).toBe('Completed');
    expect(result.billAmount).toBe('125.00');
    expect(result.serviceFee).toBe('0.00');
    expect(result.agentCommission).toBe('0.00');
    expect(result.totalAmount).toBe('125.00');

    expect(harness.walletsService.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(harness.walletsService.creditCommission).not.toHaveBeenCalled();

    const agentWallet = harness.walletsById.get(AGENT_WALLET_ID)!.wallet;
    expect(agentWallet.availableBalance).toBe('4875.00');
    expect(agentWallet.heldBalance).toBe('0.00');
    expect(harness.emittedCompleted).toHaveLength(1);
  });

  it('Post-commit guarantee: emits zero PAYMENT_EVENTS when the outcome transaction rolls back on Confirmed or Refused', async () => {
    // 1. Confirmed outcome whose DB commit fails (tx#3)
    const confirmedRollback = createEndToEndUnitHarness({
      failOnCommitTxNumber: 3,
    });

    await expect(
      confirmedRollback.paymentsService.pay(
        customerActor,
        {
          idempotencyKey: 'idem-rollback-confirm-001',
          billerId: ELECTROCO_BILLER_ID,
          serviceId: ELECTROCO_SERVICE_ID,
          customerIdentifier: 'MTR-1001',
          billAmount: '100.00',
        },
        FIXED_NOW,
      ),
    ).rejects.toThrow(/Simulated DB commit failure/);

    expect(confirmedRollback.timeline).toContain('tx#3:rollback');
    expect(confirmedRollback.emittedCompleted).toHaveLength(0);
    expect(confirmedRollback.emittedFailed).toHaveLength(0);

    // 2. Refused outcome whose DB commit fails (tx#3)
    const refusedRollback = createEndToEndUnitHarness({
      failOnCommitTxNumber: 3,
    });

    await expect(
      refusedRollback.paymentsService.pay(
        customerActor,
        {
          idempotencyKey: 'idem-rollback-refuse-001',
          billerId: AQUACO_BILLER_ID,
          serviceId: AQUACO_SERVICE_ID,
          customerIdentifier: 'WTR-OVERPAY',
          billAmount: '100.00',
        },
        FIXED_NOW,
      ),
    ).rejects.toThrow(/Simulated DB commit failure/);

    expect(refusedRollback.timeline).toContain('tx#3:rollback');
    expect(refusedRollback.emittedCompleted).toHaveLength(0);
    expect(refusedRollback.emittedFailed).toHaveLength(0);
  });
});
