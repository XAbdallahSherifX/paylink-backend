import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  Biller,
  BillerService,
  Payment,
  User,
  Wallet,
} from '../../../database/schema/index.js';
import { InsufficientFundsException } from '../../accounts-wallet/exceptions/accounts-wallet.exceptions.js';
import type { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import type { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import type { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import type { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import type { BillerCatalogService } from '../../biller-catalog/biller-catalog.service.js';
import type { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { BillerAdapterNotFoundError } from '../../biller-integration/errors/biller-integration.errors.js';
import type { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import type { IBillerAdapter } from '../../biller-integration/interfaces/biller-adapter.interface.js';
import type { FeesService } from '../../fees-commissions/fees.service.js';
import type { FraudChecksService } from '../../fraud-checks/fraud-checks.service.js';
import type { CreatePaymentDto } from '../dto/create-payment.dto.js';
import { PaymentProcessingModule } from '../payment-processing.module.js';
import type { PaymentRepository } from '../repositories/payment.repository.js';
import {
  PAYMENTS_IDEMPOTENCY_UNIQUE_CONSTRAINT,
  toPaymentResultSummary,
  type PaymentIdempotencyService,
} from '../services/payment-idempotency.service.js';
import { PaymentPreparationService } from '../services/payment-preparation.service.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';

const CUSTOMER_ID = '00000000-0000-4000-8000-000000000101';
const AGENT_ID = '00000000-0000-4000-8000-000000000102';
const CUSTOMER_WALLET_ID = '00000000-0000-4000-8000-000000000201';
const AGENT_WALLET_ID = '00000000-0000-4000-8000-000000000202';
const BILLER_ID = '00000000-0000-4000-8000-000000000301';
const OTHER_BILLER_ID = '00000000-0000-4000-8000-000000000399';
const SERVICE_ID = '00000000-0000-4000-8000-000000000401';
const PAYMENT_ID = '00000000-0000-4000-8000-000000000501';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    userId: CUSTOMER_ID,
    fullName: 'Sara Ahmed',
    phoneNumber: '+201001234567',
    email: 'sara@example.com',
    passwordHash: 'hash',
    role: Role.Customer,
    verificationLevel: 'Basic',
    isBlocked: false,
    blockedUntil: null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeWallet(overrides: Partial<Wallet> = {}): Wallet {
  return {
    walletId: CUSTOMER_WALLET_ID,
    userId: CUSTOMER_ID,
    currency: 'EGP',
    availableBalance: '1000.00',
    heldBalance: '0.00',
    updatedAt: new Date('2026-12-18T00:00:00.000Z'),
    ...overrides,
  };
}

function makeBiller(overrides: Partial<Biller> = {}): Biller {
  return {
    billerId: BILLER_ID,
    name: 'ElectroCo',
    category: 'Electricity',
    isActive: true,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeService(overrides: Partial<BillerService> = {}): BillerService {
  return {
    serviceId: SERVICE_ID,
    billerId: BILLER_ID,
    serviceName: 'Electricity bills',
    requiredFieldsSchema: { meterNumber: 'string' },
    isActive: true,
    ...overrides,
  };
}

function makeDto(overrides: Partial<CreatePaymentDto> = {}): CreatePaymentDto {
  return {
    idempotencyKey: 'IDK-0001',
    billerId: BILLER_ID,
    serviceId: SERVICE_ID,
    customerIdentifier: 'MTR-1001',
    billAmount: '350.00',
    ...overrides,
  };
}

describe('PaymentPreparationService (Task 3: Pre-Hold, Snapshot & Atomic Hold)', () => {
  const fixedNow = new Date('2026-12-18T10:00:00.000Z');
  const sampleHash = 'a'.repeat(64);

  let txLifecycle: Array<{ id: number; status: 'committed' | 'rolledBack' }>;
  let mockDb: { transaction: ReturnType<typeof vi.fn> };
  let persistedPayments: Map<string, Payment>;
  let paymentRepository: {
    save: ReturnType<typeof vi.fn>;
    findForUpdate: ReturnType<typeof vi.fn>;
    updateWithVersion: ReturnType<typeof vi.fn>;
  };
  let paymentStateMachine: PaymentStateMachine;
  let paymentIdempotencyService: {
    checkIdempotency: ReturnType<typeof vi.fn>;
    resolveConcurrentInsertConflict: ReturnType<typeof vi.fn>;
  };
  let billerCatalogService: {
    getBiller: ReturnType<typeof vi.fn>;
    getServiceLimits: ReturnType<typeof vi.fn>;
  };
  let billerServiceRepository: {
    findById: ReturnType<typeof vi.fn>;
  };
  let adapter: {
    billerId: string;
    adapterType: 'REST_JSON';
    inquire: ReturnType<typeof vi.fn>;
    pay: ReturnType<typeof vi.fn>;
    requery: ReturnType<typeof vi.fn>;
  };
  let billerAdapterFactory: {
    resolve: ReturnType<typeof vi.fn>;
  };
  let feesService: {
    calculateServiceFee: ReturnType<typeof vi.fn>;
    calculateAgentCommission: ReturnType<typeof vi.fn>;
  };
  let fraudChecksService: {
    validatePayment: ReturnType<typeof vi.fn>;
  };
  let userRepository: {
    findById: ReturnType<typeof vi.fn>;
  };
  let walletRepository: {
    findByUserId: ReturnType<typeof vi.fn>;
  };
  let walletsService: {
    placeHold: ReturnType<typeof vi.fn>;
  };
  let auditService: {
    logAction: ReturnType<typeof vi.fn>;
  };
  let service: PaymentPreparationService;

  beforeEach(() => {
    txLifecycle = [];
    persistedPayments = new Map<string, Payment>();
    let txSeq = 0;

    mockDb = {
      transaction: vi.fn(async (work: (tx: DrizzleTx) => Promise<unknown>) => {
        txSeq += 1;
        const id = txSeq;
        const txHandle = { __txId: id } as unknown as DrizzleTx;
        try {
          const result = await work(txHandle);
          txLifecycle.push({ id, status: 'committed' });
          return result;
        } catch (error) {
          txLifecycle.push({ id, status: 'rolledBack' });
          throw error;
        }
      }),
    };

    paymentRepository = {
      save: vi.fn(async (input: Partial<Payment>) => {
        const saved: Payment = {
          paymentId: PAYMENT_ID,
          idempotencyKey: input.idempotencyKey ?? 'IDK-0001',
          paymentReference: input.paymentReference ?? 'PAY-20261218-0001',
          customerId: input.customerId ?? CUSTOMER_ID,
          agentId: input.agentId ?? null,
          serviceId: input.serviceId ?? SERVICE_ID,
          customerIdentifier: input.customerIdentifier ?? 'MTR-1001',
          billAmount: input.billAmount ?? '350.00',
          serviceFee: input.serviceFee ?? '2.50',
          totalAmount: input.totalAmount ?? '352.50',
          agentCommission: input.agentCommission ?? '0.00',
          status: input.status ?? 'Initiated',
          failureReason: input.failureReason ?? null,
          retryCount: input.retryCount ?? 0,
          nextRetryAt: input.nextRetryAt ?? null,
          version: input.version ?? 1,
          createdAt: fixedNow,
          updatedAt: fixedNow,
        };
        persistedPayments.set(saved.paymentId, saved);
        return saved;
      }),
      findForUpdate: vi.fn(async (paymentId: string) => {
        return persistedPayments.get(paymentId) ?? null;
      }),
      updateWithVersion: vi.fn(
        async (
          paymentId: string,
          expectedVersion: number,
          patch: Partial<Payment>,
        ) => {
          const current = persistedPayments.get(paymentId);
          if (!current || current.version !== expectedVersion) {
            return null;
          }
          const updated: Payment = {
            ...current,
            ...patch,
            version: expectedVersion + 1,
            updatedAt: fixedNow,
          };
          persistedPayments.set(paymentId, updated);
          return updated;
        },
      ),
    };

    paymentStateMachine = new PaymentStateMachine();

    paymentIdempotencyService = {
      checkIdempotency: vi.fn().mockResolvedValue({
        isDuplicate: false,
        requestPayloadHash: sampleHash,
      }),
      resolveConcurrentInsertConflict: vi.fn(),
    };

    billerCatalogService = {
      getBiller: vi.fn().mockResolvedValue(makeBiller()),
      getServiceLimits: vi.fn().mockResolvedValue({
        minAmount: '5.00',
        maxAmount: '10000.00',
        supportsLiveInquiry: true,
      }),
    };

    billerServiceRepository = {
      findById: vi.fn().mockResolvedValue(makeService()),
    };

    adapter = {
      billerId: BILLER_ID,
      adapterType: 'REST_JSON',
      inquire: vi.fn(),
      pay: vi.fn(),
      requery: vi.fn(),
    };

    billerAdapterFactory = {
      resolve: vi.fn().mockResolvedValue(adapter as unknown as IBillerAdapter),
    };

    feesService = {
      calculateServiceFee: vi.fn().mockResolvedValue('2.50'),
      calculateAgentCommission: vi.fn().mockReturnValue('1.00'),
    };

    fraudChecksService = {
      validatePayment: vi.fn(async (ctx: { user: User }) => ({
        passed: true,
        user: ctx.user,
      })),
    };

    userRepository = {
      findById: vi.fn().mockResolvedValue(makeUser()),
    };

    walletRepository = {
      findByUserId: vi.fn().mockResolvedValue(makeWallet()),
    };

    walletsService = {
      placeHold: vi.fn().mockResolvedValue({ entryId: 'entry-1' }),
    };

    auditService = {
      logAction: vi.fn().mockResolvedValue({}),
    };

    service = new PaymentPreparationService(
      mockDb as unknown as DrizzleDb,
      paymentRepository as unknown as PaymentRepository,
      paymentStateMachine,
      paymentIdempotencyService as unknown as PaymentIdempotencyService,
      billerCatalogService as unknown as BillerCatalogService,
      billerServiceRepository as unknown as BillerServiceRepository,
      billerAdapterFactory as unknown as BillerAdapterFactory,
      feesService as unknown as FeesService,
      fraudChecksService as unknown as FraudChecksService,
      userRepository as unknown as UserRepository,
      walletRepository as unknown as WalletRepository,
      walletsService as unknown as WalletsService,
      auditService as unknown as AuditService,
    );
  });

  describe('Customer & Agent fee snapshot and atomic hold commit (Initiated -> FundsHeld -> SentToBiller)', () => {
    it('snapshots exact Customer fee/total, validates fraud with currentPaymentPersisted=true, commits hold before biller I/O, and never calls adapter.pay', async () => {
      const callOrder: string[] = [];
      paymentRepository.save.mockImplementationOnce(
        async (input: Partial<Payment>) => {
          callOrder.push(`save:${input.status}`);
          const saved: Payment = {
            paymentId: PAYMENT_ID,
            idempotencyKey: input.idempotencyKey!,
            paymentReference: input.paymentReference!,
            customerId: input.customerId!,
            agentId: input.agentId ?? null,
            serviceId: input.serviceId!,
            customerIdentifier: input.customerIdentifier!,
            billAmount: input.billAmount!,
            serviceFee: input.serviceFee!,
            totalAmount: input.totalAmount!,
            agentCommission: input.agentCommission!,
            status: 'Initiated',
            failureReason: null,
            retryCount: 0,
            nextRetryAt: null,
            version: 1,
            createdAt: fixedNow,
            updatedAt: fixedNow,
          };
          persistedPayments.set(saved.paymentId, saved);
          return saved;
        },
      );
      fraudChecksService.validatePayment.mockImplementationOnce(
        async (ctx: { user: User }) => {
          callOrder.push('fraud:validate');
          return { passed: true, user: ctx.user };
        },
      );
      walletsService.placeHold.mockImplementationOnce(async () => {
        callOrder.push('wallet:placeHold');
        return { entryId: 'hold-1' };
      });

      const prepared = await service.prepareAndHoldPayment(
        { userId: CUSTOMER_ID, role: Role.Customer },
        makeDto(),
        fixedNow,
      );

      expect(prepared.outcome).toBe('ReadyForBiller');
      if (prepared.outcome === 'ReadyForBiller') {
        expect(prepared.payment.status).toBe('SentToBiller');
        expect(prepared.payment.billAmount).toBe('350.00');
        expect(prepared.payment.serviceFee).toBe('2.50');
        expect(prepared.payment.totalAmount).toBe('352.50');
        expect(prepared.payment.agentCommission).toBe('0.00');
        expect(prepared.payment.agentId).toBeNull();
        expect(prepared.payment.paymentReference).toMatch(
          /^PAY-20261218-[0-9A-F]{8}$/,
        );
        expect(prepared.fundingWalletId).toBe(CUSTOMER_WALLET_ID);
        expect(prepared.requestPayloadHash).toBe(sampleHash);
        expect(prepared.customerMobileNumber).toBeNull();
      }

      expect(callOrder).toEqual([
        'save:Initiated',
        'fraud:validate',
        'wallet:placeHold',
      ]);
      expect(txLifecycle).toEqual([
        { id: 1, status: 'committed' },
        { id: 2, status: 'committed' },
      ]);
      expect(feesService.calculateAgentCommission).not.toHaveBeenCalled();
      expect(fraudChecksService.validatePayment).toHaveBeenCalledWith(
        expect.objectContaining({
          billAmount: '350.00',
          currentPaymentPersisted: true,
          serviceLimits: { minAmount: '5.00', maxAmount: '10000.00' },
          tx: expect.objectContaining({ __txId: 1 }),
        }),
      );
      expect(walletsService.placeHold).toHaveBeenCalledWith(
        CUSTOMER_WALLET_ID,
        '352.50',
        PAYMENT_ID,
        expect.objectContaining({ __txId: 2 }),
        expect.objectContaining({
          actor: { actorRole: Role.Customer, actorId: CUSTOMER_ID },
        }),
      );
      expect(adapter.pay).not.toHaveBeenCalled();
    });

    it('snapshots Agent 40% commission, uses Agent funding wallet, and preserves optional customerMobileNumber', async () => {
      userRepository.findById.mockResolvedValue(
        makeUser({
          userId: AGENT_ID,
          role: Role.Agent,
          verificationLevel: 'Verified',
        }),
      );
      walletRepository.findByUserId.mockResolvedValue(
        makeWallet({ walletId: AGENT_WALLET_ID, userId: AGENT_ID }),
      );

      const prepared = await service.prepareAndHoldPayment(
        { userId: AGENT_ID, role: Role.Agent },
        makeDto({ customerMobileNumber: '+201001234567' }),
        fixedNow,
      );

      expect(prepared.outcome).toBe('ReadyForBiller');
      if (prepared.outcome === 'ReadyForBiller') {
        expect(prepared.payment.customerId).toBe(AGENT_ID);
        expect(prepared.payment.agentId).toBe(AGENT_ID);
        expect(prepared.payment.serviceFee).toBe('2.50');
        expect(prepared.payment.agentCommission).toBe('1.00');
        expect(prepared.payment.totalAmount).toBe('352.50');
        expect(prepared.fundingWalletId).toBe(AGENT_WALLET_ID);
        expect(prepared.customerMobileNumber).toBe('+201001234567');
      }

      expect(feesService.calculateAgentCommission).toHaveBeenCalledWith('2.50');
      expect(walletsService.placeHold).toHaveBeenCalledWith(
        AGENT_WALLET_ID,
        '352.50',
        PAYMENT_ID,
        expect.anything(),
        expect.objectContaining({
          actor: { actorRole: Role.Agent, actorId: AGENT_ID },
        }),
      );
    });
  });

  describe('active biller, service, adapter, and idempotency pre-checks', () => {
    it('immediately returns DuplicateReplay without hitting catalog, fees, fraud, or wallet', async () => {
      const existing: Payment = {
        paymentId: PAYMENT_ID,
        idempotencyKey: 'IDK-0001',
        paymentReference: 'PAY-20261218-EXISTING',
        customerId: CUSTOMER_ID,
        agentId: null,
        serviceId: SERVICE_ID,
        customerIdentifier: 'MTR-1001',
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
        agentCommission: '0.00',
        status: 'Completed',
        failureReason: null,
        retryCount: 0,
        nextRetryAt: null,
        version: 3,
        createdAt: fixedNow,
        updatedAt: fixedNow,
      };
      paymentIdempotencyService.checkIdempotency.mockResolvedValue({
        isDuplicate: true,
        requestPayloadHash: sampleHash,
        payment: existing,
        result: toPaymentResultSummary(existing),
      });

      const res = await service.prepareAndHoldPayment(
        { userId: CUSTOMER_ID, role: Role.Customer },
        makeDto(),
        fixedNow,
      );

      expect(res.outcome).toBe('DuplicateReplay');
      expect(billerCatalogService.getBiller).not.toHaveBeenCalled();
      expect(feesService.calculateServiceFee).not.toHaveBeenCalled();
      expect(fraudChecksService.validatePayment).not.toHaveBeenCalled();
      expect(walletsService.placeHold).not.toHaveBeenCalled();
    });

    it('rejects disabled biller, disabled service, mismatched service, or missing adapter before creating payment or placing hold', async () => {
      billerCatalogService.getBiller.mockResolvedValueOnce(
        makeBiller({ isActive: false }),
      );
      await expect(
        service.prepareAndHoldPayment(
          { userId: CUSTOMER_ID, role: Role.Customer },
          makeDto(),
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      billerServiceRepository.findById.mockResolvedValueOnce(
        makeService({ isActive: false }),
      );
      await expect(
        service.prepareAndHoldPayment(
          { userId: CUSTOMER_ID, role: Role.Customer },
          makeDto(),
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      billerServiceRepository.findById.mockResolvedValueOnce(
        makeService({ billerId: OTHER_BILLER_ID }),
      );
      await expect(
        service.prepareAndHoldPayment(
          { userId: CUSTOMER_ID, role: Role.Customer },
          makeDto(),
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      billerServiceRepository.findById.mockResolvedValueOnce(null);
      await expect(
        service.prepareAndHoldPayment(
          { userId: CUSTOMER_ID, role: Role.Customer },
          makeDto(),
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(NotFoundException);

      billerAdapterFactory.resolve.mockRejectedValueOnce(
        new BillerAdapterNotFoundError(BILLER_ID),
      );
      await expect(
        service.prepareAndHoldPayment(
          { userId: CUSTOMER_ID, role: Role.Customer },
          makeDto(),
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(paymentRepository.save).not.toHaveBeenCalled();
      expect(walletsService.placeHold).not.toHaveBeenCalled();
    });
  });

  describe('fraud rejection commits without rollback & insufficient funds rolls back hold', () => {
    it('commits Initiated -> Rejected together with velocity block and audit log without rolling back tx', async () => {
      const blockedUntil = new Date('2026-12-18T10:10:00.000Z');
      fraudChecksService.validatePayment.mockResolvedValue({
        passed: false,
        code: 'VELOCITY_LIMIT_EXCEEDED',
        ruleName: 'VelocityRule',
        reason: `Velocity limit exceeded; account blocked until ${blockedUntil.toISOString()}`,
        user: makeUser({ isBlocked: true, blockedUntil }),
        blockedUntil,
      });

      const res = await service.prepareAndHoldPayment(
        { userId: CUSTOMER_ID, role: Role.Customer },
        makeDto(),
        fixedNow,
      );

      expect(res.outcome).toBe('Rejected');
      if (res.outcome === 'Rejected') {
        expect(res.rejectionCode).toBe('VELOCITY_LIMIT_EXCEEDED');
        expect(res.payment.status).toBe('Rejected');
        expect(res.result.status).toBe('Rejected');
        expect(res.reason).toContain('Velocity limit exceeded');
      }

      // Critical: Transaction 1 MUST commit (never rolled back) so velocity block persists!
      expect(txLifecycle).toEqual([{ id: 1, status: 'committed' }]);
      expect(walletsService.placeHold).not.toHaveBeenCalled();
      expect(auditService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          actionType: 'PaymentRejected',
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: PAYMENT_ID,
          oldValue: { status: 'Initiated' },
          newValue: expect.objectContaining({
            status: 'Rejected',
            rejectionCode: 'VELOCITY_LIMIT_EXCEEDED',
          }),
        }),
        expect.objectContaining({ __txId: 1 }),
      );
    });

    it('rolls back hold transaction on InsufficientFundsException and commits Initiated -> Rejected cleanly', async () => {
      walletsService.placeHold.mockRejectedValue(
        new InsufficientFundsException(
          'Insufficient available wallet balance for hold',
          { availableBalance: '200.00', requiredAmount: '352.50' },
        ),
      );

      const res = await service.prepareAndHoldPayment(
        { userId: CUSTOMER_ID, role: Role.Customer },
        makeDto(),
        fixedNow,
      );

      expect(res.outcome).toBe('Rejected');
      if (res.outcome === 'Rejected') {
        expect(res.rejectionCode).toBe('INSUFFICIENT_FUNDS');
        expect(res.payment.status).toBe('Rejected');
        expect(res.payment.failureReason).toBe(
          'Insufficient available wallet balance for hold',
        );
        expect(res.result.status).toBe('Rejected');
      }

      // Tx 1 committed Initiated, Tx 2 rolled back failed hold, Tx 3 committed Rejected + audit
      expect(txLifecycle).toEqual([
        { id: 1, status: 'committed' },
        { id: 2, status: 'rolledBack' },
        { id: 3, status: 'committed' },
      ]);
      expect(persistedPayments.get(PAYMENT_ID)?.status).toBe('Rejected');
      expect(auditService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actionType: 'PaymentRejected',
          targetId: PAYMENT_ID,
          newValue: expect.objectContaining({
            status: 'Rejected',
            rejectionCode: 'INSUFFICIENT_FUNDS',
          }),
        }),
        expect.objectContaining({ __txId: 3 }),
      );
    });

    it('recovers from concurrent PG 23505 insert race cleanly as DuplicateReplay without placing a hold', async () => {
      const pgError = {
        code: '23505',
        constraint: PAYMENTS_IDEMPOTENCY_UNIQUE_CONSTRAINT,
      };
      paymentRepository.save.mockRejectedValueOnce(pgError);

      const winner: Payment = {
        paymentId: PAYMENT_ID,
        idempotencyKey: 'IDK-0001',
        paymentReference: 'PAY-20261218-WINNER',
        customerId: CUSTOMER_ID,
        agentId: null,
        serviceId: SERVICE_ID,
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
        createdAt: fixedNow,
        updatedAt: fixedNow,
      };
      paymentIdempotencyService.resolveConcurrentInsertConflict.mockResolvedValue(
        {
          isDuplicate: true,
          requestPayloadHash: sampleHash,
          payment: winner,
          result: toPaymentResultSummary(winner),
        },
      );

      const res = await service.prepareAndHoldPayment(
        { userId: CUSTOMER_ID, role: Role.Customer },
        makeDto(),
        fixedNow,
      );

      expect(res.outcome).toBe('DuplicateReplay');
      if (res.outcome === 'DuplicateReplay') {
        expect(res.result.paymentReference).toBe('PAY-20261218-WINNER');
      }
      expect(txLifecycle).toEqual([{ id: 1, status: 'rolledBack' }]);
      expect(walletsService.placeHold).not.toHaveBeenCalled();
    });

    it('rejects customerIdentifier violating service.requiredFieldsSchema with 400 BadRequestException before placing a wallet hold', async () => {
      billerServiceRepository.findById.mockResolvedValueOnce(
        makeService({
          requiredFieldsSchema: {
            meterNumber: {
              type: 'integer',
              minLength: 6,
              maxLength: 10,
            },
          },
        }),
      );

      await expect(
        service.prepareAndHoldPayment(
          { userId: CUSTOMER_ID, role: Role.Customer },
          makeDto({ customerIdentifier: 'ABC-12' }),
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(paymentRepository.save).not.toHaveBeenCalled();
      expect(walletsService.placeHold).not.toHaveBeenCalled();
    });
  });

  describe('NestJS module registration', () => {
    it('compiles PaymentProcessingModule and exports PaymentPreparationService without circular DI errors', async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [PaymentProcessingModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return mockDb;
          }
          return undefined;
        })
        .compile();

      expect(moduleRef.get(PaymentPreparationService)).toBeInstanceOf(
        PaymentPreparationService,
      );
    });
  });
});
