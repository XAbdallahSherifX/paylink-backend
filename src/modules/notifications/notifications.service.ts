import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  DEFAULT_NOTIFICATION_RETRY_DELAYS_MS,
  NOTIFICATION_CLOCK,
  NOTIFICATION_MAX_RETRIES,
  NOTIFICATION_RETRY_DELAYS_MS,
} from './constants/notifications.constants.js';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATUSES,
  type NotificationChannel,
  type NotificationRecord,
} from './contracts/notification-record.contract.js';
import type {
  NotificationPaymentOutcome,
  PaymentCompletedNotificationEvent,
  PaymentFailedNotificationEvent,
} from './contracts/payment-events.contract.js';
import {
  EMAIL_PROVIDER,
  PUSH_PROVIDER,
  SMS_PROVIDER,
  type NotificationProvider,
} from './ports/notification-provider.port.js';
import { NotificationRepository } from './repositories/notification.repository.js';

interface ChannelDispatchTask {
  readonly userId: string;
  readonly paymentId: string;
  readonly paymentReference: string;
  readonly outcome: NotificationPaymentOutcome;
  readonly channel: NotificationChannel;
  readonly recipientAddress: string;
  readonly messageBody: string;
  readonly provider: NotificationProvider;
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isPgUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const directCode = (error as { code?: unknown }).code;
  if (directCode === '23505') {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause === 'object' && cause !== null) {
    return (cause as { code?: unknown }).code === '23505';
  }
  return false;
}

function buildCompletedMessageBody(
  event: PaymentCompletedNotificationEvent,
): string {
  const billerLabel = event.billerName?.trim() || 'your biller';
  return `Payment Completed for ${billerLabel} (Ref: ${event.paymentReference}). Total: ${event.totalAmount} EGP.`;
}

