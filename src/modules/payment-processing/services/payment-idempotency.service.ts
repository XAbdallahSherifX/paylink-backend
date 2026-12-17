import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { toMoney } from '../../../common/utils/money.util.js';
import type { DbExecutor } from '../../../database/db.types.js';
import type { Payment, PaymentStatus } from '../../../database/schema/index.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import type { CreatePaymentDto } from '../dto/create-payment.dto.js';
import { IdempotencyConflictException } from '../errors/payment-processing.errors.js';
import { PaymentAttemptRepository } from '../repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../repositories/payment.repository.js';

const PG_UNIQUE_VIOLATION_CODE = '23505';
export const PAYMENTS_IDEMPOTENCY_UNIQUE_CONSTRAINT =
  'payments_idempotency_key_unique';

const IDEMPOTENCY_UNIQUE_CONSTRAINTS = new Set<string>([
  PAYMENTS_IDEMPOTENCY_UNIQUE_CONSTRAINT,
  'payments_customer_idempotency_key_uidx',
]);

export const PAYMENT_REQUEST_HASH_PREFIX = 'PaymentRequest:' as const;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

export interface PaymentResultSummaryDto {
  readonly paymentId: string;
  readonly paymentReference: string;
  readonly idempotencyKey: string;
  readonly customerId: string;
  readonly agentId: string | null;
  readonly serviceId: string;
  readonly customerIdentifier: string;
  readonly billAmount: string;
  readonly serviceFee: string;
  readonly agentCommission: string;
  readonly totalAmount: string;
  readonly status: PaymentStatus;
  readonly failureReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type PaymentIdempotencyCheckResult =
  | {
      readonly isDuplicate: false;
      readonly requestPayloadHash: string;
    }
  | {
      readonly isDuplicate: true;
      readonly requestPayloadHash: string;
      readonly payment: Payment;
      readonly result: PaymentResultSummaryDto;
    };

export interface PersistedPaymentFingerprintInput {
  readonly initiatorUserId: string;
  readonly billerId: string;
  readonly serviceId: string;
  readonly customerIdentifier: string;
  readonly billAmount: string;
}

function sha256Hex(canonicalPayload: string): string {
  return crypto
    .createHash('sha256')
    .update(canonicalPayload, 'utf8')
    .digest('hex');
}

function constantTimeHashEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Computes a deterministic SHA-256 hex digest over all canonicalized
 * `CreatePaymentDto` fields scoped to `initiatorUserId`.
 *
 * Keys are serialized in fixed alphabetical order, `billAmount` is normalized
 * via `toMoney(...)` (exact 2-decimal EGP), and omitted/`undefined`
 * `customerMobileNumber` normalizes to `null`.
 */
export function computePaymentRequestPayloadHash(
  initiatorUserId: string,
  dto: CreatePaymentDto,
): string {
  const normalizedMobile = dto.customerMobileNumber?.trim();
  const canonical = JSON.stringify({
    billAmount: toMoney(dto.billAmount),
    billerId: dto.billerId.trim(),
    customerIdentifier: dto.customerIdentifier.trim(),
    customerMobileNumber:
      normalizedMobile && normalizedMobile.length > 0 ? normalizedMobile : null,
    initiatorUserId: initiatorUserId.trim(),
    serviceId: dto.serviceId.trim(),
  });

  return sha256Hex(canonical);
}

/**
 * Computes a deterministic SHA-256 hex digest over the payment attributes
 * persisted directly in PostgreSQL (`payments` + `biller_services.biller_id`).
 */
export function computePersistedPaymentFingerprintHash(
  input: PersistedPaymentFingerprintInput,
): string {
  const canonical = JSON.stringify({
    billAmount: toMoney(input.billAmount),
    billerId: input.billerId.trim(),
    customerIdentifier: input.customerIdentifier.trim(),
    initiatorUserId: input.initiatorUserId.trim(),
    serviceId: input.serviceId.trim(),
  });

  return sha256Hex(canonical);
}

/**
 * Formats a request payload hash for persistence in
 * `payment_attempts.request_payload_hash` (`varchar(128)`), distinguishing
 * initial payment requests from `AsyncCallback:` and `ReQuery:` entries.
 */
export function formatPaymentAttemptRequestHash(
  requestPayloadHash: string,
): string {
  return `${PAYMENT_REQUEST_HASH_PREFIX}${requestPayloadHash}`;
}

function extractRecordedPaymentRequestHash(rawHash: string): string | null {
  const trimmed = rawHash.trim();
  if (trimmed.startsWith(PAYMENT_REQUEST_HASH_PREFIX)) {
    const digest = trimmed.slice(PAYMENT_REQUEST_HASH_PREFIX.length);
    return SHA256_HEX_REGEX.test(digest) ? digest : null;
  }
  return SHA256_HEX_REGEX.test(trimmed) ? trimmed : null;
}

/**
 * Maps a persisted `Payment` row to a canonical customer/agent-facing result
 * with exact 2-decimal EGP monetary strings.
 */
export function toPaymentResultSummary(
  payment: Payment,
): PaymentResultSummaryDto {
  return {
    paymentId: payment.paymentId,
    paymentReference: payment.paymentReference,
    idempotencyKey: payment.idempotencyKey,
    customerId: payment.customerId,
    agentId: payment.agentId,
    serviceId: payment.serviceId,
    customerIdentifier: payment.customerIdentifier,
    billAmount: toMoney(payment.billAmount),
    serviceFee: toMoney(payment.serviceFee),
    agentCommission: toMoney(payment.agentCommission),
    totalAmount: toMoney(payment.totalAmount),
    status: payment.status,
    failureReason: payment.failureReason,
    createdAt: payment.createdAt.toISOString(),
    updatedAt: payment.updatedAt.toISOString(),
  };
}

/**
 * Detects PostgreSQL unique-constraint violations (`23505`) caused by
 * concurrent duplicate `idempotency_key` inserts on `payments`, walking nested
 * driver error `.cause` chains safely.
 */
export function isPaymentIdempotencyUniqueViolation(error: unknown): boolean {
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
    const candidate = current as {
      code?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };

    if (candidate.code === PG_UNIQUE_VIOLATION_CODE) {
      if (typeof candidate.constraint === 'string') {
        return IDEMPOTENCY_UNIQUE_CONSTRAINTS.has(candidate.constraint);
      }
      return true;
    }

    current = candidate.cause;
    depth += 1;
  }

