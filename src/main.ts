import { StandardSchemaValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { MicroserviceOptions } from '@nestjs/microservices';
import { AppModule } from './app.module.js';
import {
  buildKafkaMicroserviceOptions,
  isKafkaEnabled,
} from './common/messaging/kafka.config.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.enableShutdownHooks();

  if (isKafkaEnabled()) {
    app.connectMicroservice<MicroserviceOptions>(
      buildKafkaMicroserviceOptions(),
    );
    await app.startAllMicroservices();
  }

  await app.listen(process.env.PORT ?? 3000);
}
await bootstrap();
