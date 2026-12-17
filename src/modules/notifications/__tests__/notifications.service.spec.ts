import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryNotificationRepository } from '../../../../test/helpers/in-memory-notification.repository.js';
import {
  DEFAULT_TEST_NOW,
  buildCompletedPaymentEvent,
  buildFailedPaymentEvent,
  createMockProvider,
  type MockNotificationProvider,
} from '../../../../test/helpers/notification-test-fixtures.js';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATUSES,
} from '../contracts/notification-record.contract.js';
import { NotificationsService } from '../notifications.service.js';

describe('NotificationsService (unit)', () => {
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

  it('S-1: on COMPLETED with mobile and device token, creates exactly 2 Pending rows containing outcome, reference, billerName, and exact "1234.56 EGP"', async () => {
    const createPendingSpy = vi.spyOn(repository, 'createPending');
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S001',
      billerName: 'ElectroCo',
      totalAmount: '1234.56',
      customerMobile: '+201001234567',
      customerDeviceToken: 'fcm-token-s001',
    });

    await service.handlePaymentCompleted(event);

    expect(createPendingSpy).toHaveBeenCalledTimes(2);
    const createdSnapshots = repository.getCreationSnapshots();
    expect(createdSnapshots).toHaveLength(2);
    expect(
      createdSnapshots.map((row) => row.channel).sort(),
    ).toEqual([NOTIFICATION_CHANNELS.Push, NOTIFICATION_CHANNELS.SMS]);

    for (const row of createdSnapshots) {
      expect(row.status).toBe(NOTIFICATION_STATUSES.Pending);
      expect(row.retryCount).toBe(0);
      expect(row.deliveredAt).toBeNull();
      expect(row.paymentReference).toBe('PAY-20261218-S001');
      expect(row.outcome).toBe('Completed');
      expect(row.messageBody).toContain('Completed');
      expect(row.messageBody).toContain('PAY-20261218-S001');
      expect(row.messageBody).toContain('ElectroCo');
      expect(row.messageBody).toContain('1234.56 EGP');
    }
  });

  it('S-2: on COMPLETED with mobile only, creates and sends SMS only without invoking push provider', async () => {
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S002',
      customerMobile: '+201009998877',
      customerDeviceToken: null,
    });

    await service.handlePaymentCompleted(event);

    const rows = repository.all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.channel).toBe(NOTIFICATION_CHANNELS.SMS);
    expect(rows[0]?.recipientAddress).toBe('+201009998877');
    expect(smsProvider.send).toHaveBeenCalledTimes(1);
    expect(pushProvider.send).not.toHaveBeenCalled();
  });

  it('S-3: on COMPLETED with device token only, creates and sends Push only without invoking SMS provider', async () => {
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S003',
      customerMobile: null,
      customerDeviceToken: 'fcm-token-only-003',
    });

    await service.handlePaymentCompleted(event);

    const rows = repository.all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.channel).toBe(NOTIFICATION_CHANNELS.Push);
    expect(rows[0]?.recipientAddress).toBe('fcm-token-only-003');
    expect(pushProvider.send).toHaveBeenCalledTimes(1);
    expect(smsProvider.send).not.toHaveBeenCalled();
  });

  it('S-4: on COMPLETED with neither mobile nor device token, creates zero rows, performs zero sends, and does not throw', async () => {
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S004',
      customerMobile: null,
      customerDeviceToken: null,
      customerEmail: null,
    });

    await expect(service.handlePaymentCompleted(event)).resolves.toBeUndefined();

    expect(repository.all()).toHaveLength(0);
    expect(smsProvider.send).not.toHaveBeenCalled();
    expect(pushProvider.send).not.toHaveBeenCalled();
  });

  it('S-5: on FAILED, creates SMS and Push rows with customer-safe reason and hold-release/refund wording while excluding raw biller XML and provider error codes', async () => {
    const event = buildFailedPaymentEvent({
      paymentReference: 'PAY-20261218-S005',
      billerName: 'AquaCo',
      totalAmount: '1234.56',
      failureReason: 'Payment amount exceeds the bill due amount.',
      rawBillerXml:
        '<soap:Fault><faultcode>AQUA_ERR_402</faultcode><detail>OVERPAYMENT_REJECTED_XML</detail></soap:Fault>',
      rawBillerErrorCode: 'AQUA_ERR_402',
      providerErrorCode: 'ERR_SOAP_5009',
    });

    await service.handlePaymentFailed(event);

    const rows = repository.all();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.channel).sort()).toEqual([
      NOTIFICATION_CHANNELS.Push,
      NOTIFICATION_CHANNELS.SMS,
    ]);

    for (const row of rows) {
      expect(row.outcome).toBe('Failed');
      expect(row.messageBody).toMatch(/fail(ed|ure)?/i);
      expect(row.messageBody).toContain('PAY-20261218-S005');
      expect(row.messageBody).toContain(
        'Payment amount exceeds the bill due amount.',
      );
      expect(row.messageBody).toMatch(
        /released|refund(ed)?|returned to (your )?wallet/i,
      );
      expect(row.messageBody).not.toContain('<soap:Fault>');
      expect(row.messageBody).not.toContain('OVERPAYMENT_REJECTED_XML');
      expect(row.messageBody).not.toContain('AQUA_ERR_402');
      expect(row.messageBody).not.toContain('ERR_SOAP_5009');
      expect(row.messageBody).not.toMatch(/<[^>]+>/);
    }
  });

  it('S-6: when SMS provider rejects, Push still succeeds (Delivered) and SMS remains Pending with retryCount 0, lastError, and nextRetryAt without throwing', async () => {
    smsProvider.send.mockRejectedValueOnce(new Error('SMS gateway 503'));
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S006',
    });

    await expect(service.handlePaymentCompleted(event)).resolves.toBeUndefined();

    const rows = repository.all();
    const smsRow = rows.find((row) => row.channel === NOTIFICATION_CHANNELS.SMS);
    const pushRow = rows.find(
      (row) => row.channel === NOTIFICATION_CHANNELS.Push,
    );

    expect(pushRow).toBeDefined();
    expect(pushRow?.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(pushRow?.deliveredAt).toBeInstanceOf(Date);

    expect(smsRow).toBeDefined();
    expect(smsRow?.status).toBe(NOTIFICATION_STATUSES.Pending);
    expect(smsRow?.retryCount).toBe(0);
    expect(smsRow?.lastError).toContain('SMS gateway 503');
    expect(smsRow?.nextRetryAt).toBeInstanceOf(Date);
    expect(smsRow?.nextRetryAt?.getTime()).toBeGreaterThan(
      DEFAULT_TEST_NOW.getTime(),
    );
    expect(smsRow?.deliveredAt).toBeNull();
  });

  it('S-7: when Push provider rejects, SMS succeeds (Delivered) and Push remains Pending with retryCount 0, lastError, and nextRetryAt without throwing', async () => {
    pushProvider.send.mockRejectedValueOnce(
      new Error('FCM connection reset'),
    );
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S007',
    });

    await expect(service.handlePaymentCompleted(event)).resolves.toBeUndefined();

    const rows = repository.all();
    const smsRow = rows.find((row) => row.channel === NOTIFICATION_CHANNELS.SMS);
    const pushRow = rows.find(
      (row) => row.channel === NOTIFICATION_CHANNELS.Push,
    );

    expect(smsRow).toBeDefined();
    expect(smsRow?.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(smsRow?.deliveredAt).toBeInstanceOf(Date);

    expect(pushRow).toBeDefined();
    expect(pushRow?.status).toBe(NOTIFICATION_STATUSES.Pending);
    expect(pushRow?.retryCount).toBe(0);
    expect(pushRow?.lastError).toContain('FCM connection reset');
    expect(pushRow?.nextRetryAt).toBeInstanceOf(Date);
    expect(pushRow?.nextRetryAt?.getTime()).toBeGreaterThan(
      DEFAULT_TEST_NOW.getTime(),
    );
    expect(pushRow?.deliveredAt).toBeNull();
  });

  it('S-8: when both providers succeed, marks both rows Delivered with deliveredAt and retryCount 0', async () => {
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S008',
    });

    await service.handlePaymentCompleted(event);

    const rows = repository.all();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.status).toBe(NOTIFICATION_STATUSES.Delivered);
      expect(row.deliveredAt).toBeInstanceOf(Date);
      expect(row.retryCount).toBe(0);
      expect(row.lastError).toBeNull();
      expect(row.nextRetryAt).toBeNull();
    }
  });

  it('S-9a: when optional EMAIL_PROVIDER is configured and customerEmail is present, dispatches and delivers Email row alongside SMS and Push', async () => {
    const emailProvider = createMockProvider('email');
    const serviceWithEmail = new NotificationsService(
      repository,
      smsProvider,
      pushProvider,
      emailProvider,
    );
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S09A',
      customerEmail: 'sara@example.com',
    });

    await serviceWithEmail.handlePaymentCompleted(event);

    const rows = repository.all();
    expect(rows).toHaveLength(3);
    const emailRow = rows.find(
      (row) => row.channel === NOTIFICATION_CHANNELS.Email,
    );
    expect(emailRow).toBeDefined();
    expect(emailRow?.recipientAddress).toBe('sara@example.com');
    expect(emailRow?.status).toBe(NOTIFICATION_STATUSES.Delivered);
    expect(emailRow?.deliveredAt).toBeInstanceOf(Date);
    expect(emailProvider.send).toHaveBeenCalledTimes(1);
    expect(emailProvider.send).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: NOTIFICATION_CHANNELS.Email,
        to: 'sara@example.com',
        paymentReference: 'PAY-20261218-S09A',
      }),
    );
  });

  it('S-9b: when EMAIL_PROVIDER is not configured even if customerEmail is present, creates zero Email rows', async () => {
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S09B',
      customerEmail: 'sara@example.com',
    });

    await service.handlePaymentCompleted(event);

    const rows = repository.all();
    expect(rows).toHaveLength(2);
    expect(
      rows.some((row) => row.channel === NOTIFICATION_CHANNELS.Email),
    ).toBe(false);
  });

  it('S-10: duplicate COMPLETED event for the same paymentReference does not create a second row or resend', async () => {
    const event = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-S010',
    });

    await service.handlePaymentCompleted(event);
    await service.handlePaymentCompleted(event);

    const rows = repository.all();
    expect(rows).toHaveLength(2);
    expect(smsProvider.send).toHaveBeenCalledTimes(1);
    expect(pushProvider.send).toHaveBeenCalledTimes(1);
  });
});
