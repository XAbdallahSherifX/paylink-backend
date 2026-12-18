import { ConflictException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it, vi } from 'vitest';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  Biller,
  BillerService,
  Payment,
  RefundRequest,
  User,
  Wallet,
} from '../../../database/schema/index.js';
import type { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import type { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import type { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import type { AuditService } from '../../audit/audit.service.js';
import type { BillerCatalogService } from '../../biller-catalog/biller-catalog.service.js';
import type { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import type { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import type { FeesService } from '../../fees-commissions/fees.service.js';
import type { PaymentEventPublisher } from '../ports/payment-event-publisher.port.js';
import type { PaymentRepository } from '../repositories/payment.repository.js';
import type { RefundRequestRepository } from '../repositories/refund-request.repository.js';
import { PaymentsService } from '../services/payments.service.js';
import { RefundRequestsService } from '../services/refund-requests.service.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';

const NOW = new Date('2026-12-18T12:00:00.000Z');
const PAYMENT_ID = '00000000-0000-4000-8000-000000008101';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000008201';
const WALLET_ID = '00000000-0000-4000-8000-000000008301';
const BILLER_ID = '00000000-0000-4000-8000-000000008401';
const SERVICE_ID = '00000000-0000-4000-8000-000000008501';
const REFUND_ID = '00000000-0000-4000-8000-000000008601';
const SUPPORT_ID = '00000000-0000-4000-8000-000000008701';

function makePayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: PAYMENT_ID,
    idempotencyKey: 'idem-uni-001',
    paymentReference: 'PAY-20261218-0001',
    customerId: CUSTOMER_ID,
    agentId: null,
    serviceId: SERVICE_ID,
    customerIdentifier: 'MTR-1001',
    billAmount: '200.00',
    serviceFee: '2.50',
    totalAmount: '202.50',
    agentCommission: '0.00',
    status: 'SentToBiller',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 2,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('Payment outcome event unification, enrichment & locking (unit)', () => {
  const mockTx = { __tx: true } as unknown as DrizzleTx;

  function buildPaymentsServiceHarness(initialPayment = makePayment()) {
    const publishedCompleted: PaymentCompletedEvent[] = [];
    const publishedFailed: PaymentFailedEvent[] = [];
    const emitter = new EventEmitter2();
    const emittedCompleted: PaymentCompletedEvent[] = [];
    const emittedFailed: PaymentFailedEvent[] = [];
    emitter.on(PAYMENT_EVENTS.COMPLETED, (e: PaymentCompletedEvent) =>
      emittedCompleted.push(e),
    );
    emitter.on(PAYMENT_EVENTS.FAILED, (e: PaymentFailedEvent) =>
      emittedFailed.push(e),
    );

    const paymentEventPublisher: PaymentEventPublisher = {
      publishCompleted: vi.fn((e) => publishedCompleted.push(e)),
      publishFailed: vi.fn((e) => publishedFailed.push(e)),
    };

    const paymentRepository = {
      findById: vi.fn().mockResolvedValue(initialPayment),
      findForUpdate: vi.fn().mockResolvedValue(initialPayment),
      updateWithVersion: vi.fn().mockResolvedValue({
        ...initialPayment,
        status: 'Completed',
        version: initialPayment.version + 1,
      }),
    };

    const wallet: Wallet = {
      walletId: WALLET_ID,
      userId: CUSTOMER_ID,
      currency: 'EGP',
      availableBalance: '500.00',
      heldBalance: '202.50',
      updatedAt: NOW,
    };
    const user: User = {
      userId: CUSTOMER_ID,
      fullName: 'Sara Customer',
      phoneNumber: '+201009998877',
      email: 'sara@paylink.eg',
      passwordHash: 'hash',
      role: 'Customer',
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: NOW,
    };
    const biller: Biller = {
      billerId: BILLER_ID,
      name: 'TopUpNet',
      category: 'Mobile',
      isActive: true,
      createdAt: NOW,
    };
    const serviceRecord: BillerService = {
      serviceId: SERVICE_ID,
      billerId: BILLER_ID,
      serviceName: 'Prepaid',
      requiredFieldsSchema: { msisdn: 'string' },
      isActive: true,
    };

    const walletsService = {
      finalizeCharge: vi.fn().mockResolvedValue(undefined),
      creditCommission: vi.fn().mockResolvedValue(undefined),
      releaseHold: vi.fn().mockResolvedValue(undefined),
    };

    const service = new PaymentsService(
      { getBiller: vi.fn().mockResolvedValue(biller) } as unknown as BillerCatalogService,
      { findById: vi.fn().mockResolvedValue(serviceRecord) } as unknown as BillerServiceRepository,
      {} as unknown as BillerAdapterFactory,
      {} as unknown as FeesService,
      undefined,
      undefined,
      {
        transaction: vi.fn(async (cb: (tx: DrizzleTx) => unknown) => cb(mockTx)),
      } as unknown as DrizzleDb,
      paymentRepository as unknown as PaymentRepository,
      new PaymentStateMachine(),
      { findByUserId: vi.fn().mockResolvedValue(wallet) } as unknown as WalletRepository,
      walletsService as unknown as WalletsService,
      emitter,
      { findById: vi.fn().mockResolvedValue(user) } as unknown as UserRepository,
      paymentEventPublisher,
    );

    return {
      service,
      paymentRepository,
      walletsService,
      paymentEventPublisher,
      publishedCompleted,
      publishedFailed,
      emittedCompleted,
      emittedFailed,
    };
  }

  it('publishes enriched PAYMENT_EVENTS.COMPLETED via both PaymentEventPublisher and EventEmitter2 on handleCallback', async () => {
    const h = buildPaymentsServiceHarness();

    const result = await h.service.handleCallback(PAYMENT_ID, 'Confirmed', {
      occurredAt: NOW,
    });

    expect(result.applied).toBe(true);
    expect(h.publishedCompleted).toHaveLength(1);
    expect(h.emittedCompleted).toHaveLength(1);
    expect(h.publishedCompleted[0]).toMatchObject({
      paymentId: PAYMENT_ID,
      paymentReference: 'PAY-20261218-0001',
      billerName: 'TopUpNet',
      customerMobile: '+201009998877',
      customerEmail: 'sara@paylink.eg',
    });
  });

  it('acquires findForUpdate and throws ConflictException to roll back finalizeCharge when updateWithVersion returns null', async () => {
    const h = buildPaymentsServiceHarness();
    h.paymentRepository.updateWithVersion.mockResolvedValue(null);

    await expect(
      h.service.finalizeConfirmedPayment(
        {
          payment: makePayment(),
          paymentReference: 'PAY-20261218-0001',
          billerTransactionId: 'TXN-1',
          exchangeType: 'AsyncCallback',
          confirmedAt: NOW,
        },
        mockTx,
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(h.paymentRepository.findForUpdate).toHaveBeenCalledWith(
      PAYMENT_ID,
      mockTx,
    );
    expect(h.publishedCompleted).toHaveLength(0);
    expect(h.emittedCompleted).toHaveLength(0);
  });

  it('defers event publishing inside caller tx when deferEventPublish=true until publishPostCommitEvent() is called', async () => {
    const h = buildPaymentsServiceHarness();

    const outcome = await h.service.finalizeConfirmedPayment(
      {
        payment: makePayment(),
        paymentReference: 'PAY-20261218-0001',
        billerTransactionId: 'TXN-2',
        exchangeType: 'AsyncCallback',
        confirmedAt: NOW,
        deferEventPublish: true,
      },
      mockTx,
    );

    expect(outcome.alreadyFinalized).toBe(false);
    expect(h.publishedCompleted).toHaveLength(0);
    expect(h.emittedCompleted).toHaveLength(0);

    outcome.publishPostCommitEvent?.();

    expect(h.publishedCompleted).toHaveLength(1);
    expect(h.emittedCompleted).toHaveLength(1);
    expect(h.publishedCompleted[0].customerMobile).toBe('+201009998877');
  });

  it('publishes enriched FR-27 refund events through PaymentEventPublisher and EventEmitter2 on reviewRefundRequest approval', async () => {
    const completedPayment = makePayment({ status: 'Completed', version: 3 });
    const refundedPayment = makePayment({ status: 'Refunded', version: 4 });
    const pendingReq: RefundRequest = {
      refundRequestId: REFUND_ID,
      paymentId: PAYMENT_ID,
      requestedByUserId: CUSTOMER_ID,
      reviewedBySupportId: null,
      reason: 'Double charged by biller',
      status: 'Pending',
      createdAt: NOW,
      resolvedAt: null,
    };

    const emitter = new EventEmitter2();
    const emittedFailed: PaymentFailedEvent[] = [];
    emitter.on(PAYMENT_EVENTS.FAILED, (e: PaymentFailedEvent) =>
      emittedFailed.push(e),
    );
    const publishedFailed: PaymentFailedEvent[] = [];
    const paymentEventPublisher: PaymentEventPublisher = {
      publishCompleted: vi.fn(),
      publishFailed: vi.fn((e) => publishedFailed.push(e)),
    };

    const refundService = new RefundRequestsService(
      {
        transaction: vi.fn(async (cb: (tx: DrizzleTx) => unknown) => cb(mockTx)),
      } as unknown as DrizzleDb,
      {
        findForUpdate: vi.fn().mockResolvedValue(completedPayment),
        updateWithVersion: vi.fn().mockResolvedValue(refundedPayment),
      } as unknown as PaymentRepository,
      {
        findById: vi.fn().mockResolvedValue(pendingReq),
        save: vi.fn(async (req: RefundRequest) => ({ ...req })),
      } as unknown as RefundRequestRepository,
      new PaymentStateMachine(),
      {
        findByUserId: vi.fn().mockResolvedValue({
          walletId: WALLET_ID,
          userId: CUSTOMER_ID,
          currency: 'EGP',
          availableBalance: '300.00',
          heldBalance: '0.00',
          updatedAt: NOW,
        }),
      } as unknown as WalletRepository,
      {
        refundCompletedPayment: vi.fn().mockResolvedValue(undefined),
      } as unknown as WalletsService,
      {
        logAction: vi.fn().mockResolvedValue({}),
      } as unknown as AuditService,
      emitter,
      paymentEventPublisher,
      {
        findById: vi.fn().mockResolvedValue({
          userId: CUSTOMER_ID,
          fullName: 'Sara Customer',
          phoneNumber: '+201009998877',
          email: 'sara@paylink.eg',
          passwordHash: 'hash',
          role: 'Customer',
          verificationLevel: 'Verified',
          isBlocked: false,
          blockedUntil: null,
          createdAt: NOW,
        } satisfies User),
      } as unknown as UserRepository,
    );

    const res = await refundService.reviewRefundRequest(
      { userId: SUPPORT_ID, role: Role.Support },
      REFUND_ID,
      { decision: 'Approved', reason: 'Confirmed duplicate debit with biller' },
    );

    expect(res.status).toBe('Approved');
    expect(publishedFailed).toHaveLength(1);
    expect(emittedFailed).toHaveLength(1);
    expect(publishedFailed[0]).toMatchObject({
      paymentId: PAYMENT_ID,
      paymentReference: 'PAY-20261218-0001',
      customerMobile: '+201009998877',
      customerEmail: 'sara@paylink.eg',
    });
  });
});
