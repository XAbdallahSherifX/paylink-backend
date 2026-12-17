import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_NOTIFICATION_RETRY_DELAYS_MS } from '../src/modules/notifications/constants/notifications.constants.js';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATUSES,
} from '../src/modules/notifications/contracts/notification-record.contract.js';
import type { ProviderResult } from '../src/modules/notifications/ports/notification-provider.port.js';
import {
  DEFAULT_TEST_NOW,
  buildCompletedPaymentEvent,
  buildFailedPaymentEvent,
  buildUnknownPaymentEvent,
} from './helpers/notification-test-fixtures.js';
import {
  createNotificationsTestHarness,
  type NotificationsTestHarness,
} from './helpers/notifications-test-harness.js';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Notifications (e2e via harness)', () => {
  let harness: NotificationsTestHarness;

  beforeEach(async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    vi.setSystemTime(DEFAULT_TEST_NOW);
    harness = await createNotificationsTestHarness();
  });

  afterEach(async () => {
    await harness.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('E-1: emit COMPLETED returns immediately while provider calls are pending, and rows eventually transition to Delivered', async () => {
    const smsDeferred = createDeferred<ProviderResult>();
    const pushDeferred = createDeferred<ProviderResult>();

    harness.smsProvider.send.mockImplementationOnce(() => smsDeferred.promise);
    harness.pushProvider.send.mockImplementationOnce(() => pushDeferred.promise);

    const payload = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-E001',
    });

    harness.emitPaymentCompleted(payload);

    expect(harness.repository.all()).toHaveLength(0);

    await harness.flush();

    const inFlightRows = harness.repository.findByPaymentReference(
      'PAY-20261218-E001',
    );
    expect(inFlightRows).toHaveLength(2);
    for (const row of inFlightRows) {
      expect(row.status).toBe(NOTIFICATION_STATUSES.Pending);
      expect(row.deliveredAt).toBeNull();
    }

    smsDeferred.resolve({
      providerMessageId: 'sms-e001',
      acceptedAt: new Date(),
    });
    pushDeferred.resolve({
      providerMessageId: 'push-e001',
      acceptedAt: new Date(),
    });

    await harness.flush();

    const deliveredRows = harness.repository.findByPaymentReference(
      'PAY-20261218-E001',
    );
    expect(deliveredRows).toHaveLength(2);
    for (const row of deliveredRows) {
      expect(row.status).toBe(NOTIFICATION_STATUSES.Delivered);
      expect(row.deliveredAt).toBeInstanceOf(Date);
    }
  });

  it('E-2 (Hard Case 5): permanent SMS outage reaches retryCount 3 Undelivered after 3 cron triggers while Push delivers on first pass and payment stays Completed', async () => {
    const paymentFixture = {
      paymentId: '11111111-1111-4111-8111-111111111111',
      paymentReference: 'PAY-20261218-HC05',
      status: 'Completed' as const,
      totalAmount: '1234.56',
    };

    harness.smsProvider.send.mockRejectedValue(
      new Error('SMS provider hard outage'),
    );

    harness.emitPaymentCompleted(
      buildCompletedPaymentEvent({
        paymentId: paymentFixture.paymentId,
        paymentReference: paymentFixture.paymentReference,
        totalAmount: paymentFixture.totalAmount,
      }),
    );

    await harness.flush();

    expect(paymentFixture.status).toBe('Completed');
    expect(harness.pushProvider.send).toHaveBeenCalledTimes(1);
    expect(harness.smsProvider.send).toHaveBeenCalledTimes(1);

    const initialPush = harness.repository
      .findByPaymentReference(paymentFixture.paymentReference)
      .find((row) => row.channel === NOTIFICATION_CHANNELS.Push);
    const initialSms = harness.repository
      .findByPaymentReference(paymentFixture.paymentReference)
      .find((row) => row.channel === NOTIFICATION_CHANNELS.SMS);

    expect(initialPush?.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(initialPush?.retryCount).toBe(0);
    expect(initialSms?.status).toBe(NOTIFICATION_STATUSES.Pending);
    expect(initialSms?.retryCount).toBe(0);
    expect(initialSms?.lastError).toContain('SMS provider hard outage');
    expect(initialSms?.nextRetryAt).toBeInstanceOf(Date);

    for (const delayMs of DEFAULT_NOTIFICATION_RETRY_DELAYS_MS) {
      vi.advanceTimersByTime(delayMs);
      await harness.triggerRetryCron();
    }

    const finalSms = harness.repository
      .findByPaymentReference(paymentFixture.paymentReference)
      .find((row) => row.channel === NOTIFICATION_CHANNELS.SMS);
    const finalPush = harness.repository
      .findByPaymentReference(paymentFixture.paymentReference)
      .find((row) => row.channel === NOTIFICATION_CHANNELS.Push);

    expect(finalSms?.status).toBe(NOTIFICATION_STATUSES.Undelivered);
    expect(finalSms?.retryCount).toBe(3);
    expect(finalSms?.deliveredAt).toBeNull();
    expect(finalSms?.nextRetryAt).toBeNull();
    expect(harness.smsProvider.send).toHaveBeenCalledTimes(4);

    expect(finalPush?.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(harness.pushProvider.send).toHaveBeenCalledTimes(1);
    expect(paymentFixture.status).toBe('Completed');

    vi.advanceTimersByTime(60 * 60_000);
    await harness.triggerRetryCron();
    expect(harness.smsProvider.send).toHaveBeenCalledTimes(4);
  });

  it('E-3: emit FAILED produces safe-reason and hold-release/refund rows without leaking raw biller XML or provider codes', async () => {
    harness.emitPaymentFailed(
      buildFailedPaymentEvent({
        paymentReference: 'PAY-20261218-E003',
        failureReason: 'Customer meter number was rejected by the biller.',
        rawBillerXml: '<xml><err>RAW_XML_INTERNAL_99</err></xml>',
        rawBillerErrorCode: 'RAW_XML_INTERNAL_99',
        providerErrorCode: 'SOAP_FAULT_77',
      }),
    );

    await harness.flush();

    const rows = harness.repository.findByPaymentReference('PAY-20261218-E003');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.status).toBe(NOTIFICATION_STATUSES.Delivered);
      expect(row.messageBody).toContain(
        'Customer meter number was rejected by the biller.',
      );
      expect(row.messageBody).toMatch(
        /released|refund(ed)?|returned to (your )?wallet/i,
      );
      expect(row.messageBody).not.toContain('RAW_XML_INTERNAL_99');
      expect(row.messageBody).not.toContain('SOAP_FAULT_77');
      expect(row.messageBody).not.toMatch(/<[^>]+>/);
    }
  });

  it('E-4: emit Unknown creates zero rows and zero provider calls while control COMPLETED event is processed normally', async () => {
    harness.emitUnknown(
      buildUnknownPaymentEvent({
        paymentReference: 'PAY-20261218-UNK4',
      }),
    );

    await harness.flush();

    expect(
      harness.repository.findByPaymentReference('PAY-20261218-UNK4'),
    ).toHaveLength(0);
    expect(harness.smsProvider.send).not.toHaveBeenCalled();
    expect(harness.pushProvider.send).not.toHaveBeenCalled();

    harness.emitPaymentCompleted(
      buildCompletedPaymentEvent({
        paymentReference: 'PAY-20261218-CTRL04',
      }),
    );

    await harness.flush();

    expect(
      harness.repository.findByPaymentReference('PAY-20261218-UNK4'),
    ).toHaveLength(0);
    expect(
      harness.repository.findByPaymentReference('PAY-20261218-CTRL04'),
    ).toHaveLength(2);
  });

  it('E-5: partial channel availability sends only SMS when device token is absent and only Push when mobile is absent', async () => {
    harness.emitPaymentCompleted(
      buildCompletedPaymentEvent({
        paymentReference: 'PAY-20261218-E05A',
        customerMobile: '+201001112233',
        customerDeviceToken: null,
      }),
    );
    await harness.flush();

    const smsOnlyRows =
      harness.repository.findByPaymentReference('PAY-20261218-E05A');
    expect(smsOnlyRows).toHaveLength(1);
    expect(smsOnlyRows[0]?.channel).toBe(NOTIFICATION_CHANNELS.SMS);
    expect(smsOnlyRows[0]?.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(harness.smsProvider.send).toHaveBeenCalledTimes(1);
    expect(harness.pushProvider.send).not.toHaveBeenCalled();

    harness.emitPaymentCompleted(
      buildCompletedPaymentEvent({
        paymentReference: 'PAY-20261218-E05B',
        customerMobile: null,
        customerDeviceToken: 'fcm-only-e05b',
      }),
    );
    await harness.flush();

    const pushOnlyRows =
      harness.repository.findByPaymentReference('PAY-20261218-E05B');
    expect(pushOnlyRows).toHaveLength(1);
    expect(pushOnlyRows[0]?.channel).toBe(NOTIFICATION_CHANNELS.Push);
    expect(pushOnlyRows[0]?.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(harness.smsProvider.send).toHaveBeenCalledTimes(1);
    expect(harness.pushProvider.send).toHaveBeenCalledTimes(1);
  });

  it('E-6: duplicate emit of COMPLETED event creates only one row per channel and sends once per channel', async () => {
    const payload = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-E006',
    });

    harness.emitPaymentCompleted(payload);
    await harness.flush();

    harness.emitPaymentCompleted(payload);
    await harness.flush();

    const rows = harness.repository.findByPaymentReference('PAY-20261218-E006');
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.channel).sort()).toEqual([
      NOTIFICATION_CHANNELS.Push,
      NOTIFICATION_CHANNELS.SMS,
    ]);
    expect(harness.smsProvider.send).toHaveBeenCalledTimes(1);
    expect(harness.pushProvider.send).toHaveBeenCalledTimes(1);
  });
});
