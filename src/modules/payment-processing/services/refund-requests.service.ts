import { InjectDrizzle } from '@nestjs/drizzle';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  PAYMENT_EVENTS,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { toMoney } from '../../../common/utils/money.util.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import type {
  RefundRequest,
  RefundRequestStatus,
} from '../../../database/schema/index.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import type {
  CreateRefundRequestDto,
  ReviewRefundRequestDto,
} from '../dto/refund-request.dto.js';
import { PaymentRepository } from '../repositories/payment.repository.js';
import { RefundRequestRepository } from '../repositories/refund-request.repository.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';

export interface RefundRequestResponseDto {
  readonly refundRequestId: string;
  readonly paymentId: string;
  readonly requestedByUserId: string;
  readonly reviewedBySupportId: string | null;
  readonly reason: string;
  readonly status: RefundRequestStatus;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

function toRefundRequestResponse(
  record: RefundRequest,
): RefundRequestResponseDto {
  return {
    refundRequestId: record.refundRequestId,
    paymentId: record.paymentId,
    requestedByUserId: record.requestedByUserId,
    reviewedBySupportId: record.reviewedBySupportId,
    reason: record.reason,
    status: record.status,
    createdAt: record.createdAt.toISOString(),
    resolvedAt: record.resolvedAt ? record.resolvedAt.toISOString() : null,
  };
}

@Injectable()
export class RefundRequestsService {
  private readonly logger = new Logger(RefundRequestsService.name);

  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly paymentRepository: PaymentRepository,
    private readonly refundRequestRepository: RefundRequestRepository,
    private readonly paymentStateMachine: PaymentStateMachine,
    private readonly walletRepository: WalletRepository,
    private readonly walletsService: WalletsService,
    private readonly auditService: AuditService,
    @Optional()
    private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Customer submits a post-completion refund request (FR-27 / US-27a).
   * Validates ownership, `Completed` payment status, and prevents duplicate
   * `Pending` or `Approved` requests (`409 Conflict`). Re-submitting after a
   * prior `Rejected` request reopens that row back to `Pending` to satisfy
   * the database `UNIQUE(payment_id)` constraint without altering the schema.
   */
  async createRefundRequest(
    actor: AuthenticatedUser,
    paymentId: string,
    dto: CreateRefundRequestDto,
  ): Promise<RefundRequestResponseDto> {
    const payment = await this.paymentRepository.findById(paymentId);
    if (!payment) {
      throw new NotFoundException(`Payment "${paymentId}" was not found`);
    }

    if (payment.customerId !== actor.userId || payment.agentId !== null) {
      throw new ForbiddenException(
        'You can only request a refund for your own bill payment',
      );
    }

    if (payment.status !== 'Completed') {
      throw new ConflictException(
        'Only Completed payments are eligible for a customer refund request',
      );
    }

    const existing = await this.refundRequestRepository.findByPaymentId(
      payment.paymentId,
    );
    if (
      existing &&
      (existing.status === 'Pending' || existing.status === 'Approved')
    ) {
      throw new ConflictException(
        `A ${existing.status} refund request already exists for this payment`,
      );
    }

    const saved = await this.refundRequestRepository.save({
      ...(existing ? { refundRequestId: existing.refundRequestId } : {}),
      paymentId: payment.paymentId,
      requestedByUserId: actor.userId,
      reviewedBySupportId: null,
      reason: dto.reason,
      status: 'Pending',
      resolvedAt: null,
    });

    return toRefundRequestResponse(saved);
  }

