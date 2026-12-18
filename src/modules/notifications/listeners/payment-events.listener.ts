import { Controller, Logger, UseFilters, UsePipes } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { PAYMENT_KAFKA_TOPICS } from '../../../common/messaging/kafka.config.js';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedNotificationEvent,
  type PaymentFailedNotificationEvent,
} from '../contracts/payment-events.contract.js';
import { NotificationsService } from '../notifications.service.js';
import {
  KafkaPoisonMessageFilter,
  PaymentCompletedWirePipe,
  PaymentFailedWirePipe,
} from '../pipes/payment-event-wire.pipes.js';

@Controller()
@UseFilters(new KafkaPoisonMessageFilter())
export class PaymentEventsListener {
  private readonly logger = new Logger(PaymentEventsListener.name);

  constructor(private readonly notificationsService: NotificationsService) {}

  @EventPattern(PAYMENT_KAFKA_TOPICS.COMPLETED)
  @UsePipes(new PaymentCompletedWirePipe())
  async onPaymentCompleted(
    @Payload() event: PaymentCompletedNotificationEvent,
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

  @EventPattern(PAYMENT_KAFKA_TOPICS.FAILED)
  @UsePipes(new PaymentFailedWirePipe())
  async onPaymentFailed(
    @Payload() event: PaymentFailedNotificationEvent,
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
