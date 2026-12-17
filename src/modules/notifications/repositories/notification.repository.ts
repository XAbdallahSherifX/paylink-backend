import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { and, asc, eq, isNotNull, lt, lte } from 'drizzle-orm';
import type { DrizzleDb } from '../../../database/db.types.js';
import {
  notifications,
  type Notification,
} from '../../../database/schema/index.js';
import type {
  CreatePendingNotificationInput,
  MarkRetryScheduledInput,
  MarkUndeliveredInput,
  NotificationIdempotencyKey,
  NotificationRecord,
} from '../contracts/notification-record.contract.js';

function mapRowToRecord(row: Notification): NotificationRecord {
  return {
    notificationId: row.notificationId,
    userId: row.userId,
    paymentId: row.paymentId,
    paymentReference: row.paymentReference,
    outcome: row.outcome,
    channel: row.channel,
    recipientAddress: row.recipientAddress,
    messageBody: row.messageBody,
    status: row.status,
    retryCount: row.retryCount,
    lastError: row.lastError,
    nextRetryAt: row.nextRetryAt,
    deliveredAt: row.deliveredAt,
    createdAt: row.createdAt,
  };
}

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
    input: CreatePendingNotificationInput,
  ): Promise<NotificationRecord> {
    const [inserted] = await this.db
      .insert(notifications)
      .values({
        userId: input.userId,
        paymentId: input.paymentId,
        paymentReference: input.paymentReference,
        outcome: input.outcome,
        channel: input.channel,
        recipientAddress: input.recipientAddress,
        messageBody: input.messageBody,
        status: 'Pending',
        retryCount: 0,
        lastError: null,
        nextRetryAt: null,
        deliveredAt: null,
      })
      .onConflictDoNothing({
        target: [
          notifications.paymentReference,
          notifications.channel,
          notifications.outcome,
        ],
      })
      .returning();

    if (!inserted) {
      throw Object.assign(
        new Error(
          `Duplicate notification for ${input.paymentReference} (${input.channel}/${input.outcome})`,
        ),
        { code: '23505' },
      );
    }

    return mapRowToRecord(inserted);
  }

  async findExisting(
    key: NotificationIdempotencyKey,
  ): Promise<NotificationRecord | null> {
    const [found] = await this.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.paymentReference, key.paymentReference),
          eq(notifications.channel, key.channel),
          eq(notifications.outcome, key.outcome),
        ),
      )
      .limit(1);

    return found ? mapRowToRecord(found) : null;
  }

  async markDelivered(
    notificationId: string,
    deliveredAt: Date,
  ): Promise<NotificationRecord> {
    const [updated] = await this.db
      .update(notifications)
      .set({
        status: 'Delivered',
        deliveredAt,
        nextRetryAt: null,
      })
      .where(eq(notifications.notificationId, notificationId))
      .returning();

    if (!updated) {
      throw new Error(`Notification "${notificationId}" was not found`);
    }
    return mapRowToRecord(updated);
  }

  async markRetryScheduled(
    notificationId: string,
    update: MarkRetryScheduledInput,
  ): Promise<NotificationRecord> {
    const [updated] = await this.db
      .update(notifications)
      .set({
        status: 'Pending',
        retryCount: update.retryCount,
        lastError: update.lastError,
        nextRetryAt: update.nextRetryAt,
        deliveredAt: null,
      })
      .where(eq(notifications.notificationId, notificationId))
      .returning();

    if (!updated) {
      throw new Error(`Notification "${notificationId}" was not found`);
    }
    return mapRowToRecord(updated);
  }

  async markUndelivered(
    notificationId: string,
    update: MarkUndeliveredInput,
  ): Promise<NotificationRecord> {
    const [updated] = await this.db
      .update(notifications)
      .set({
        status: 'Undelivered',
        retryCount: update.retryCount,
        lastError: update.lastError,
        nextRetryAt: null,
        deliveredAt: null,
      })
      .where(eq(notifications.notificationId, notificationId))
      .returning();

    if (!updated) {
      throw new Error(`Notification "${notificationId}" was not found`);
    }
    return mapRowToRecord(updated);
  }

  async findPendingRetries(
    maxRetries: number,
  ): Promise<NotificationRecord[]> {
    const now = new Date();
    const rows = await this.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.status, 'Pending'),
          lt(notifications.retryCount, maxRetries),
          isNotNull(notifications.nextRetryAt),
          lte(notifications.nextRetryAt, now),
        ),
      )
      .orderBy(asc(notifications.createdAt));

    return rows.map(mapRowToRecord);
  }
}
