import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryNotificationRepository } from '../../../../test/helpers/in-memory-notification.repository.js';
import {
  DEFAULT_TEST_NOW,
  buildNotificationRecord,
  createMockProvider,
  type MockNotificationProvider,
} from '../../../../test/helpers/notification-test-fixtures.js';
import {
  DEFAULT_NOTIFICATION_RETRY_DELAYS_MS,
  NOTIFICATION_MAX_RETRIES,
  NOTIFICATION_RETRY_DELAYS_MINUTES_ENV_KEY,
  loadNotificationRetryDelaysMs,
} from '../constants/notifications.constants.js';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATUSES,
} from '../contracts/notification-record.contract.js';
import { NotificationsService } from '../notifications.service.js';

describe('NotificationsService retry worker (unit)', () => {
  let repository: InMemoryNotificationRepository;
  let smsProvider: MockNotificationProvider;
  let pushProvider: MockNotificationProvider;
  let service: NotificationsService;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    vi.setSystemTime(DEFAULT_TEST_NOW);

    repository = new InMemoryNotificationRepository();
    smsProvider = createMockProvider('sms');
    pushProvider = createMockProvider('push');
    service = new NotificationsService(repository, smsProvider, pushProvider);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('R-1: calls NotificationRepository.findPendingRetries with maxRetries = 3', async () => {
    const findPendingRetriesSpy = vi.spyOn(repository, 'findPendingRetries');

    await service.processRetries();

    expect(findPendingRetriesSpy).toHaveBeenCalledTimes(1);
    expect(findPendingRetriesSpy).toHaveBeenCalledWith(NOTIFICATION_MAX_RETRIES);
  });

  it('R-2: when a due Pending row succeeds on retry, marks it Delivered with deliveredAt and clears nextRetryAt', async () => {
    const seeded = repository.seed(
      buildNotificationRecord({
        notificationId: '00000000-0000-4000-8000-000000000101',
        channel: NOTIFICATION_CHANNELS.SMS,
        status: NOTIFICATION_STATUSES.Pending,
        retryCount: 0,
        nextRetryAt: new Date(DEFAULT_TEST_NOW.getTime() - 1_000),
      }),
    );

    await service.processRetries();

    expect(smsProvider.send).toHaveBeenCalledTimes(1);
    const updated = repository.findById(seeded.notificationId);
    expect(updated?.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(updated?.deliveredAt).toBeInstanceOf(Date);
    expect(updated?.nextRetryAt).toBeNull();
  });

  it('R-3: when a due row at retryCount 0 fails, increments retryCount to 1, keeps Pending, records lastError, and sets future backoff nextRetryAt', async () => {
    smsProvider.send.mockRejectedValueOnce(new Error('Transient SMS 502'));
    const seeded = repository.seed(
      buildNotificationRecord({
        notificationId: '00000000-0000-4000-8000-000000000102',
        channel: NOTIFICATION_CHANNELS.SMS,
        status: NOTIFICATION_STATUSES.Pending,
        retryCount: 0,
        nextRetryAt: new Date(DEFAULT_TEST_NOW.getTime()),
      }),
    );

    await service.processRetries();

    const updated = repository.findById(seeded.notificationId);
    expect(updated?.status).toBe(NOTIFICATION_STATUSES.Pending);
    expect(updated?.retryCount).toBe(1);
    expect(updated?.lastError).toContain('Transient SMS 502');
    expect(updated?.nextRetryAt).toBeInstanceOf(Date);
    expect(updated?.nextRetryAt?.getTime()).toBeGreaterThan(
      DEFAULT_TEST_NOW.getTime(),
    );
    expect(updated?.deliveredAt).toBeNull();
  });

  it('R-4: when a due row at retryCount 2 fails, increments to 3, marks Undelivered, and logs final error', async () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    smsProvider.send.mockRejectedValueOnce(new Error('Permanent SMS outage'));

    const seeded = repository.seed(
      buildNotificationRecord({
        notificationId: '00000000-0000-4000-8000-000000000103',
        channel: NOTIFICATION_CHANNELS.SMS,
        status: NOTIFICATION_STATUSES.Pending,
        retryCount: 2,
        nextRetryAt: new Date(DEFAULT_TEST_NOW.getTime()),
      }),
    );

    await service.processRetries();

    const updated = repository.findById(seeded.notificationId);
    expect(updated?.status).toBe(NOTIFICATION_STATUSES.Undelivered);
    expect(updated?.retryCount).toBe(3);
    expect(updated?.lastError).toContain('Permanent SMS outage');
    expect(updated?.deliveredAt).toBeNull();
    expect(updated?.nextRetryAt).toBeNull();
    expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
    expect(String(loggerErrorSpy.mock.calls[0]?.[0] ?? '')).toMatch(
      /undelivered|Permanent SMS outage|00000000-0000-4000-8000-000000000103|PAY-20261218-0001/i,
    );
  });

  it('R-5: one due row throwing synchronously does not stop subsequent due rows from being processed', async () => {
    smsProvider.send.mockImplementationOnce(() => {
      throw new Error('Unexpected provider crash');
    });

    const firstRow = repository.seed(
      buildNotificationRecord({
        notificationId: '00000000-0000-4000-8000-000000000104',
        paymentReference: 'PAY-20261218-R05A',
        channel: NOTIFICATION_CHANNELS.SMS,
        status: NOTIFICATION_STATUSES.Pending,
        retryCount: 0,
        nextRetryAt: new Date(DEFAULT_TEST_NOW.getTime() - 2_000),
        createdAt: new Date(DEFAULT_TEST_NOW.getTime() - 120_000),
      }),
    );
    const secondRow = repository.seed(
      buildNotificationRecord({
        notificationId: '00000000-0000-4000-8000-000000000105',
        paymentReference: 'PAY-20261218-R05B',
        channel: NOTIFICATION_CHANNELS.Push,
        recipientAddress: 'fcm-token-r05',
        status: NOTIFICATION_STATUSES.Pending,
        retryCount: 0,
        nextRetryAt: new Date(DEFAULT_TEST_NOW.getTime() - 1_000),
        createdAt: new Date(DEFAULT_TEST_NOW.getTime() - 60_000),
      }),
    );

    await expect(service.processRetries()).resolves.toBeUndefined();

    const updatedFirst = repository.findById(firstRow.notificationId);
    const updatedSecond = repository.findById(secondRow.notificationId);
    expect(updatedFirst?.retryCount).toBe(1);
    expect(updatedSecond?.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(updatedSecond?.deliveredAt).toBeInstanceOf(Date);
    expect(pushProvider.send).toHaveBeenCalledTimes(1);
  });

  it('R-6: when findPendingRetries returns an empty list, completes as a no-op with zero provider or update calls', async () => {
    const markDeliveredSpy = vi.spyOn(repository, 'markDelivered');
    const markRetrySpy = vi.spyOn(repository, 'markRetryScheduled');
    const markUndeliveredSpy = vi.spyOn(repository, 'markUndelivered');

    await expect(service.processRetries()).resolves.toBeUndefined();

    expect(smsProvider.send).not.toHaveBeenCalled();
    expect(pushProvider.send).not.toHaveBeenCalled();
    expect(markDeliveredSpy).not.toHaveBeenCalled();
    expect(markRetrySpy).not.toHaveBeenCalled();
    expect(markUndeliveredSpy).not.toHaveBeenCalled();
  });

  it('R-7: loadNotificationRetryDelaysMs defaults to 1/5/15m and validates custom minute schedules', () => {
    expect(loadNotificationRetryDelaysMs({})).toEqual(
      DEFAULT_NOTIFICATION_RETRY_DELAYS_MS,
    );
    expect(
      loadNotificationRetryDelaysMs({
        [NOTIFICATION_RETRY_DELAYS_MINUTES_ENV_KEY]: '2, 10, 30',
      }),
    ).toEqual([120_000, 600_000, 1_800_000]);

    for (const invalid of ['0,5', '-1,5', 'abc', ',']) {
      expect(() =>
        loadNotificationRetryDelaysMs({
          [NOTIFICATION_RETRY_DELAYS_MINUTES_ENV_KEY]: invalid,
        }),
      ).toThrow();
    }
  });
});