  return false;
}

@Injectable()
export class PaymentIdempotencyService {
  constructor(
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentAttemptRepository: PaymentAttemptRepository,
    private readonly billerServiceRepository: BillerServiceRepository,
  ) {}

  /**
   * Checks whether `dto.idempotencyKey` has already been processed for
   * `initiatorUserId` (FR-10, Hard Case 1).
   *
   * - If no payment exists, returns `{ isDuplicate: false, requestPayloadHash }`.
   * - If an existing payment belongs to the same initiator and matches the
   *   canonical request fingerprint (plus any recorded attempt request hash),
   *   returns `{ isDuplicate: true, payment, result }` without side effects.
   * - If owned by another account or carrying different payment details, throws
   *   `IdempotencyConflictException` (HTTP 409 Conflict).
   */
  async checkIdempotency(
    initiatorUserId: string,
    dto: CreatePaymentDto,
    tx?: DbExecutor,
  ): Promise<PaymentIdempotencyCheckResult> {
    const normalizedInitiatorId = initiatorUserId.trim();
    const normalizedKey = dto.idempotencyKey.trim();
    const requestPayloadHash = computePaymentRequestPayloadHash(
      normalizedInitiatorId,
      dto,
    );

    const existing = await this.paymentRepository.findByIdempotencyKey(
      normalizedKey,
      tx,
    );
    if (!existing) {
      return {
        isDuplicate: false,
        requestPayloadHash,
      };
    }

    return this.verifyExistingPaymentMatch(
      existing,
      normalizedInitiatorId,
      dto,
      requestPayloadHash,
      tx,
    );
  }

  /**
   * Resolves a concurrent insert race when two requests carrying the same
   * `idempotencyKey` race past the initial lookup and the loser triggers
   * PostgreSQL `23505` on `payments_idempotency_key_unique`.
   *
   * Rethrows non-idempotency errors untouched. Otherwise re-fetches the
   * committed payment and either returns the original payment replay or throws
   * `IdempotencyConflictException` (409 Conflict) — never HTTP 500.
   */
  async resolveConcurrentInsertConflict(
    initiatorUserId: string,
    dto: CreatePaymentDto,
    error: unknown,
    tx?: DbExecutor,
  ): Promise<Extract<PaymentIdempotencyCheckResult, { isDuplicate: true }>> {
    if (!isPaymentIdempotencyUniqueViolation(error)) {
      throw error;
    }

    const resolution = await this.checkIdempotency(initiatorUserId, dto, tx);
    if (!resolution.isDuplicate) {
      throw new IdempotencyConflictException(
        'Concurrent idempotency conflict detected; please retry the request',
      );
    }

    return resolution;
  }

  private async verifyExistingPaymentMatch(
    existing: Payment,
    normalizedInitiatorId: string,
    dto: CreatePaymentDto,
    requestPayloadHash: string,
    tx?: DbExecutor,
  ): Promise<Extract<PaymentIdempotencyCheckResult, { isDuplicate: true }>> {
    const existingInitiatorId = existing.agentId ?? existing.customerId;
    if (existingInitiatorId !== normalizedInitiatorId) {
      throw new IdempotencyConflictException(
        'Idempotency key has already been used',
      );
    }

    const existingService = await this.billerServiceRepository.findById(
      existing.serviceId,
      tx,
    );
    if (!existingService) {
      throw new IdempotencyConflictException(
        'Idempotency key was already used with different payment details',
      );
    }

    const existingFingerprint = computePersistedPaymentFingerprintHash({
      initiatorUserId: existingInitiatorId,
      billerId: existingService.billerId,
      serviceId: existing.serviceId,
      customerIdentifier: existing.customerIdentifier,
      billAmount: existing.billAmount,
    });
    const incomingFingerprint = computePersistedPaymentFingerprintHash({
      initiatorUserId: normalizedInitiatorId,
      billerId: dto.billerId,
      serviceId: dto.serviceId,
      customerIdentifier: dto.customerIdentifier,
      billAmount: dto.billAmount,
    });

    if (!constantTimeHashEquals(existingFingerprint, incomingFingerprint)) {
      throw new IdempotencyConflictException(
        'Idempotency key was already used with different payment details',
      );
    }

    const attempts = await this.paymentAttemptRepository.findByPaymentId(
      existing.paymentId,
      tx,
    );
    const recordedRequestHash = attempts
      .map((attempt) =>
        extractRecordedPaymentRequestHash(attempt.requestPayloadHash),
      )
      .find((hash): hash is string => hash !== null);

    if (
      recordedRequestHash !== undefined &&
      !constantTimeHashEquals(recordedRequestHash, requestPayloadHash)
    ) {
      throw new IdempotencyConflictException(
        'Idempotency key was already used with different payment details',
      );
    }

    return {
      isDuplicate: true,
      requestPayloadHash,
      payment: existing,
      result: toPaymentResultSummary(existing),
    };
  }
}
