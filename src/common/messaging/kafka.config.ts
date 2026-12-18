import { Transport, type KafkaOptions } from '@nestjs/microservices';
import { PAYMENT_EVENTS } from '../constants/events.js';

export const PAYMENT_KAFKA_CLIENT = 'PAYMENT_KAFKA_CLIENT' as const;
export const DEFAULT_KAFKA_CLIENT_ID = 'paylink-backend' as const;
export const DEFAULT_KAFKA_CONSUMER_GROUP_ID =
  'paylink-notifications-consumer' as const;

export const PAYMENT_KAFKA_TOPICS = {
  COMPLETED: PAYMENT_EVENTS.COMPLETED,
  FAILED: PAYMENT_EVENTS.FAILED,
} as const;

export type PaymentKafkaTopic =
  (typeof PAYMENT_KAFKA_TOPICS)[keyof typeof PAYMENT_KAFKA_TOPICS];

export function parseKafkaBrokers(raw?: string): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function isKafkaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseKafkaBrokers(env.KAFKA_BROKERS).length > 0;
}

export function getKafkaClientId(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.KAFKA_CLIENT_ID?.trim();
  return configured && configured.length > 0
    ? configured
    : DEFAULT_KAFKA_CLIENT_ID;
}

export function getKafkaConsumerGroupId(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.KAFKA_CONSUMER_GROUP_ID?.trim();
  return configured && configured.length > 0
    ? configured
    : DEFAULT_KAFKA_CONSUMER_GROUP_ID;
}

export function buildKafkaClientOptions(
  env: NodeJS.ProcessEnv = process.env,
): KafkaOptions {
  const brokers = parseKafkaBrokers(env.KAFKA_BROKERS);
  return {
    transport: Transport.KAFKA,
    options: {
      client: {
        clientId: getKafkaClientId(env),
        brokers: brokers.length > 0 ? brokers : ['localhost:29092'],
      },
      producerOnlyMode: true,
      producer: {
        allowAutoTopicCreation: true,
      },
    },
  };
}

export function buildKafkaMicroserviceOptions(
  env: NodeJS.ProcessEnv = process.env,
): KafkaOptions {
  return {
    transport: Transport.KAFKA,
    options: {
      client: {
        clientId: getKafkaClientId(env),
        brokers: parseKafkaBrokers(env.KAFKA_BROKERS),
      },
      consumer: {
        groupId: getKafkaConsumerGroupId(env),
        allowAutoTopicCreation: true,
      },
    },
  };
}
