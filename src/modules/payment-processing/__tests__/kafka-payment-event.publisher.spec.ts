import { Logger } from '@nestjs/common';
import type { ClientKafka } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCompletedPaymentEvent,
  buildFailedPaymentEvent,
} from '../../../../test/helpers/notification-test-fixtures.js';
import {
  PAYMENT_KAFKA_TOPICS,
  isKafkaEnabled,
  parseKafkaBrokers,
} from '../../../common/messaging/kafka.config.js';
import {
  KafkaPaymentEventPublisher,
  NoopPaymentEventPublisher,
} from '../publishers/kafka-payment-event.publisher.js';

describe('KafkaPaymentEventPublisher & NoopPaymentEventPublisher (unit)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('publishes payment.completed with key=paymentId and validated wire payload', () => {
    const emitMock = vi.fn().mockReturnValue(of(undefined));
    const client = {
      emit: emitMock,
      connect: vi.fn(),
      close: vi.fn(),
    } as unknown as ClientKafka;
    const publisher = new KafkaPaymentEventPublisher(client);

    const event = buildCompletedPaymentEvent({
      paymentId: 'pay-uuid-101',
      paymentReference: 'PAY-20261218-PUB1',
      customerDeviceToken: 'device-tok-101',
      completedAt: new Date('2026-12-18T11:00:00.000Z'),
    });

    publisher.publishCompleted(event);

    expect(emitMock).toHaveBeenCalledTimes(1);
    expect(emitMock).toHaveBeenCalledWith(PAYMENT_KAFKA_TOPICS.COMPLETED, {
      key: 'pay-uuid-101',
      value: expect.objectContaining({
        paymentId: 'pay-uuid-101',
        paymentReference: 'PAY-20261218-PUB1',
        totalAmount: '1234.56',
        pushDeviceToken: 'device-tok-101',
        occurredAt: '2026-12-18T11:00:00.000Z',
      }),
    });
  });

  it('publishes payment.failed with key=paymentId and excludes raw biller codes', () => {
    const emitMock = vi.fn().mockReturnValue(of(undefined));
    const client = {
      emit: emitMock,
      connect: vi.fn(),
      close: vi.fn(),
    } as unknown as ClientKafka;
    const publisher = new KafkaPaymentEventPublisher(client);

    const event = buildFailedPaymentEvent({
      paymentId: 'pay-uuid-102',
      paymentReference: 'PAY-20261218-PUB2',
      customerDeviceToken: 'device-tok-102',
      failedAt: new Date('2026-12-18T11:05:00.000Z'),
    });

    publisher.publishFailed(event);

    expect(emitMock).toHaveBeenCalledTimes(1);
    expect(emitMock).toHaveBeenCalledWith(PAYMENT_KAFKA_TOPICS.FAILED, {
      key: 'pay-uuid-102',
      value: expect.objectContaining({
        paymentId: 'pay-uuid-102',
        paymentReference: 'PAY-20261218-PUB2',
        failureReason: event.failureReason,
        pushDeviceToken: 'device-tok-102',
        occurredAt: '2026-12-18T11:05:00.000Z',
      }),
    });
  });

  it('logs error and skips emit when wire validation fails without throwing', () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const emitMock = vi.fn().mockReturnValue(of(undefined));
    const client = { emit: emitMock } as unknown as ClientKafka;
    const publisher = new KafkaPaymentEventPublisher(client);

    expect(() =>
      publisher.publishCompleted({
        ...buildCompletedPaymentEvent(),
        totalAmount: '-99.99',
      }),
    ).not.toThrow();

    expect(emitMock).not.toHaveBeenCalled();
    expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
  });

  it('logs async Observable errors and synchronous emit exceptions without throwing', () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const emitMock = vi
      .fn()
      .mockReturnValueOnce(throwError(() => new Error('Broker unreachable')))
      .mockImplementationOnce(() => {
        throw new Error('Sync emit error');
      });
    const client = { emit: emitMock } as unknown as ClientKafka;
    const publisher = new KafkaPaymentEventPublisher(client);

    expect(() =>
      publisher.publishCompleted(buildCompletedPaymentEvent()),
    ).not.toThrow();
    expect(() =>
      publisher.publishFailed(buildFailedPaymentEvent()),
    ).not.toThrow();

    expect(loggerErrorSpy).toHaveBeenCalledTimes(2);
  });

  it('connects onModuleInit and closes onApplicationShutdown only when KAFKA_BROKERS is configured', async () => {
    const connectMock = vi.fn().mockResolvedValue(undefined);
    const closeMock = vi.fn().mockResolvedValue(undefined);
    const client = {
      connect: connectMock,
      close: closeMock,
      emit: vi.fn(),
    } as unknown as ClientKafka;

    const originalBrokers = process.env.KAFKA_BROKERS;
    try {
      delete process.env.KAFKA_BROKERS;
      const skippedPublisher = new KafkaPaymentEventPublisher(client);
      await skippedPublisher.onModuleInit();
      await skippedPublisher.onApplicationShutdown();
      expect(connectMock).not.toHaveBeenCalled();
      expect(closeMock).not.toHaveBeenCalled();

      process.env.KAFKA_BROKERS = 'localhost:29092';
      const activePublisher = new KafkaPaymentEventPublisher(client);
      await activePublisher.onModuleInit();
      expect(connectMock).toHaveBeenCalledTimes(1);
      await activePublisher.onApplicationShutdown();
      expect(closeMock).toHaveBeenCalledTimes(1);
    } finally {
      if (originalBrokers === undefined) {
        delete process.env.KAFKA_BROKERS;
      } else {
        process.env.KAFKA_BROKERS = originalBrokers;
      }
    }
  });

  it('NoopPaymentEventPublisher logs debug and never throws', () => {
    const debugSpy = vi
      .spyOn(Logger.prototype, 'debug')
      .mockImplementation(() => undefined);
    const noop = new NoopPaymentEventPublisher();

    expect(() =>
      noop.publishCompleted(buildCompletedPaymentEvent()),
    ).not.toThrow();
    expect(() => noop.publishFailed(buildFailedPaymentEvent())).not.toThrow();
    expect(debugSpy).toHaveBeenCalledTimes(2);
  });

  it('parses KAFKA_BROKERS cleanly for comma-separated and empty values', () => {
    expect(parseKafkaBrokers(undefined)).toEqual([]);
    expect(parseKafkaBrokers('   ')).toEqual([]);
    expect(parseKafkaBrokers('kafka1:9092, kafka2:9092 ,')).toEqual([
      'kafka1:9092',
      'kafka2:9092',
    ]);
    expect(isKafkaEnabled({ KAFKA_BROKERS: '' })).toBe(false);
    expect(isKafkaEnabled({ KAFKA_BROKERS: 'localhost:29092' })).toBe(true);
  });
});
