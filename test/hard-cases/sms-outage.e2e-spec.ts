import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_NOTIFICATION_RETRY_DELAYS_MS } from '../../src/modules/notifications/constants/notifications.constants.js';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATUSES,
} from '../../src/modules/notifications/contracts/notification-record.contract.js';
import {
  DEFAULT_TEST_NOW,
  buildCompletedPaymentEvent,
} from '../helpers/notification-test-fixtures.js';
import {
  createNotificationsTestHarness,
  type NotificationsTestHarness,
} from '../helpers/notifications-test-harness.js';

describe('Hard Case 5 — SMS provider outage on completion', () => {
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

  it('keeps payment completed, delivers Push independently, and retries SMS 3 times before terminal Undelivered', async () => {
    harness.smsProvider.send.mockRejectedValue(
      new Error('SMS gateway 503 outage'),
    );
    harness.pushProvider.send.mockResolvedValue({
      providerMessageId: 'push-hc5-001',
    });

    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-HC5',
    });
    harness.emitPaymentCompleted(event);
    await harness.flush();

    // Push delivered independently despite SMS outage
    const initialRows = harness.repository.findByPaymentReference(
      'PAY-20261218-HC5',
    );
    const pushRow = initialRows.find(
      (r) => r.channel === NOTIFICATION_CHANNELS.Push,
    )!;
    const smsRow = initialRows.find(
      (r) => r.channel === NOTIFICATION_CHANNELS.SMS,
    )!;

    expect(pushRow.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(smsRow.status).toBe(NOTIFICATION_STATUSES.Pending);
    expect(smsRow.retryCount).toBe(0);

    // Trigger 3 retries via cron across 1m / 5m / 15m backoff windows
    for (const delayMs of DEFAULT_NOTIFICATION_RETRY_DELAYS_MS) {
      vi.advanceTimersByTime(delayMs + 1_000);
      await harness.triggerRetryCron();
      await harness.flush();
    }

    const finalRows = harness.repository.findByPaymentReference(
      'PAY-20261218-HC5',
    );
    const finalSms = finalRows.find(
      (r) => r.channel === NOTIFICATION_CHANNELS.SMS,
    )!;
    const finalPush = finalRows.find(
      (r) => r.channel === NOTIFICATION_CHANNELS.Push,
    )!;

    expect(finalPush.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(finalSms.status).toBe(NOTIFICATION_STATUSES.Undelivered);
    expect(finalSms.retryCount).toBe(3);
    expect(harness.smsProvider.send).toHaveBeenCalledTimes(4);
    expect(harness.pushProvider.send).toHaveBeenCalledTimes(1);
  });
});
