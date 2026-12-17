import type { DiscrepancyType } from '../../database/schema/index.js';

export const PAYMENT_EVENTS = {
  COMPLETED: 'payment.completed',
  FAILED: 'payment.failed',
} as const;

export const RECONCILIATION_EVENTS = {
  PAYMENT_CONFIRMED: 'reconciliation.payment_confirmed',
  PAYMENT_MISSING: 'reconciliation.payment_missing',
  DISCREPANCY_DETECTED: 'reconciliation.discrepancy_detected',
} as const;

export interface PaymentCompletedEvent {
  paymentId: string;
  paymentReference: string;
  customerId: string;
  agentId: string | null;
  billAmount: string;
  serviceFee: string;
  totalAmount: string;
  completedAt: Date;
  billerName?: string;
  customerMobile?: string | null;
  customerDeviceToken?: string | null;
  customerEmail?: string | null;
}

export interface PaymentFailedEvent {
  paymentId: string;
  paymentReference: string;
  customerId: string;
  totalAmount: string;
  failureReason: string;
  failedAt: Date;
  billerName?: string;
  customerMobile?: string | null;
  customerDeviceToken?: string | null;
  customerEmail?: string | null;
}

export interface ReconciliationPaymentConfirmedEvent {
  fileId: string;
  paymentId: string;
  paymentReference: string;
  billerReference: string;
  billerAmount: string;
}

export interface ReconciliationPaymentMissingEvent {
  fileId: string;
  paymentId: string;
  paymentReference: string;
}

export interface ReconciliationDiscrepancyDetectedEvent {
  fileId: string;
  reconItemId: string;
  paymentId: string | null;
  billerReference: string;
  discrepancyType: DiscrepancyType;
}
