import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import type { ClientKafka } from '@nestjs/microservices';
import type {
  PaymentCompletedEvent,
  PaymentFailedEvent,
} from '../../../common/constants/events.js';
import {
  PAYMENT_KAFKA_CLIENT,
  PAYMENT_KAFKA_TOPICS,
  isKafkaEnabled,
} from '../../../common/messaging/kafka.config.js';
import {
  encodePaymentCompletedWireEvent,
  encodePaymentFailedWireEvent,
} from '../../../common/messaging/payment-events.wire.js';
import type { PaymentEventPublisher } from '../ports/payment-event-publisher.port.js';

@Injectable()
export class NoopPaymentEventPublisher implements PaymentEventPublisher {
  private readonly logger = new Logger(NoopPaymentEventPublisher.name);

  publishCompleted(event: PaymentCompletedEvent): void {
    this.logger.debug(
      `KAFKA_BROKERS not set; skipped publishing "${PAYMENT_KAFKA_TOPICS.COMPLETED}" for payment ${event.paymentReference}`,
    );
  }

  publishFailed(event: PaymentFailedEvent): void {
    this.logger.debug(
      `KAFKA_BROKERS not set; skipped publishing "${PAYMENT_KAFKA_TOPICS.FAILED}" for payment ${event.paymentReference}`,
    );
  }
}

@Injectable()
export class KafkaPaymentEventPublisher
  implements PaymentEventPublisher, OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(KafkaPaymentEventPublisher.name);
  private connected = false;

  constructor(
    @Inject(PAYMENT_KAFKA_CLIENT)
    private readonly kafkaClient: ClientKafka,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!isKafkaEnabled()) {
      return;
    }
    await this.kafkaClient.connect();
    this.connected = true;
  }

  async onApplicationShutdown(): Promise<void> {
    if (!this.connected) {
      return;
    }
    this.connected = false;
    await this.kafkaClient.close();
  }

  publishCompleted(event: PaymentCompletedEvent): void {
    try {
      const wire = encodePaymentCompletedWireEvent(event);
      this.kafkaClient
        .emit(PAYMENT_KAFKA_TOPICS.COMPLETED, {
          key: wire.paymentId,
          value: wire,
        })
        .subscribe({
          error: (error: unknown) => {
            this.logger.error(
              `Failed publishing "${PAYMENT_KAFKA_TOPICS.COMPLETED}" for payment ${event.paymentReference}`,
              error instanceof Error ? error.stack : String(error),
            );
          },
        });
    } catch (error) {
      this.logger.error(
        `Failed encoding/emitting "${PAYMENT_KAFKA_TOPICS.COMPLETED}" for payment ${event.paymentReference}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  publishFailed(event: PaymentFailedEvent): void {
    try {
      const wire = encodePaymentFailedWireEvent(event);
      this.kafkaClient
        .emit(PAYMENT_KAFKA_TOPICS.FAILED, {
          key: wire.paymentId,
          value: wire,
        })
        .subscribe({
          error: (error: unknown) => {
            this.logger.error(
              `Failed publishing "${PAYMENT_KAFKA_TOPICS.FAILED}" for payment ${event.paymentReference}`,
              error instanceof Error ? error.stack : String(error),
            );
          },
        });
    } catch (error) {
      this.logger.error(
        `Failed encoding/emitting "${PAYMENT_KAFKA_TOPICS.FAILED}" for payment ${event.paymentReference}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
