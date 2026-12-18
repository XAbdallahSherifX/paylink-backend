import { InjectDrizzle } from '@nestjs/drizzle';
import {
  ConflictException,
  ForbiddenException,
  Inject,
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
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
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
import {
  PAYMENT_EVENT_PUBLISHER,
  type PaymentEventPublisher,
} from '../ports/payment-event-publisher.port.js';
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

const PG_UNIQUE_VIOLATION_CODE = '23505';

function isUniqueViolationError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;

  while (
    current !== null &&
    typeof current === 'object' &&
    !visited.has(current) &&
    depth < 6
  ) {
    visited.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === PG_UNIQUE_VIOLATION_CODE) {
      return true;
    }
    current = candidate.cause;
    depth += 1;
  }

  return false;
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
    @Optional()
    @Inject(PAYMENT_EVENT_PUBLISHER)
    private readonly paymentEventPublisher?: PaymentEventPublisher,
    @Optional()
    private readonly userRepository?: UserRepository,
  ) {}

  /**
   * Customer or Agent submits a post-completion refund request (FR-27 / US-27a,
   * Product Owner Decision B). Validates funding-owner ownership inside a
   * row-locked transaction, enforces `Completed` payment status, prevents
   * duplicate `Pending`/`Approved` requests (`409 Conflict`), and translates
   * concurrent PostgreSQL `23505` races cleanly to `409 Conflict`.
   */
  async createRefundRequest(
    actor: AuthenticatedUser,
    paymentId: string,
    dto: CreateRefundRequestDto,
  ): Promise<RefundRequestResponseDto> {
    try {
      const saved = await this.db.transaction(async (tx) => {
        const payment = await this.paymentRepository.findForUpdate(
          paymentId,
          tx,
        );
        if (!payment) {
          throw new NotFoundException(`Payment "${paymentId}" was not found`);
        }

        if (actor.role === Role.Customer) {
          if (payment.agentId !== null || payment.customerId !== actor.userId) {
            throw new ForbiddenException(
              'You can only request a refund for your own bill payment',
            );
          }
        } else if (actor.role === Role.Agent) {
          if (payment.agentId !== actor.userId) {
            throw new ForbiddenException(
              'Agents can only request a refund for their own Agent-funded bill payment',
            );
          }
        } else {
          throw new ForbiddenException(
            'Only owning Customers and Agents can submit refund requests',
          );
        }

        if (payment.status !== 'Completed') {
          throw new ConflictException(
            'Only Completed payments are eligible for a customer refund request',
          );
        }

        const existing = await this.refundRequestRepository.findByPaymentId(
          payment.paymentId,
          tx,
        );
        if (
          existing &&
          (existing.status === 'Pending' || existing.status === 'Approved')
        ) {
          throw new ConflictException(
            `A ${existing.status} refund request already exists for this payment`,
          );
        }

        return this.refundRequestRepository.save(
          {
            ...(existing ? { refundRequestId: existing.refundRequestId } : {}),
            paymentId: payment.paymentId,
            requestedByUserId: actor.userId,
            reviewedBySupportId: null,
            reason: dto.reason,
            status: 'Pending',
            resolvedAt: null,
          },
          tx,
        );
      });

      return toRefundRequestResponse(saved);
    } catch (error) {
      if (isUniqueViolationError(error)) {
        throw new ConflictException(
          'A refund request already exists for this payment',
        );
      }
      throw error;
    }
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

      if (actor.userId === currentRequest.requestedByUserId) {
        throw new ForbiddenException(
          'You cannot approve or reject your own refund request',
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
              requesterReason: currentRequest.reason,
              paymentStatus: lockedPayment.status,
            },
            newValue: {
              status: rejectedRequest.status,
              paymentId: lockedPayment.paymentId,
              paymentReference: lockedPayment.paymentReference,
              paymentStatus: lockedPayment.status,
              supportReviewReason: dto.reason,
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
            requesterReason: currentRequest.reason,
            paymentStatus: lockedPayment.status,
          },
          newValue: {
            status: approvedRequest.status,
            paymentId: updatedPayment.paymentId,
            paymentReference: updatedPayment.paymentReference,
            paymentStatus: updatedPayment.status,
            requestedByUserId: currentRequest.requestedByUserId,
            fundingWalletId: fundingWallet.walletId,
            refundedTotalAmount: totalAmount,
            reversedServiceFee: serviceFee,
            reversedAgentCommission: agentCommission,
            supportReviewReason: dto.reason,
            reviewedBySupportId: actor.userId,
          },
        },
        tx,
      );

      const refundNotificationReason =
        updatedPayment.agentId !== null
          ? `Support-approved post-completion refund processed to the funding wallet: ${dto.reason}`
          : dto.reason;

      let customerMobile: string | null | undefined;
      let customerEmail: string | null | undefined;
      if (
        updatedPayment.agentId === null &&
        this.userRepository &&
        typeof this.userRepository.findById === 'function'
      ) {
        try {
          const customer = await this.userRepository.findById(
            updatedPayment.customerId,
            tx,
          );
          if (customer) {
            customerMobile = customer.phoneNumber;
            customerEmail = customer.email;
          }
        } catch (error) {
          this.logger.warn(
            `Failed to load customer contact for FR-27 refund event on payment ${updatedPayment.paymentReference}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      const postCommitEvent: PaymentFailedEvent = {
        paymentId: updatedPayment.paymentId,
        paymentReference: updatedPayment.paymentReference,
        customerId: updatedPayment.customerId,
        totalAmount,
        failureReason: refundNotificationReason,
        failedAt: resolvedAt,
        ...(customerMobile !== undefined ? { customerMobile } : {}),
        ...(customerEmail !== undefined ? { customerEmail } : {}),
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
    if (!this.paymentEventPublisher && !this.eventEmitter) {
      this.logger.warn(
        `No event publisher or EventEmitter2 configured; skipped post-commit "${PAYMENT_EVENTS.FAILED}" event for refunded payment ${payload.paymentReference}`,
      );
      return;
    }

    if (this.paymentEventPublisher) {
      try {
        this.paymentEventPublisher.publishFailed(payload);
      } catch (error) {
        this.logger.error(
          `Post-commit PaymentEventPublisher failed for refunded payment ${payload.paymentReference}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }

    if (this.eventEmitter) {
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
}
