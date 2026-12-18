import type { DbExecutor } from '../../../database/db.types.js';
import type { Payment, PaymentStatus } from '../../../database/schema/index.js';
import type { CanonicalBillerErrorCode } from '../errors/biller-error.types.js';

/**
 * DI token for the `PaymentsService` finalization port (Member 4 integration boundary).
 *
 * Integration contract for Member 4 (`PaymentProcessingModule` / `PaymentsService`):
 * 1. Register `{ provide: PAYMENT_FINALIZATION_PORT, useExisting: PaymentsService }`
 *    so both `BillerCallbacksService` (`AsyncCallback`) and `RequeryPaymentCommand`
 *    (`ReQuery`) forward verified biller outcomes into `PaymentsService`.
 * 2. Both methods receive the active Drizzle transaction (`tx`) so payment status
 *    updates, wallet hold capture/release ledger writes, `PaymentAttempt` logging,
 *    and audit entries commit atomically together.
 * 3. When an initial live biller `pay()` call times out (10s deadline), `PaymentsService`
 *    should persist:
 *      - `PaymentAttempt` with `outcome: 'Timeout'` and `attemptedAt: timeoutAt`
 *      - `payments.status = 'Unknown'`, `retryCount = 0`, and
 *        `nextRetryAt = computeInitialRequeryAt(timeoutAt)` (`timeoutAt + 1 min`).
 */
export const PAYMENT_FINALIZATION_PORT = Symbol('PAYMENT_FINALIZATION_PORT');

export type BillerExchangeType = 'AsyncCallback' | 'ReQuery';

export interface FinalizeConfirmedPaymentInput {
  readonly payment: Payment;
  readonly paymentReference: string;
  readonly billerTransactionId: string | null;
  readonly exchangeType: BillerExchangeType;
  readonly confirmedAt: Date;
  /**
   * When true inside a caller-managed transaction, `PaymentsService` returns
   * `publishPostCommitEvent` instead of publishing inside the uncommitted `tx`.
   */
  readonly deferEventPublish?: boolean;
}

export interface FinalizeFailedPaymentInput {
  readonly payment: Payment;
  readonly paymentReference: string;
  readonly billerTransactionId: string | null;
  readonly canonicalErrorCode: CanonicalBillerErrorCode;
  readonly customerSafeReason: string;
  readonly rawBillerErrorCode: string | null;
  readonly exchangeType: BillerExchangeType;
  readonly failedAt: Date;
  /**
   * When true inside a caller-managed transaction, `PaymentsService` returns
   * `publishPostCommitEvent` instead of publishing inside the uncommitted `tx`.
   */
  readonly deferEventPublish?: boolean;
}

export interface PaymentFinalizationOutcome {
  readonly paymentStatus: PaymentStatus;
  /**
   * Set to `true` if `PaymentsService` detected a concurrent finalization race
   * (e.g. optimistic-lock version mismatch) and the payment was already terminal.
   */
  readonly alreadyFinalized?: boolean;
  /**
   * Callback returned when `deferEventPublish: true` so the transaction owner
   * can emit `payment.completed` / `payment.failed` strictly after DB commit.
   */
  readonly publishPostCommitEvent?: () => void;
}

export interface IPaymentFinalizationPort {
  /**
   * Transitions a `SentToBiller` or `Unknown` payment to `Completed`, captures
   * held wallet funds (Debit + Fee + Agent Commission if applicable), clears
   * `nextRetryAt = null`, and emits `payment.completed`.
   */
  finalizeConfirmedPayment(
    input: FinalizeConfirmedPaymentInput,
    tx?: DbExecutor,
  ): Promise<PaymentFinalizationOutcome>;

  /**
   * Transitions a `SentToBiller` or `Unknown` payment to `Failed` (releasing /
   * refunding held wallet funds), persists customer-safe `failureReason`, clears
   * `nextRetryAt = null`, and emits `payment.failed`.
   */
  finalizeFailedPayment(
    input: FinalizeFailedPaymentInput,
    tx?: DbExecutor,
  ): Promise<PaymentFinalizationOutcome>;
}
