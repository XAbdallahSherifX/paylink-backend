import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { NotificationsService } from '../notifications.service.js';

@Injectable()
export class NotificationsRetryCron {
  private readonly logger = new Logger(NotificationsRetryCron.name);

  constructor(private readonly notificationsService: NotificationsService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async handleRetries(): Promise<void> {
    try {
      await this.notificationsService.processRetries();
    } catch (error) {
      this.logger.error(
        'Notification retry cron sweep failed',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
