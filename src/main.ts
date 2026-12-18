import { StandardSchemaValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { MicroserviceOptions } from '@nestjs/microservices';
import { AppModule } from './app.module.js';
import {
  buildKafkaMicroserviceOptions,
  isKafkaEnabled,
} from './common/messaging/kafka.config.js';
import { setupSwagger } from './common/swagger/setup-swagger.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  setupSwagger(app);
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
