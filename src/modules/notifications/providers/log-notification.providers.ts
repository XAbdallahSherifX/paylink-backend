import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type {
  NotificationProvider,
  ProviderMessage,
  ProviderResult,
} from '../ports/notification-provider.port.js';

@Injectable()
export class LogSmsNotificationProvider implements NotificationProvider {
  private readonly logger = new Logger(LogSmsNotificationProvider.name);

  async send(message: ProviderMessage): Promise<ProviderResult> {
    this.logger.log(
      `[SMS] Dispatching notification ${message.notificationId} to ${message.to} (ref=${message.paymentReference}, outcome=${message.outcome}): ${message.body}`,
    );
    return {
      providerMessageId: randomUUID(),
      acceptedAt: new Date(),
    };
  }
}

@Injectable()
export class LogPushNotificationProvider implements NotificationProvider {
  private readonly logger = new Logger(LogPushNotificationProvider.name);

  async send(message: ProviderMessage): Promise<ProviderResult> {
    this.logger.log(
      `[Push] Dispatching notification ${message.notificationId} to ${message.to} (ref=${message.paymentReference}, outcome=${message.outcome}): ${message.body}`,
    );
    return {
      providerMessageId: randomUUID(),
      acceptedAt: new Date(),
    };
  }
}
