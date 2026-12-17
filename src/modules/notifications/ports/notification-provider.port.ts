import type { NotificationChannel } from '../contracts/notification-record.contract.js';
import type { NotificationPaymentOutcome } from '../contracts/payment-events.contract.js';

export const SMS_PROVIDER = Symbol('SMS_PROVIDER');
export const PUSH_PROVIDER = Symbol('PUSH_PROVIDER');
export const EMAIL_PROVIDER = Symbol('EMAIL_PROVIDER');

export interface ProviderMessage {
  readonly notificationId: string;
  readonly channel: NotificationChannel;
  readonly to: string;
  readonly body: string;
  readonly paymentReference: string;
  readonly outcome: NotificationPaymentOutcome;
}

export interface ProviderResult {
  readonly providerMessageId: string;
  readonly acceptedAt?: Date;
}

export interface NotificationProvider {
  send(message: ProviderMessage): Promise<ProviderResult>;
}