  /**
   * Support Employee reviews (approves or rejects) a `Pending` refund request
   * inside a row-locked DB transaction (FR-27 / US-27b).
   *
   * - Rejection: updates request to `Rejected`, keeps payment `Completed`,
   *   logs `RefundRejection` inside `tx`, emits zero events.
   * - Approval: acquires `PaymentRepository.findForUpdate`, transitions
   *   `Completed -> Refunded` via the dedicated FR-27 state machine path,
   *   reverses wallet charge, fee income, and agent commission (`> 0.00`) via
   *   `WalletsService.refundCompletedPayment`, logs `RefundApproval` inside
   *   `tx`, commits, and emits `PAYMENT_EVENTS.FAILED` strictly after commit.
   */
  async reviewRefundRequest(
    actor: AuthenticatedUser,
    refundRequestId: string,
    dto: ReviewRefundRequestDto,
  ): Promise<RefundRequestResponseDto> {
    const initialRequest =
      await this.refundRequestRepository.findById(refundRequestId);
    if (!initialRequest) {
      throw new NotFoundException(
        `Refund request "${refundRequestId}" was not found`,
      );
    }

    if (initialRequest.status !== 'Pending') {
      throw new ConflictException(
        `Refund request has already been ${initialRequest.status}`,
      );
    }

    const resolvedAt = new Date();

    const resolution = await this.db.transaction(async (tx) => {
      const lockedPayment = await this.paymentRepository.findForUpdate(
        initialRequest.paymentId,
        tx,
      );
      if (!lockedPayment) {
        throw new NotFoundException(
          `Payment "${initialRequest.paymentId}" was not found`,
        );
      }

      const currentRequest = await this.refundRequestRepository.findById(
        refundRequestId,
        tx,
      );
      if (!currentRequest) {
        throw new NotFoundException(
          `Refund request "${refundRequestId}" was not found`,
        );
      }

      if (currentRequest.status !== 'Pending') {
        throw new ConflictException(
          `Refund request has already been ${currentRequest.status}`,
        );
      }

      if (dto.decision === 'Rejected') {
        const rejectedRequest = await this.refundRequestRepository.save(
          {
            refundRequestId: currentRequest.refundRequestId,
            paymentId: currentRequest.paymentId,
            requestedByUserId: currentRequest.requestedByUserId,
            reviewedBySupportId: actor.userId,
            reason: dto.reason,
            status: 'Rejected',
            createdAt: currentRequest.createdAt,
            resolvedAt,
          },
          tx,
        );

        await this.auditService.logAction(
          {
            actorRole: AUDIT_ACTOR_ROLES.Support,
            actorId: actor.userId,
            actionType: AUDIT_ACTION_TYPES.RefundRejection,
            targetEntity: AUDIT_TARGET_ENTITIES.RefundRequest,
            targetId: rejectedRequest.refundRequestId,
            reason: dto.reason,
            oldValue: {
              status: currentRequest.status,
              paymentStatus: lockedPayment.status,
            },
            newValue: {
              status: rejectedRequest.status,
              paymentId: lockedPayment.paymentId,
              paymentReference: lockedPayment.paymentReference,
              paymentStatus: lockedPayment.status,
              reviewedBySupportId: actor.userId,
            },
          },
          tx,
        );

        return {
          response: toRefundRequestResponse(rejectedRequest),
          postCommitEvent: null as PaymentFailedEvent | null,
        };
      }

      if (lockedPayment.status !== 'Completed') {
        throw new ConflictException(
          `Payment "${lockedPayment.paymentReference}" is no longer Completed (current status: ${lockedPayment.status})`,
        );
      }

      const refundedSnapshot =
        this.paymentStateMachine.transitionCompletedToRefundedForSupportApproval(
          lockedPayment,
          {
            refundRequest: currentRequest,
            reviewedBySupportId: actor.userId,
            reason: dto.reason,
          },
        );

      const fundingOwnerId = lockedPayment.agentId ?? lockedPayment.customerId;
      const fundingWallet = await this.walletRepository.findByUserId(
        fundingOwnerId,
        tx,
      );
      if (!fundingWallet) {
        throw new NotFoundException(
          `Funding wallet not found for user "${fundingOwnerId}"`,
        );
      }

      const totalAmount = toMoney(lockedPayment.totalAmount);
      const serviceFee = toMoney(lockedPayment.serviceFee);
      const agentCommission = toMoney(lockedPayment.agentCommission);

      await this.walletsService.refundCompletedPayment(
        fundingWallet.walletId,
        totalAmount,
        serviceFee,
        agentCommission,
        lockedPayment.paymentId,
        tx,
        {
          referenceCode: lockedPayment.paymentReference,
          actor: {
            actorRole: Role.Support,
            actorId: actor.userId,
          },
          reason: dto.reason,
        },
      );

      const approvedRequest = await this.refundRequestRepository.save(
        {
          refundRequestId: currentRequest.refundRequestId,
          paymentId: currentRequest.paymentId,
          requestedByUserId: currentRequest.requestedByUserId,
          reviewedBySupportId: actor.userId,
          reason: dto.reason,
          status: 'Approved',
          createdAt: currentRequest.createdAt,
          resolvedAt,
        },
        tx,
      );

      const updatedPayment = await this.paymentRepository.updateWithVersion(
        lockedPayment.paymentId,
        lockedPayment.version,
        {
          status: refundedSnapshot.status,
          failureReason: dto.reason,
          nextRetryAt: null,
        },
        tx,
      );
      if (!updatedPayment) {
        throw new ConflictException(
          'Concurrent payment state modification detected',
        );
      }

      await this.auditService.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.Support,
          actorId: actor.userId,
          actionType: AUDIT_ACTION_TYPES.RefundApproval,
          targetEntity: AUDIT_TARGET_ENTITIES.RefundRequest,
          targetId: approvedRequest.refundRequestId,
          reason: dto.reason,
          oldValue: {
            status: currentRequest.status,
            paymentStatus: lockedPayment.status,
          },
          newValue: {
            status: approvedRequest.status,
            paymentId: updatedPayment.paymentId,
            paymentReference: updatedPayment.paymentReference,
            paymentStatus: updatedPayment.status,
            refundedTotalAmount: totalAmount,
            reversedServiceFee: serviceFee,
            reversedAgentCommission: agentCommission,
            reviewedBySupportId: actor.userId,
          },
        },
        tx,
      );

      const postCommitEvent: PaymentFailedEvent = {
        paymentId: updatedPayment.paymentId,
        paymentReference: updatedPayment.paymentReference,
        customerId: updatedPayment.customerId,
        totalAmount,
        failureReason: dto.reason,
        failedAt: resolvedAt,
      };

      return {
        response: toRefundRequestResponse(approvedRequest),
        postCommitEvent,
      };
    });

    if (resolution.postCommitEvent !== null) {
      this.emitPostCommitRefundEvent(resolution.postCommitEvent);
    }

    return resolution.response;
  }

  private emitPostCommitRefundEvent(payload: PaymentFailedEvent): void {
    if (!this.eventEmitter) {
      this.logger.warn(
        `EventEmitter2 is not configured; skipped post-commit "${PAYMENT_EVENTS.FAILED}" event for refunded payment ${payload.paymentReference}`,
      );
      return;
    }

    try {
      this.eventEmitter.emit(PAYMENT_EVENTS.FAILED, payload);
    } catch (error) {
      this.logger.error(
        `Post-commit "${PAYMENT_EVENTS.FAILED}" emission failed for refunded payment ${payload.paymentReference}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
