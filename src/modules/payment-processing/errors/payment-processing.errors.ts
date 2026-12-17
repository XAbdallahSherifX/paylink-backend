import { ConflictException } from '@nestjs/common';
import type { PaymentStatus } from '../../../database/schema/index.js';

export type PaymentProcessingErrorCode =
  'INVALID_STATE_TRANSITION' | 'IDEMPOTENCY_CONFLICT';

/**
 * Pure domain error thrown when a payment lifecycle state transition is not
 * permitted by `PaymentStateMachine`.
 *
 * Kept independent of NestJS HTTP exceptions so services, webhook processors,
 * and reconciliation flows can decide whether to log/ignore conflicting events
 * or map the domain violation to an API error.
 */
export class InvalidStateTransitionError extends Error {
  readonly code: PaymentProcessingErrorCode = 'INVALID_STATE_TRANSITION';
  readonly fromStatus: PaymentStatus;
  readonly toStatus: PaymentStatus;

  constructor(
    fromStatus: PaymentStatus,
    toStatus: PaymentStatus,
    message = `Invalid payment state transition from "${fromStatus}" to "${toStatus}"`,
  ) {
    super(message);
    this.name = 'InvalidStateTransitionError';
    this.fromStatus = fromStatus;
    this.toStatus = toStatus;
  }
}

/**
 * HTTP 409 Conflict exception raised when an idempotency key is reused with
 * different payment details or collides with another account's existing key
 * (FR-10, Hard Case 1).
 */
export class IdempotencyConflictException extends ConflictException {
  readonly code = 'IDEMPOTENCY_CONFLICT' as const;

  constructor(
    message = 'Idempotency key was already used with different payment details',
  ) {
    super({
      statusCode: 409,
      error: 'Conflict',
      code: 'IDEMPOTENCY_CONFLICT',
      message,
    });
  }
}
