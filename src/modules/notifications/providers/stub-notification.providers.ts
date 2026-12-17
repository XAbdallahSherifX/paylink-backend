import { Injectable } from '@nestjs/common';
import type {
  NotificationProvider,
  ProviderMessage,
  ProviderResult,
} from '../ports/notification-provider.port.js';

@Injectable()
export class StubSmsNotificationProvider implements NotificationProvider {
  async send(_message: ProviderMessage): Promise<ProviderResult> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }
}

@Injectable()
export class StubPushNotificationProvider implements NotificationProvider {
  async send(_message: ProviderMessage): Promise<ProviderResult> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }
}
