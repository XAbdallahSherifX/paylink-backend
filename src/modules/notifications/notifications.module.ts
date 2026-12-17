import { Module } from '@nestjs/common';
import { NotificationsRetryCron } from './cron/notifications-retry.cron.js';
import { PaymentEventsListener } from './listeners/payment-events.listener.js';
import { NotificationsService } from './notifications.service.js';
import {
  PUSH_PROVIDER,
  SMS_PROVIDER,
} from './ports/notification-provider.port.js';
import {
  StubPushNotificationProvider,
  StubSmsNotificationProvider,
} from './providers/stub-notification.providers.js';
import {
  DrizzleNotificationRepository,
  NotificationRepository,
} from './repositories/notification.repository.js';

@Module({
  providers: [
    {
      provide: NotificationRepository,
      useClass: DrizzleNotificationRepository,
    },
    {
      provide: SMS_PROVIDER,
      useClass: StubSmsNotificationProvider,
    },
    {
      provide: PUSH_PROVIDER,
      useClass: StubPushNotificationProvider,
    },
    NotificationsService,
    PaymentEventsListener,
    NotificationsRetryCron,
  ],
  exports: [NotificationsService, NotificationRepository],
})
export class NotificationsModule {}
