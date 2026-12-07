import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { and, asc, eq, lt } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  notifications,
  type NewNotification,
  type Notification,
} from '../../../database/schema/index.js';

@Injectable()
export class NotificationRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async save(
    notification: NewNotification,
    tx?: DbExecutor,
  ): Promise<Notification> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(notifications)
      .values(notification)
      .onConflictDoUpdate({
        target: notifications.notificationId,
        set: {
          status: notification.status,
          retryCount: notification.retryCount,
        },
      })
      .returning();
    return saved;
  }

  async findPendingRetries(
    maxRetries = 3,
    tx?: DbExecutor,
  ): Promise<Notification[]> {
    const executor = tx ?? this.db;
    return executor
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.status, 'Pending'),
          lt(notifications.retryCount, maxRetries),
        ),
      )
      .orderBy(asc(notifications.createdAt));
  }
}
