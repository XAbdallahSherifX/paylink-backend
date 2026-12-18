import {
  Catch,
  Injectable,
  Logger,
  type PipeTransform,
  type RpcExceptionFilter,
} from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { EMPTY, type Observable } from 'rxjs';
import {
  decodePaymentCompletedWireEvent,
  decodePaymentFailedWireEvent,
} from '../../../common/messaging/payment-events.wire.js';
import type {
  PaymentCompletedNotificationEvent,
  PaymentFailedNotificationEvent,
} from '../contracts/payment-events.contract.js';

@Catch()
export class KafkaPoisonMessageFilter implements RpcExceptionFilter<unknown> {
  private readonly logger = new Logger(KafkaPoisonMessageFilter.name);

  catch(exception: unknown): Observable<never> {
    const message =
      exception instanceof RpcException
        ? JSON.stringify(exception.getError())
        : exception instanceof Error
          ? exception.message
          : String(exception);
    this.logger.error(
      `Skipping malformed/unhandled Kafka payment event: ${message}`,
    );
    return EMPTY;
  }
}

@Injectable()
export class PaymentCompletedWirePipe
  implements PipeTransform<unknown, PaymentCompletedNotificationEvent>
{
  private readonly logger = new Logger(PaymentCompletedWirePipe.name);

  transform(value: unknown): PaymentCompletedNotificationEvent {
    try {
      return decodePaymentCompletedWireEvent(value);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Invalid payment.completed Kafka payload rejected: ${reason}`,
      );
      throw new RpcException(
        `Invalid payment.completed payload: ${reason}`,
      );
    }
  }
}

@Injectable()
export class PaymentFailedWirePipe
  implements PipeTransform<unknown, PaymentFailedNotificationEvent>
{
  private readonly logger = new Logger(PaymentFailedWirePipe.name);

  transform(value: unknown): PaymentFailedNotificationEvent {
    try {
      return decodePaymentFailedWireEvent(value);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Invalid payment.failed Kafka payload rejected: ${reason}`,
      );
      throw new RpcException(`Invalid payment.failed payload: ${reason}`);
    }
  }
}
