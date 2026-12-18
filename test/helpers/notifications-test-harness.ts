import { Global, Logger, Module, type DynamicModule } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  decodePaymentCompletedWireEvent,
  decodePaymentFailedWireEvent,
  encodePaymentCompletedWireEvent,
  encodePaymentFailedWireEvent,
} from '../../src/common/messaging/payment-events.wire.js';
import type {
  PaymentCompletedNotificationEvent,
  PaymentFailedNotificationEvent,
  PaymentUnknownEvent,
} from '../../src/modules/notifications/contracts/payment-events.contract.js';
import { NotificationsRetryCron } from '../../src/modules/notifications/cron/notifications-retry.cron.js';
import { PaymentEventsListener } from '../../src/modules/notifications/listeners/payment-events.listener.js';
import { NotificationsModule } from '../../src/modules/notifications/notifications.module.js';
import {
  EMAIL_PROVIDER,
  PUSH_PROVIDER,
  SMS_PROVIDER,
  type NotificationProvider,
} from '../../src/modules/notifications/ports/notification-provider.port.js';
import { NotificationRepository } from '../../src/modules/notifications/repositories/notification.repository.js';
import { InMemoryNotificationRepository } from './in-memory-notification.repository.js';
import {
  createMockProvider,
  type MockNotificationProvider,
} from './notification-test-fixtures.js';

const nativeSetImmediate = globalThis.setImmediate;
const harnessLogger = new Logger('NotificationsTestHarness');

@Global()
@Module({})
class TestEmailProviderModule {
  static register(provider: NotificationProvider): DynamicModule {
    return {
      module: TestEmailProviderModule,
      providers: [{ provide: EMAIL_PROVIDER, useValue: provider }],
      exports: [EMAIL_PROVIDER],
    };
  }
}

export interface NotificationsTestHarnessOptions {
  readonly repository?: InMemoryNotificationRepository;
  readonly smsProvider?: MockNotificationProvider;
  readonly pushProvider?: MockNotificationProvider;
  readonly emailProvider?: MockNotificationProvider;
}

export interface NotificationsTestHarness {
  readonly moduleRef: TestingModule;
  readonly repository: InMemoryNotificationRepository;
  readonly smsProvider: MockNotificationProvider;
  readonly pushProvider: MockNotificationProvider;
  readonly emailProvider?: MockNotificationProvider;
  emitPaymentCompleted(payload: PaymentCompletedNotificationEvent): void;
  emitPaymentFailed(payload: PaymentFailedNotificationEvent): void;
  emitUnknown(payload: PaymentUnknownEvent): void;
  triggerRetryCron(): Promise<void>;
  flush(turns?: number): Promise<void>;
  close(): Promise<void>;
}

export async function createNotificationsTestHarness(
  options: NotificationsTestHarnessOptions = {},
): Promise<NotificationsTestHarness> {
  const repository = options.repository ?? new InMemoryNotificationRepository();
  const smsProvider = options.smsProvider ?? createMockProvider('sms');
  const pushProvider = options.pushProvider ?? createMockProvider('push');
  const emailProvider = options.emailProvider;

  const imports = [
    NotificationsModule,
    ...(emailProvider ? [TestEmailProviderModule.register(emailProvider)] : []),
  ];

  const moduleRef = await Test.createTestingModule({ imports })
    .overrideProvider(NotificationRepository)
    .useValue(repository)
    .overrideProvider(SMS_PROVIDER)
    .useValue(smsProvider)
    .overrideProvider(PUSH_PROVIDER)
    .useValue(pushProvider)
    .compile();

  await moduleRef.init();

  const listener = moduleRef.get(PaymentEventsListener);
  const retryCron = moduleRef.get(NotificationsRetryCron);

  return {
    moduleRef,
    repository,
    smsProvider,
    pushProvider,
    emailProvider,
    emitPaymentCompleted(payload: PaymentCompletedNotificationEvent): void {
      const wire = encodePaymentCompletedWireEvent(payload);
      const roundTripped: unknown = JSON.parse(JSON.stringify(wire));
      const decoded = decodePaymentCompletedWireEvent(roundTripped);
      nativeSetImmediate(() => {
        void listener.onPaymentCompleted(decoded);
      });
    },
    emitPaymentFailed(payload: PaymentFailedNotificationEvent): void {
      const wire = encodePaymentFailedWireEvent(payload);
      const roundTripped: unknown = JSON.parse(JSON.stringify(wire));
      const decoded = decodePaymentFailedWireEvent(roundTripped);
      nativeSetImmediate(() => {
        void listener.onPaymentFailed(decoded);
      });
    },
    emitUnknown(payload: PaymentUnknownEvent): void {
      harnessLogger.debug(
        `Ignored non-terminal payment state "${payload.status}" for ${payload.paymentReference}: no Kafka topic exists`,
      );
    },
    async triggerRetryCron(): Promise<void> {
      await retryCron.handleRetries();
    },
    async flush(turns = 5): Promise<void> {
      for (let i = 0; i < turns; i += 1) {
        await new Promise<void>((resolve) => {
          nativeSetImmediate(resolve);
        });
        await Promise.resolve();
      }
    },
    async close(): Promise<void> {
      await moduleRef.close();
    },
  };
}
