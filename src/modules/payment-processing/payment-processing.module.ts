import { forwardRef, Module } from '@nestjs/common';
import { BillerCatalogModule } from '../biller-catalog/biller-catalog.module.js';
import { BillerIntegrationModule } from '../biller-integration/biller-integration.module.js';
import { FeesCommissionsModule } from '../fees-commissions/fees-commissions.module.js';
import { FraudChecksModule } from '../fraud-checks/fraud-checks.module.js';
import { PaymentsController } from './controllers/payments.controller.js';
import { PaymentAttemptRepository } from './repositories/payment-attempt.repository.js';
import { PaymentRepository } from './repositories/payment.repository.js';
import { RefundRequestRepository } from './repositories/refund-request.repository.js';
import { PaymentsService } from './services/payments.service.js';
import { PaymentStateMachine } from './state-machine/payment-state-machine.js';

@Module({
  imports: [
    BillerCatalogModule,
    FeesCommissionsModule,
    forwardRef(() => FraudChecksModule),
    forwardRef(() => BillerIntegrationModule),
  ],
  controllers: [PaymentsController],
  providers: [
    PaymentRepository,
    PaymentAttemptRepository,
    RefundRequestRepository,
    PaymentStateMachine,
    PaymentsService,
  ],
  exports: [
    PaymentRepository,
    PaymentAttemptRepository,
    RefundRequestRepository,
    PaymentStateMachine,
    PaymentsService,
  ],
})
export class PaymentProcessingModule {}
