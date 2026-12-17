import {
  NOTIFICATION_STATUSES,
  type CreatePendingNotificationInput,
  type MarkRetryScheduledInput,
  type MarkUndeliveredInput,
  type NotificationIdempotencyKey,
  type NotificationRecord,
} from '../../src/modules/notifications/contracts/notification-record.contract.js';
import { NotificationRepository } from '../../src/modules/notifications/repositories/notification.repository.js';

function cloneRecord(record: NotificationRecord): NotificationRecord {
  return {
    ...record,
    nextRetryAt: record.nextRetryAt
      ? new Date(record.nextRetryAt.getTime())
      : null,
    deliveredAt: record.deliveredAt
      ? new Date(record.deliveredAt.getTime())
      : null,
    createdAt: new Date(record.createdAt.getTime()),
  };
}

export class InMemoryNotificationRepository extends NotificationRepository {
  private readonly records = new Map<string, NotificationRecord>();
  private readonly creationSnapshots: NotificationRecord[] = [];
  private sequence = 0;

  async createPending(
    input: CreatePendingNotificationInput,
  ): Promise<NotificationRecord> {
    this.sequence += 1;
    const notificationId = `00000000-0000-4000-8000-${String(this.sequence).padStart(12, '0')}`;
    const record: NotificationRecord = {
      notificationId,
      userId: input.userId,
      paymentId: input.paymentId,
      paymentReference: input.paymentReference,
      outcome: input.outcome,
      channel: input.channel,
      recipientAddress: input.recipientAddress,
      messageBody: input.messageBody,
      status: NOTIFICATION_STATUSES.Pending,
      retryCount: 0,
      lastError: null,
      nextRetryAt: null,
      deliveredAt: null,
      createdAt: new Date(),
    };

    this.records.set(notificationId, cloneRecord(record));
    this.creationSnapshots.push(cloneRecord(record));
    return cloneRecord(record);
  }

  async findExisting(
    key: NotificationIdempotencyKey,
  ): Promise<NotificationRecord | null> {
    for (const record of this.records.values()) {
      if (
        record.paymentReference === key.paymentReference &&
        record.channel === key.channel &&
        record.outcome === key.outcome
      ) {
        return cloneRecord(record);
      }
    }
    return null;
  }

  async markDelivered(
    notificationId: string,
    deliveredAt: Date,
  ): Promise<NotificationRecord> {
    const existing = this.records.get(notificationId);
    if (!existing) {
      throw new Error(`Notification "${notificationId}" was not found`);
    }

    const updated: NotificationRecord = {
      ...existing,
      status: NOTIFICATION_STATUSES.Delivered,
      deliveredAt: new Date(deliveredAt.getTime()),
      nextRetryAt: null,
    };

    this.records.set(notificationId, cloneRecord(updated));
    return cloneRecord(updated);
  }

  async markRetryScheduled(
    notificationId: string,
    update: MarkRetryScheduledInput,
  ): Promise<NotificationRecord> {
    const existing = this.records.get(notificationId);
    if (!existing) {
      throw new Error(`Notification "${notificationId}" was not found`);
    }

    const updated: NotificationRecord = {
      ...existing,
      status: NOTIFICATION_STATUSES.Pending,
      retryCount: update.retryCount,
      lastError: update.lastError,
      nextRetryAt: new Date(update.nextRetryAt.getTime()),
      deliveredAt: null,
    };

    this.records.set(notificationId, cloneRecord(updated));
    return cloneRecord(updated);
  }

  async markUndelivered(
    notificationId: string,
    update: MarkUndeliveredInput,
  ): Promise<NotificationRecord> {
    const existing = this.records.get(notificationId);
    if (!existing) {
      throw new Error(`Notification "${notificationId}" was not found`);
    }

    const updated: NotificationRecord = {
      ...existing,
      status: NOTIFICATION_STATUSES.Undelivered,
      retryCount: update.retryCount,
      lastError: update.lastError,
      nextRetryAt: null,
      deliveredAt: null,
    };

    this.records.set(notificationId, cloneRecord(updated));
    return cloneRecord(updated);
  }

  async findPendingRetries(maxRetries: number): Promise<NotificationRecord[]> {
    const nowMs = Date.now();
    return [...this.records.values()]
      .filter(
        (record) =>
          record.status === NOTIFICATION_STATUSES.Pending &&
          record.retryCount < maxRetries &&
          record.nextRetryAt !== null &&
          record.nextRetryAt.getTime() <= nowMs,
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(cloneRecord);
  }

  seed(record: NotificationRecord): NotificationRecord {
    const copy = cloneRecord(record);
    this.records.set(copy.notificationId, copy);
    return cloneRecord(copy);
  }

  all(): NotificationRecord[] {
    return [...this.records.values()].map(cloneRecord);
  }

  findById(notificationId: string): NotificationRecord | null {
    const record = this.records.get(notificationId);
    return record ? cloneRecord(record) : null;
  }

  findByPaymentReference(paymentReference: string): NotificationRecord[] {
    return [...this.records.values()]
      .filter((record) => record.paymentReference === paymentReference)
      .map(cloneRecord);
  }

  getCreationSnapshots(): NotificationRecord[] {
    return this.creationSnapshots.map(cloneRecord);
  }

  clear(): void {
    this.records.clear();
    this.creationSnapshots.length = 0;
    this.sequence = 0;
  }
}