function buildFailedMessageBody(
  event: PaymentFailedNotificationEvent,
): string {
  const safeReason = event.failureReason.trim();
  return `Payment Failed (Ref: ${event.paymentReference}). Reason: ${safeReason} Any held funds have been released back to your wallet.`;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly retryDelaysMs: readonly number[];
  private readonly clock: () => Date;
  private retrySweepInProgress = false;

  constructor(
    private readonly notificationRepository: NotificationRepository,
    @Inject(SMS_PROVIDER)
    private readonly smsProvider: NotificationProvider,
    @Inject(PUSH_PROVIDER)
    private readonly pushProvider: NotificationProvider,
    @Optional()
    @Inject(EMAIL_PROVIDER)
    private readonly emailProvider?: NotificationProvider,
    @Optional()
    @Inject(NOTIFICATION_RETRY_DELAYS_MS)
    retryDelaysMs?: readonly number[],
    @Optional()
    @Inject(NOTIFICATION_CLOCK)
    clock?: () => Date,
  ) {
    this.retryDelaysMs = retryDelaysMs ?? DEFAULT_NOTIFICATION_RETRY_DELAYS_MS;
    this.clock = clock ?? (() => new Date());
  }

  async handlePaymentCompleted(
    event: PaymentCompletedNotificationEvent,
  ): Promise<void> {
    const messageBody = buildCompletedMessageBody(event);
    const tasks = this.buildChannelTasks({
      userId: event.customerId,
      paymentId: event.paymentId,
      paymentReference: event.paymentReference,
      outcome: 'Completed',
      messageBody,
      customerMobile: event.customerMobile,
      customerDeviceToken: event.customerDeviceToken,
      customerEmail: event.customerEmail,
    });

    await this.executeChannelTasks(tasks, event.paymentReference, 'Completed');
  }

  async handlePaymentFailed(
    event: PaymentFailedNotificationEvent,
  ): Promise<void> {
    const messageBody = buildFailedMessageBody(event);
    const tasks = this.buildChannelTasks({
      userId: event.customerId,
      paymentId: event.paymentId,
      paymentReference: event.paymentReference,
      outcome: 'Failed',
      messageBody,
      customerMobile: event.customerMobile,
      customerDeviceToken: event.customerDeviceToken,
      customerEmail: event.customerEmail,
    });

    await this.executeChannelTasks(tasks, event.paymentReference, 'Failed');
  }

  async processRetries(): Promise<void> {
    if (this.retrySweepInProgress) {
      return;
    }

    this.retrySweepInProgress = true;
    try {
      const pendingRows = await this.notificationRepository.findPendingRetries(
        NOTIFICATION_MAX_RETRIES,
      );

      for (const row of pendingRows) {
        await this.processSingleRetry(row);
      }
    } finally {
      this.retrySweepInProgress = false;
    }
  }

  private buildChannelTasks(input: {
    readonly userId: string;
    readonly paymentId: string;
    readonly paymentReference: string;
    readonly outcome: NotificationPaymentOutcome;
    readonly messageBody: string;
    readonly customerMobile?: string | null;
    readonly customerDeviceToken?: string | null;
    readonly customerEmail?: string | null;
  }): ChannelDispatchTask[] {
    const tasks: ChannelDispatchTask[] = [];
    const mobile = input.customerMobile?.trim();
    if (mobile) {
      tasks.push({
        userId: input.userId,
        paymentId: input.paymentId,
        paymentReference: input.paymentReference,
        outcome: input.outcome,
        channel: NOTIFICATION_CHANNELS.SMS,
        recipientAddress: mobile,
        messageBody: input.messageBody,
        provider: this.smsProvider,
      });
    }

    const deviceToken = input.customerDeviceToken?.trim();
    if (deviceToken) {
      tasks.push({
        userId: input.userId,
        paymentId: input.paymentId,
        paymentReference: input.paymentReference,
        outcome: input.outcome,
        channel: NOTIFICATION_CHANNELS.Push,
        recipientAddress: deviceToken,
        messageBody: input.messageBody,
        provider: this.pushProvider,
      });
    }

    const email = input.customerEmail?.trim();
    if (this.emailProvider && email) {
      tasks.push({
        userId: input.userId,
        paymentId: input.paymentId,
        paymentReference: input.paymentReference,
        outcome: input.outcome,
        channel: NOTIFICATION_CHANNELS.Email,
        recipientAddress: email,
        messageBody: input.messageBody,
        provider: this.emailProvider,
      });
    }

    return tasks;
  }

  private async executeChannelTasks(
    tasks: readonly ChannelDispatchTask[],
    paymentReference: string,
    outcome: NotificationPaymentOutcome,
  ): Promise<void> {
    if (tasks.length === 0) {
      return;
    }

    const results = await Promise.allSettled(
      tasks.map((task) => this.dispatchChannelTask(task)),
    );

    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn(
          `Unexpected dispatch task failure for payment ${paymentReference} (${outcome}): ${extractErrorMessage(result.reason)}`,
        );
      }
    }
  }

  private async dispatchChannelTask(task: ChannelDispatchTask): Promise<void> {
    const existing = await this.notificationRepository.findExisting({
      paymentReference: task.paymentReference,
      channel: task.channel,
      outcome: task.outcome,
    });
    if (existing) {
      return;
    }

    let record: NotificationRecord;
    try {
      record = await this.notificationRepository.createPending({
        userId: task.userId,
        paymentId: task.paymentId,
        paymentReference: task.paymentReference,
        outcome: task.outcome,
        channel: task.channel,
        recipientAddress: task.recipientAddress,
        messageBody: task.messageBody,
      });
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        return;
      }
      this.logger.warn(
        `Failed to persist pending ${task.channel} notification for ${task.paymentReference}: ${extractErrorMessage(error)}`,
      );
      return;
    }

    if (record.status !== NOTIFICATION_STATUSES.Pending) {
      return;
    }

    try {
      await task.provider.send({
        notificationId: record.notificationId,
        channel: task.channel,
        to: task.recipientAddress,
        body: task.messageBody,
        paymentReference: task.paymentReference,
        outcome: task.outcome,
      });
      await this.notificationRepository.markDelivered(
        record.notificationId,
        this.clock(),
      );
    } catch (error) {
      const lastError = extractErrorMessage(error);
      const nextRetryAt = new Date(
        this.clock().getTime() + this.getDelayMs(0),
      );
      this.logger.warn(
        `Initial ${task.channel} dispatch failed for ${task.paymentReference} (notification=${record.notificationId}); scheduling retry: ${lastError}`,
      );
      await this.notificationRepository.markRetryScheduled(
        record.notificationId,
        {
          retryCount: 0,
          lastError,
          nextRetryAt,
        },
      );
    }
  }

  private async processSingleRetry(row: NotificationRecord): Promise<void> {
    try {
      const provider = this.resolveProvider(row.channel);
      if (!provider) {
        await this.handleRetryFailure(
          row,
          new Error(`No provider configured for channel "${row.channel}"`),
        );
        return;
      }

      try {
        await provider.send({
          notificationId: row.notificationId,
          channel: row.channel,
          to: row.recipientAddress,
          body: row.messageBody,
          paymentReference: row.paymentReference,
          outcome: row.outcome,
        });
        await this.notificationRepository.markDelivered(
          row.notificationId,
          this.clock(),
        );
      } catch (error) {
        await this.handleRetryFailure(row, error);
      }
    } catch (error) {
      this.logger.warn(
        `Unexpected error while retrying notification ${row.notificationId} (${row.paymentReference}): ${extractErrorMessage(error)}`,
      );
    }
  }

  private async handleRetryFailure(
    row: NotificationRecord,
    error: unknown,
  ): Promise<void> {
    const lastError = extractErrorMessage(error);
    const newCount = row.retryCount + 1;

    if (newCount >= NOTIFICATION_MAX_RETRIES) {
      await this.notificationRepository.markUndelivered(row.notificationId, {
        retryCount: NOTIFICATION_MAX_RETRIES,
        lastError,
      });
      this.logger.error(
        `Notification ${row.notificationId} (${row.channel}, ref=${row.paymentReference}) marked Undelivered after ${NOTIFICATION_MAX_RETRIES} retries: ${lastError}`,
      );
      return;
    }

    const delayIndex = Math.min(newCount, this.retryDelaysMs.length - 1);
    const nextRetryAt = new Date(
      this.clock().getTime() + this.getDelayMs(delayIndex),
    );
    this.logger.warn(
      `Retry #${newCount} failed for notification ${row.notificationId} (${row.channel}, ref=${row.paymentReference}); next retry at ${nextRetryAt.toISOString()}: ${lastError}`,
    );
    await this.notificationRepository.markRetryScheduled(row.notificationId, {
      retryCount: newCount,
      lastError,
      nextRetryAt,
    });
  }

  private resolveProvider(
    channel: NotificationChannel,
  ): NotificationProvider | undefined {
    switch (channel) {
      case NOTIFICATION_CHANNELS.SMS:
        return this.smsProvider;
      case NOTIFICATION_CHANNELS.Push:
        return this.pushProvider;
      case NOTIFICATION_CHANNELS.Email:
        return this.emailProvider;
    }
  }

  private getDelayMs(index: number): number {
    return (
      this.retryDelaysMs[index] ??
      this.retryDelaysMs[this.retryDelaysMs.length - 1] ??
      60_000
    );
  }
}
