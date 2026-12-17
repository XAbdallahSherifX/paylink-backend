import { Inject, Injectable, Optional } from '@nestjs/common';
import type {
  PaymentCompletedNotificationEvent,
  PaymentFailedNotificationEvent,
} from './contracts/payment-events.contract.js';
import {
  EMAIL_PROVIDER,
  PUSH_PROVIDER,
  SMS_PROVIDER,
  type NotificationProvider,
} from './ports/notification-provider.port.js';
import { NotificationRepository } from './repositories/notification.repository.js';

@Injectable()
export class NotificationsService {
  constructor(
    protected readonly notificationRepository: NotificationRepository,
    @Inject(SMS_PROVIDER)
    protected readonly smsProvider: NotificationProvider,
    @Inject(PUSH_PROVIDER)
    protected readonly pushProvider: NotificationProvider,
    @Optional()
    @Inject(EMAIL_PROVIDER)
    protected readonly emailProvider?: NotificationProvider,
  ) {}

  async handlePaymentCompleted(
    _event: PaymentCompletedNotificationEvent,
  ): Promise<void> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }

  async handlePaymentFailed(
    _event: PaymentFailedNotificationEvent,
  ): Promise<void> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }

  async processRetries(): Promise<void> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }
}
