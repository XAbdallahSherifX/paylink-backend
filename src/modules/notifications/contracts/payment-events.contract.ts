import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';

export {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
};

export type NotificationPaymentOutcome = 'Completed' | 'Failed';

export interface PaymentCompletedNotificationEvent extends PaymentCompletedEvent {
  readonly billerName?: string;
  readonly customerMobile?: string | null;
  readonly customerDeviceToken?: string | null;
  readonly customerEmail?: string | null;
}

export interface PaymentFailedNotificationEvent extends PaymentFailedEvent {
  readonly billerName?: string;
  readonly customerMobile?: string | null;
  readonly customerDeviceToken?: string | null;
  readonly customerEmail?: string | null;
  readonly rawBillerXml?: string | null;
  readonly rawBillerErrorCode?: string | null;
  readonly providerErrorCode?: string | null;
}

export interface PaymentUnknownEvent {
  readonly paymentId: string;
  readonly paymentReference: string;
  readonly customerId: string;
  readonly totalAmount: string;
  readonly status: 'Unknown';
  readonly billerName?: string;
  readonly customerMobile?: string | null;
  readonly customerDeviceToken?: string | null;
  readonly customerEmail?: string | null;
  readonly occurredAt: Date;
}
