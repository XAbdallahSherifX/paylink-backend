import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedNotificationEvent,
  type PaymentFailedNotificationEvent,
} from '../contracts/payment-events.contract.js';
import { NotificationsService } from '../notifications.service.js';

@Injectable()
export class PaymentEventsListener {
  private readonly logger = new Logger(PaymentEventsListener.name);

  constructor(private readonly notificationsService: NotificationsService) {}

  @OnEvent(PAYMENT_EVENTS.COMPLETED, { async: true })
  async onPaymentCompleted(
    event: PaymentCompletedNotificationEvent,
  ): Promise<void> {
    try {
      await this.notificationsService.handlePaymentCompleted(event);
    } catch (error) {
      this.logger.error(
        `Failed handling "${PAYMENT_EVENTS.COMPLETED}" for payment ${event.paymentReference}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  @OnEvent(PAYMENT_EVENTS.FAILED, { async: true })
  async onPaymentFailed(
    event: PaymentFailedNotificationEvent,
  ): Promise<void> {
    try {
      await this.notificationsService.handlePaymentFailed(event);
    } catch (error) {
      this.logger.error(
        `Failed handling "${PAYMENT_EVENTS.FAILED}" for payment ${event.paymentReference}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
