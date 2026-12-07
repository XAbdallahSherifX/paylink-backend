import { Module } from '@nestjs/common';
import { PaymentAttemptRepository } from './repositories/payment-attempt.repository.js';
import { PaymentRepository } from './repositories/payment.repository.js';
import { RefundRequestRepository } from './repositories/refund-request.repository.js';

@Module({
  providers: [
    PaymentRepository,
    PaymentAttemptRepository,
    RefundRequestRepository,
  ],
  exports: [
    PaymentRepository,
    PaymentAttemptRepository,
    RefundRequestRepository,
  ],
})
export class PaymentProcessingModule {}
