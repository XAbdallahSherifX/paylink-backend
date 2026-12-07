import { Module } from '@nestjs/common';
import { NotificationRepository } from './repositories/notification.repository.js';

@Module({
  providers: [NotificationRepository],
  exports: [NotificationRepository],
})
export class NotificationsModule {}
