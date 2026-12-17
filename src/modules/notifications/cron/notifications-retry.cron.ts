import { Injectable } from '@nestjs/common';
import { NotificationsService } from '../notifications.service.js';

@Injectable()
export class NotificationsRetryCron {
  constructor(protected readonly notificationsService: NotificationsService) {}

  async handleRetries(): Promise<void> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }
}
