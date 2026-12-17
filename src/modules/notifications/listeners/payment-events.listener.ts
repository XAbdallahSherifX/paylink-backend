import { Injectable } from '@nestjs/common';
import type {
  PaymentCompletedNotificationEvent,
  PaymentFailedNotificationEvent,
} from '../contracts/payment-events.contract.js';
import { NotificationsService } from '../notifications.service.js';

@Injectable()
export class PaymentEventsListener {
  constructor(protected readonly notificationsService: NotificationsService) {}

  async onPaymentCompleted(
    _event: PaymentCompletedNotificationEvent,
  ): Promise<void> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }

  async onPaymentFailed(
    _event: PaymentFailedNotificationEvent,
  ): Promise<void> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }
}
