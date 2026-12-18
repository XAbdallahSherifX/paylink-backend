import { forwardRef, Module } from '@nestjs/common';
import { ClientsModule } from '@nestjs/microservices';
import {
  PAYMENT_KAFKA_CLIENT,
  buildKafkaClientOptions,
  isKafkaEnabled,
} from '../../common/messaging/kafka.config.js';
import { AccountsWalletModule } from '../accounts-wallet/accounts-wallet.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { BillerCatalogModule } from '../biller-catalog/biller-catalog.module.js';
import { BillerIntegrationModule } from '../biller-integration/biller-integration.module.js';
import { FeesCommissionsModule } from '../fees-commissions/fees-commissions.module.js';
import { FraudChecksModule } from '../fraud-checks/fraud-checks.module.js';
import { AdminReportsController } from './controllers/admin-reports.controller.js';
import { PaymentsController } from './controllers/payments.controller.js';
import { SupportPaymentsController } from './controllers/support-payments.controller.js';
import { SupportRefundRequestsController } from './controllers/support-refund-requests.controller.js';
import { ReconciliationEventsListener } from './listeners/reconciliation-events.listener.js';
import {
  PAYMENT_EVENT_PUBLISHER,
  type PaymentEventPublisher,
} from './ports/payment-event-publisher.port.js';
import {
  KafkaPaymentEventPublisher,
  NoopPaymentEventPublisher,
} from './publishers/kafka-payment-event.publisher.js';
import { PaymentAttemptRepository } from './repositories/payment-attempt.repository.js';
import { PaymentRepository } from './repositories/payment.repository.js';
import { RefundRequestRepository } from './repositories/refund-request.repository.js';
import { AdminReportsService } from './services/admin-reports.service.js';
import { PaymentExecutionService } from './services/payment-execution.service.js';
import { PaymentIdempotencyService } from './services/payment-idempotency.service.js';
import { PaymentPreparationService } from './services/payment-preparation.service.js';
import { PaymentsService } from './services/payments.service.js';
import { RefundRequestsService } from './services/refund-requests.service.js';
import { SupportPaymentsService } from './services/support-payments.service.js';
import { PaymentStateMachine } from './state-machine/payment-state-machine.js';

@Module({
  imports: [
    AccountsWalletModule,
    AuditModule,
    BillerCatalogModule,
    FeesCommissionsModule,
    ClientsModule.registerAsync([
      {
        name: PAYMENT_KAFKA_CLIENT,
        useFactory: () => buildKafkaClientOptions(),
      },
    ]),
    forwardRef(() => FraudChecksModule),
    forwardRef(() => BillerIntegrationModule),
  ],
  controllers: [
    PaymentsController,
    SupportPaymentsController,
    SupportRefundRequestsController,
    AdminReportsController,
  ],
  providers: [
    PaymentRepository,
    PaymentAttemptRepository,
    RefundRequestRepository,
    PaymentStateMachine,
    PaymentIdempotencyService,
    PaymentPreparationService,
    KafkaPaymentEventPublisher,
    NoopPaymentEventPublisher,
    {
      provide: PAYMENT_EVENT_PUBLISHER,
      inject: [KafkaPaymentEventPublisher, NoopPaymentEventPublisher],
      useFactory: (
        kafkaPublisher: KafkaPaymentEventPublisher,
        noopPublisher: NoopPaymentEventPublisher,
      ): PaymentEventPublisher =>
        isKafkaEnabled() ? kafkaPublisher : noopPublisher,
    },
    PaymentExecutionService,
    PaymentsService,
    SupportPaymentsService,
    RefundRequestsService,
    AdminReportsService,
    ReconciliationEventsListener,
  ],
  exports: [
    PaymentRepository,
    PaymentAttemptRepository,
    RefundRequestRepository,
    PaymentStateMachine,
    PaymentIdempotencyService,
    PaymentPreparationService,
    PAYMENT_EVENT_PUBLISHER,
    PaymentExecutionService,
    PaymentsService,
    SupportPaymentsService,
    RefundRequestsService,
    AdminReportsService,
    ReconciliationEventsListener,
  ],
})
export class PaymentProcessingModule {}
