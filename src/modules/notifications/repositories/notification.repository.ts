import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import type { DrizzleDb } from '../../../database/db.types.js';
import type {
  CreatePendingNotificationInput,
  MarkRetryScheduledInput,
  MarkUndeliveredInput,
  NotificationIdempotencyKey,
  NotificationRecord,
} from '../contracts/notification-record.contract.js';

export abstract class NotificationRepository {
  abstract createPending(
    input: CreatePendingNotificationInput,
  ): Promise<NotificationRecord>;

  abstract findExisting(
    key: NotificationIdempotencyKey,
  ): Promise<NotificationRecord | null>;

  abstract markDelivered(
    notificationId: string,
    deliveredAt: Date,
  ): Promise<NotificationRecord>;

  abstract markRetryScheduled(
    notificationId: string,
    update: MarkRetryScheduledInput,
  ): Promise<NotificationRecord>;

  abstract markUndelivered(
    notificationId: string,
    update: MarkUndeliveredInput,
  ): Promise<NotificationRecord>;

  abstract findPendingRetries(
    maxRetries: number,
  ): Promise<NotificationRecord[]>;
}

@Injectable()
export class DrizzleNotificationRepository extends NotificationRepository {
  constructor(@InjectDrizzle() protected readonly db: DrizzleDb) {
    super();
  }

  async createPending(
    _input: CreatePendingNotificationInput,
  ): Promise<NotificationRecord> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }

  async findExisting(
    _key: NotificationIdempotencyKey,
  ): Promise<NotificationRecord | null> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }

  async markDelivered(
    _notificationId: string,
    _deliveredAt: Date,
  ): Promise<NotificationRecord> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }

  async markRetryScheduled(
    _notificationId: string,
    _update: MarkRetryScheduledInput,
  ): Promise<NotificationRecord> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }

  async markUndelivered(
    _notificationId: string,
    _update: MarkUndeliveredInput,
  ): Promise<NotificationRecord> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }

  async findPendingRetries(
    _maxRetries: number,
  ): Promise<NotificationRecord[]> {
    throw new Error('NOT_IMPLEMENTED (Phase 2)');
  }
}
