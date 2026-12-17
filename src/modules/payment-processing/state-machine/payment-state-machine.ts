import { Injectable } from '@nestjs/common';
import type {
  Payment,
  PaymentStatus,
  RefundRequest,
} from '../../../database/schema/index.js';
import { InvalidStateTransitionError } from '../errors/payment-processing.errors.js';

export interface SupportRefundApprovalTransitionContext {
  readonly refundRequest: RefundRequest;
  readonly reviewedBySupportId: string;
  readonly reason: string;
}

/**
 * Terminal payment states under ordinary payment lifecycle rules (FR-11).
 */
export const TERMINAL_PAYMENT_STATUSES: ReadonlySet<PaymentStatus> =
  new Set<PaymentStatus>(['Completed', 'Rejected', 'Refunded']);

/**
 * Authoritative ordinary payment lifecycle transition graph matching
 * `docs/design/payment-lifecycle-diagram.mmd` and FR-11:
 *
 * - Initiated    -> FundsHeld | Rejected
 * - FundsHeld    -> SentToBiller
 * - SentToBiller -> Completed | Failed | Unknown
 * - Unknown      -> Completed | Failed
 * - Failed       -> Refunded
 * - Completed    -> (terminal; ordinary transitions disallowed)
 * - Rejected     -> (terminal; ordinary transitions disallowed)
 * - Refunded     -> (terminal; ordinary transitions disallowed)
 *
 * FR-27 limitation:
 * The `Completed -> Refunded` post-completion refund path is intentionally NOT
 * permitted here because the database-backed Support authorization, `Pending -> Approved`
 * `RefundRequest` workflow, and post-completion ledger reversal mechanism do not yet
 * exist. Do not introduce boolean bypass flags or trust unverified in-memory objects;
 * that exception must be wired through a dedicated transactionally authorized FR-27
 * workflow once implemented.
 */
const ALLOWED_PAYMENT_TRANSITIONS: ReadonlyMap<
  PaymentStatus,
  ReadonlySet<PaymentStatus>
> = new Map<PaymentStatus, ReadonlySet<PaymentStatus>>([
  ['Initiated', new Set<PaymentStatus>(['FundsHeld', 'Rejected'])],
  ['FundsHeld', new Set<PaymentStatus>(['SentToBiller'])],
  ['SentToBiller', new Set<PaymentStatus>(['Completed', 'Failed', 'Unknown'])],
  ['Unknown', new Set<PaymentStatus>(['Completed', 'Failed'])],
  ['Failed', new Set<PaymentStatus>(['Refunded'])],
  ['Completed', new Set<PaymentStatus>()],
  ['Rejected', new Set<PaymentStatus>()],
  ['Refunded', new Set<PaymentStatus>()],
]);

@Injectable()
export class PaymentStateMachine {
  /**
   * Returns `true` only when `fromStatus -> toStatus` is one of the nine
   * allowed ordinary lifecycle transitions.
   */
  canTransition(fromStatus: PaymentStatus, toStatus: PaymentStatus): boolean {
    const allowedTargets = ALLOWED_PAYMENT_TRANSITIONS.get(fromStatus);
    return allowedTargets?.has(toStatus) ?? false;
  }

  /**
   * Returns `true` when `status` is an ordinary terminal payment state
   * (`Completed`, `Rejected`, or `Refunded`).
   */
  isTerminalStatus(status: PaymentStatus): boolean {
    return TERMINAL_PAYMENT_STATUSES.has(status);
  }

  /**
   * Validates that `fromStatus -> toStatus` is permitted under ordinary
   * lifecycle rules, throwing `InvalidStateTransitionError` otherwise.
   */
  assertTransition(fromStatus: PaymentStatus, toStatus: PaymentStatus): void {
    if (!this.canTransition(fromStatus, toStatus)) {
      throw new InvalidStateTransitionError(fromStatus, toStatus);
    }
  }

  /**
   * Applies an allowed ordinary lifecycle transition and returns a new `Payment`
   * snapshot with the updated `status` without mutating the input `payment`.
   *
   * Throws `InvalidStateTransitionError` if the transition is disallowed.
   */
  transition(payment: Payment, toStatus: PaymentStatus): Payment {
    this.assertTransition(payment.status, toStatus);
    return {
      ...payment,
      status: toStatus,
    };
  }

  /**
   * Dedicated FR-27 Support-approved exception permitting `Completed -> Refunded`
   * strictly within an authorized Support review transaction backed by a linked
   * `Pending` `RefundRequest` and non-blank approval reason.
   *
   * Ordinary transitions (`canTransition('Completed', 'Refunded')`) remain
   * strictly disallowed.
   */
  transitionCompletedToRefundedForSupportApproval(
    payment: Payment,
    context: SupportRefundApprovalTransitionContext,
  ): Payment {
    if (payment.status !== 'Completed') {
      throw new InvalidStateTransitionError(payment.status, 'Refunded');
    }

    if (
      context.refundRequest.paymentId !== payment.paymentId ||
      context.refundRequest.status !== 'Pending' ||
      context.reviewedBySupportId.trim().length === 0 ||
      context.reason.trim().length === 0
    ) {
      throw new InvalidStateTransitionError(payment.status, 'Refunded');
    }

    return {
      ...payment,
      status: 'Refunded',
    };
  }
}
