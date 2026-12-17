import { vi, type Mock } from 'vitest';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATUSES,
  type NotificationRecord,
} from '../../src/modules/notifications/contracts/notification-record.contract.js';
import type {
  PaymentCompletedNotificationEvent,
  PaymentFailedNotificationEvent,
  PaymentUnknownEvent,
} from '../../src/modules/notifications/contracts/payment-events.contract.js';
import type {
  NotificationProvider,
  ProviderMessage,
  ProviderResult,
} from '../../src/modules/notifications/ports/notification-provider.port.js';

export const TEST_PAYMENT_ID = '11111111-1111-4111-8111-111111111111';
export const TEST_CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
export const TEST_NOTIFICATION_ID = '33333333-3333-4333-8333-333333333333';
export const DEFAULT_TEST_NOW = new Date('2026-12-18T10:00:00.000Z');

export type MockNotificationProvider = NotificationProvider & {
  send: Mock<(message: ProviderMessage) => Promise<ProviderResult>>;
};

export function createMockProvider(
  defaultIdPrefix = 'msg',
): MockNotificationProvider {
  let counter = 0;
  return {
    send: vi.fn<(message: ProviderMessage) => Promise<ProviderResult>>(
      async (_message: ProviderMessage) => {
        counter += 1;
        return {
          providerMessageId: `${defaultIdPrefix}-${counter}`,
          acceptedAt: new Date(),
        };
      },
    ),
  };
}

export function buildCompletedPaymentEvent(
  overrides: Partial<PaymentCompletedNotificationEvent> = {},
): PaymentCompletedNotificationEvent {
  return {
    paymentId: TEST_PAYMENT_ID,
    paymentReference: 'PAY-20261218-0001',
    customerId: TEST_CUSTOMER_ID,
    agentId: null,
    billAmount: '1232.06',
    serviceFee: '2.50',
    totalAmount: '1234.56',
    completedAt: new Date(DEFAULT_TEST_NOW.getTime()),
    billerName: 'ElectroCo',
    customerMobile: '+201001234567',
    customerDeviceToken: 'fcm-device-token-001',
    customerEmail: null,
    ...overrides,
  };
}

export function buildFailedPaymentEvent(
  overrides: Partial<PaymentFailedNotificationEvent> = {},
): PaymentFailedNotificationEvent {
  return {
    paymentId: TEST_PAYMENT_ID,
    paymentReference: 'PAY-20261218-FAIL01',
    customerId: TEST_CUSTOMER_ID,
    totalAmount: '1234.56',
    failureReason: 'Payment amount exceeds the bill due amount.',
    failedAt: new Date(DEFAULT_TEST_NOW.getTime()),
    billerName: 'AquaCo',
    customerMobile: '+201001234567',
    customerDeviceToken: 'fcm-device-token-001',
    customerEmail: null,
    rawBillerXml:
      '<soap:Fault><faultcode>AQUA_ERR_402</faultcode><detail>OVERPAYMENT_REJECTED_XML</detail></soap:Fault>',
    rawBillerErrorCode: 'AQUA_ERR_402',
    providerErrorCode: 'ERR_SOAP_5009',
    ...overrides,
  };
}

export function buildUnknownPaymentEvent(
  overrides: Partial<PaymentUnknownEvent> = {},
): PaymentUnknownEvent {
  return {
    paymentId: '44444444-4444-4444-8444-444444444444',
    paymentReference: 'PAY-20261218-UNK01',
    customerId: TEST_CUSTOMER_ID,
    totalAmount: '500.00',
    status: 'Unknown',
    billerName: 'TopUpNet',
    customerMobile: '+201001234567',
    customerDeviceToken: 'fcm-device-token-001',
    customerEmail: null,
    occurredAt: new Date(DEFAULT_TEST_NOW.getTime()),
    ...overrides,
  };
}

export function buildNotificationRecord(
  overrides: Partial<NotificationRecord> = {},
): NotificationRecord {
  return {
    notificationId: TEST_NOTIFICATION_ID,
    userId: TEST_CUSTOMER_ID,
    paymentId: TEST_PAYMENT_ID,
    paymentReference: 'PAY-20261218-0001',
    outcome: 'Completed',
    channel: NOTIFICATION_CHANNELS.SMS,
    recipientAddress: '+201001234567',
    messageBody:
      'Payment Completed for ElectroCo (Ref: PAY-20261218-0001), Total: 1234.56 EGP.',
    status: NOTIFICATION_STATUSES.Pending,
    retryCount: 0,
    lastError: 'Gateway timeout',
    nextRetryAt: new Date(DEFAULT_TEST_NOW.getTime()),
    deliveredAt: null,
    createdAt: new Date(DEFAULT_TEST_NOW.getTime() - 60_000),
    ...overrides,
  };
}
