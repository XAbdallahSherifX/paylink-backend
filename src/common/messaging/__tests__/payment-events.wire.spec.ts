import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { lastValueFrom } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryNotificationRepository } from '../../../../test/helpers/in-memory-notification.repository.js';
import {
  DEFAULT_TEST_NOW,
  buildCompletedPaymentEvent,
  buildFailedPaymentEvent,
  createMockProvider,
} from '../../../../test/helpers/notification-test-fixtures.js';
import { NOTIFICATION_STATUSES } from '../../../modules/notifications/contracts/notification-record.contract.js';
import { PaymentEventsListener } from '../../../modules/notifications/listeners/payment-events.listener.js';
import { NotificationsService } from '../../../modules/notifications/notifications.service.js';
import {
  KafkaPoisonMessageFilter,
  PaymentCompletedWirePipe,
  PaymentFailedWirePipe,
} from '../../../modules/notifications/pipes/payment-event-wire.pipes.js';
import {
  decodePaymentCompletedWireEvent,
  decodePaymentFailedWireEvent,
  encodePaymentCompletedWireEvent,
  encodePaymentFailedWireEvent,
} from '../payment-events.wire.js';

describe('Payment Events Wire Contracts & Pipes (unit)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('encodes and decodes payment.completed wire JSON, renaming pushDeviceToken <-> customerDeviceToken and reviving Date', () => {
    const internal = buildCompletedPaymentEvent({
      paymentReference: 'PAY-20261218-WIRE1',
      customerDeviceToken: 'fcm-wire-token-1',
      customerEmail: 'wire@example.com',
      completedAt: new Date('2026-12-18T10:15:30.123Z'),
    });

    const wire = encodePaymentCompletedWireEvent(internal);
    expect(wire).toMatchObject({
      paymentId: internal.paymentId,
      paymentReference: 'PAY-20261218-WIRE1',
      customerId: internal.customerId,
      totalAmount: '1234.56',
      pushDeviceToken: 'fcm-wire-token-1',
      customerEmail: 'wire@example.com',
      occurredAt: '2026-12-18T10:15:30.123Z',
    });
    expect('customerDeviceToken' in wire).toBe(false);
    expect('completedAt' in wire).toBe(false);

    const parsedJson: unknown = JSON.parse(JSON.stringify(wire));
    const decoded = decodePaymentCompletedWireEvent(parsedJson);

    expect(decoded.completedAt).toBeInstanceOf(Date);
    expect(decoded.completedAt.toISOString()).toBe('2026-12-18T10:15:30.123Z');
    expect(decoded.customerDeviceToken).toBe('fcm-wire-token-1');
    expect(decoded.totalAmount).toBe('1234.56');
  });

  it('encodes and decodes payment.failed wire JSON while stripping raw biller XML and provider error codes', () => {
    const internal = buildFailedPaymentEvent({
      paymentReference: 'PAY-20261218-WIRE2',
      customerDeviceToken: 'fcm-wire-token-2',
      failedAt: new Date('2026-12-18T10:20:00.000Z'),
    });

    const wire = encodePaymentFailedWireEvent(internal);
    const serialized = JSON.stringify(wire);

    expect(serialized).not.toContain('AQUA_ERR_402');
    expect(serialized).not.toContain('ERR_SOAP_5009');
    expect(serialized).not.toContain('OVERPAYMENT_REJECTED_XML');
    expect(wire.occurredAt).toBe('2026-12-18T10:20:00.000Z');
    expect(wire.pushDeviceToken).toBe('fcm-wire-token-2');

    const decoded = decodePaymentFailedWireEvent(JSON.parse(serialized));
    expect(decoded.failedAt).toBeInstanceOf(Date);
    expect(decoded.failedAt.toISOString()).toBe('2026-12-18T10:20:00.000Z');
    expect(decoded.customerDeviceToken).toBe('fcm-wire-token-2');
    expect(decoded.failureReason).toBe(internal.failureReason);
  });

  it('rejects invalid wire payloads on both encode and decode', () => {
    expect(() =>
      encodePaymentCompletedWireEvent({
        ...buildCompletedPaymentEvent(),
        totalAmount: 'not-a-decimal',
      }),
    ).toThrow();

    expect(() =>
      decodePaymentCompletedWireEvent({
        paymentId: 'p-1',
        paymentReference: 'PAY-1',
        customerId: 'c-1',
        agentId: null,
        billAmount: '10.00',
        serviceFee: '2.50',
        totalAmount: '12.5',
        occurredAt: 'not-an-iso-date',
      }),
    ).toThrow();

    expect(() =>
      decodePaymentFailedWireEvent({
        paymentId: 'p-1',
        paymentReference: 'PAY-1',
        totalAmount: '10.00',
        failureReason: 'Refused',
        occurredAt: DEFAULT_TEST_NOW.toISOString(),
      }),
    ).toThrow();
  });

  it('PaymentCompletedWirePipe and PaymentFailedWirePipe decode valid payloads and log+throw RpcException on malformed payloads', () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    const completedPipe = new PaymentCompletedWirePipe();
    const failedPipe = new PaymentFailedWirePipe();

    const completedWire = encodePaymentCompletedWireEvent(
      buildCompletedPaymentEvent(),
    );
    const failedWire = encodePaymentFailedWireEvent(buildFailedPaymentEvent());

    expect(completedPipe.transform(completedWire).completedAt).toBeInstanceOf(
      Date,
    );
    expect(failedPipe.transform(failedWire).failedAt).toBeInstanceOf(Date);

    expect(() => completedPipe.transform({ bad: 'payload' })).toThrow(
      RpcException,
    );
    expect(() => failedPipe.transform('corrupt-string')).toThrow(RpcException);
    expect(loggerErrorSpy).toHaveBeenCalledTimes(2);
  });

  it('KafkaPoisonMessageFilter logs RpcException and unexpected errors and returns EMPTY without throwing', async () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    const filter = new KafkaPoisonMessageFilter();

    const rpcResult = await lastValueFrom(
      filter.catch(new RpcException('bad wire payload')),
      { defaultValue: undefined },
    );
    const errorResult = await lastValueFrom(
      filter.catch(new Error('unexpected deserialization crash')),
      { defaultValue: undefined },
    );

    expect(rpcResult).toBeUndefined();
    expect(errorResult).toBeUndefined();
    expect(loggerErrorSpy).toHaveBeenCalledTimes(2);
  });

  it('deduplicates duplicate decoded Kafka consumption across wire decode -> PaymentEventsListener -> NotificationsService', async () => {
    const repository = new InMemoryNotificationRepository();
    const smsProvider = createMockProvider('sms');
    const pushProvider = createMockProvider('push');
    const service = new NotificationsService(
      repository,
      smsProvider,
      pushProvider,
    );
    const listener = new PaymentEventsListener(service);

    const wire = encodePaymentCompletedWireEvent(
      buildCompletedPaymentEvent({ paymentReference: 'PAY-20261218-DUPW' }),
    );
    const wireJson = JSON.stringify(wire);

    const firstDecoded = decodePaymentCompletedWireEvent(
      JSON.parse(wireJson) as unknown,
    );
    const secondDecoded = decodePaymentCompletedWireEvent(
      JSON.parse(wireJson) as unknown,
    );

    await listener.onPaymentCompleted(firstDecoded);
    await listener.onPaymentCompleted(secondDecoded);

    const rows = repository.findByPaymentReference('PAY-20261218-DUPW');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.status).toBe(NOTIFICATION_STATUSES.Delivered);
    }
    expect(smsProvider.send).toHaveBeenCalledTimes(1);
    expect(pushProvider.send).toHaveBeenCalledTimes(1);
  });
});
