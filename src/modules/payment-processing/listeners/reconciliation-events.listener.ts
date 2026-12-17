import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  RECONCILIATION_EVENTS,
  type ReconciliationPaymentConfirmedEvent,
  type ReconciliationPaymentMissingEvent,
} from '../../../common/constants/events.js';
import { PaymentRepository } from '../repositories/payment.repository.js';
import { PaymentsService } from '../services/payments.service.js';

/**
 * Listens for nightly reconciliation resolution events emitted by the
 * Reconciliation module (FR-26) and resolves `Unknown` payments by delegating
 * directly to `PaymentsService`'s row-locked serialized outcome handlers.
 *
 * `RECONCILIATION_EVENTS.DISCREPANCY_DETECTED` is intentionally not handled
 * here because discrepancies require manual Support/Admin review and must never
 * automatically charge or refund funds.
 */
@Injectable()
export class ReconciliationEventsListener {
  private readonly logger = new Logger(ReconciliationEventsListener.name);

  constructor(
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentsService: PaymentsService,
  ) {}

  @OnEvent(RECONCILIATION_EVENTS.PAYMENT_CONFIRMED, { suppressErrors: false })
  async handlePaymentConfirmed(
    event: ReconciliationPaymentConfirmedEvent,
  ): Promise<void> {
    const payment = await this.paymentRepository.findById(event.paymentId);
    if (!payment) {
      this.logger.warn(
        `Ignoring ${RECONCILIATION_EVENTS.PAYMENT_CONFIRMED} for unknown paymentId "${event.paymentId}" (file ${event.fileId})`,
      );
      return;
    }

    if (payment.status !== 'Unknown') {
      this.logger.log(
        `Ignoring ${RECONCILIATION_EVENTS.PAYMENT_CONFIRMED} for payment ${payment.paymentReference}: status is "${payment.status}" (expected "Unknown")`,
      );
      return;
    }

    await this.paymentsService.handleCallback(event.paymentId, 'success', {
      billerTransactionId: event.billerReference,
    });
  }

  @OnEvent(RECONCILIATION_EVENTS.PAYMENT_MISSING, { suppressErrors: false })
  async handlePaymentMissing(
    event: ReconciliationPaymentMissingEvent,
  ): Promise<void> {
    const payment = await this.paymentRepository.findById(event.paymentId);
    if (!payment) {
      this.logger.warn(
        `Ignoring ${RECONCILIATION_EVENTS.PAYMENT_MISSING} for unknown paymentId "${event.paymentId}" (file ${event.fileId})`,
      );
      return;
    }

    if (payment.status !== 'Unknown') {
      this.logger.log(
        `Ignoring ${RECONCILIATION_EVENTS.PAYMENT_MISSING} for payment ${payment.paymentReference}: status is "${payment.status}" (expected "Unknown")`,
      );
      return;
    }

    await this.paymentsService.handleFailedOutcome(
      event.paymentId,
      `Payment ${event.paymentReference} was definitively absent from settlement file ${event.fileId} and refunded.`,
    );
  }
}
