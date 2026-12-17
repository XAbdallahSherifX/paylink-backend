import { Global, Module, type DynamicModule } from '@nestjs/common';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { PAYMENT_UNKNOWN_EVENT } from '../../src/modules/notifications/constants/notifications.constants.js';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedNotificationEvent,
  type PaymentFailedNotificationEvent,
  type PaymentUnknownEvent,
} from '../../src/modules/notifications/contracts/payment-events.contract.js';
import { NotificationsRetryCron } from '../../src/modules/notifications/cron/notifications-retry.cron.js';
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
    EventEmitterModule.forRoot(),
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

  const eventEmitter = moduleRef.get(EventEmitter2);
  const retryCron = moduleRef.get(NotificationsRetryCron);

  return {
    moduleRef,
    repository,
    smsProvider,
    pushProvider,
    emailProvider,
    emitPaymentCompleted(payload: PaymentCompletedNotificationEvent): void {
      eventEmitter.emit(PAYMENT_EVENTS.COMPLETED, payload);
    },
    emitPaymentFailed(payload: PaymentFailedNotificationEvent): void {
      eventEmitter.emit(PAYMENT_EVENTS.FAILED, payload);
    },
    emitUnknown(payload: PaymentUnknownEvent): void {
      eventEmitter.emit(PAYMENT_UNKNOWN_EVENT, payload);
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
