import type {
  PaymentCompletedEvent,
  PaymentFailedEvent,
} from '../../../common/constants/events.js';

export const PAYMENT_EVENT_PUBLISHER = Symbol('PAYMENT_EVENT_PUBLISHER');

export interface PaymentEventPublisher {
  publishCompleted(event: PaymentCompletedEvent): void;
  publishFailed(event: PaymentFailedEvent): void;
}
