import type { NotificationPaymentOutcome } from './payment-events.contract.js';

export const NOTIFICATION_STATUSES = {
  Pending: 'Pending',
  Delivered: 'Delivered',
  Undelivered: 'Undelivered',
} as const;

export type NotificationStatus =
  (typeof NOTIFICATION_STATUSES)[keyof typeof NOTIFICATION_STATUSES];

export const NOTIFICATION_CHANNELS = {
  SMS: 'SMS',
  Push: 'Push',
  Email: 'Email',
} as const;

export type NotificationChannel =
  (typeof NOTIFICATION_CHANNELS)[keyof typeof NOTIFICATION_CHANNELS];

export interface NotificationRecord {
  readonly notificationId: string;
  readonly userId: string;
  readonly paymentId: string | null;
  readonly paymentReference: string;
  readonly outcome: NotificationPaymentOutcome;
  readonly channel: NotificationChannel;
  readonly recipientAddress: string;
  readonly messageBody: string;
  readonly status: NotificationStatus;
  readonly retryCount: number;
  readonly lastError: string | null;
  readonly nextRetryAt: Date | null;
  readonly deliveredAt: Date | null;
  readonly createdAt: Date;
}

export interface CreatePendingNotificationInput {
  readonly userId: string;
  readonly paymentId: string | null;
  readonly paymentReference: string;
  readonly outcome: NotificationPaymentOutcome;
  readonly channel: NotificationChannel;
  readonly recipientAddress: string;
  readonly messageBody: string;
}

export interface NotificationIdempotencyKey {
  readonly paymentReference: string;
  readonly channel: NotificationChannel;
  readonly outcome: NotificationPaymentOutcome;
}

export interface MarkRetryScheduledInput {
  readonly retryCount: number;
  readonly lastError: string;
  readonly nextRetryAt: Date;
}

export interface MarkUndeliveredInput {
  readonly retryCount: number;
  readonly lastError: string;
}
