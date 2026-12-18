import { Module } from '@nestjs/common';
import {
  DEFAULT_NOTIFICATION_RETRY_DELAYS_MS,
  NOTIFICATION_RETRY_DELAYS_MS,
} from './constants/notifications.constants.js';
import { NotificationsRetryCron } from './cron/notifications-retry.cron.js';
import { PaymentEventsListener } from './listeners/payment-events.listener.js';
import { NotificationsService } from './notifications.service.js';
import {
  PUSH_PROVIDER,
  SMS_PROVIDER,
} from './ports/notification-provider.port.js';
import {
  LogPushNotificationProvider,
  LogSmsNotificationProvider,
} from './providers/log-notification.providers.js';
import {
  DrizzleNotificationRepository,
  NotificationRepository,
} from './repositories/notification.repository.js';

@Module({
  controllers: [PaymentEventsListener],
  providers: [
    {
      provide: NotificationRepository,
      useClass: DrizzleNotificationRepository,
    },
    {
      provide: SMS_PROVIDER,
      useClass: LogSmsNotificationProvider,
    },
    {
      provide: PUSH_PROVIDER,
      useClass: LogPushNotificationProvider,
    },
    {
      provide: NOTIFICATION_RETRY_DELAYS_MS,
      useValue: DEFAULT_NOTIFICATION_RETRY_DELAYS_MS,
    },
    NotificationsService,
    NotificationsRetryCron,
  ],
  exports: [NotificationsService, NotificationRepository],
})
export class NotificationsModule {}
