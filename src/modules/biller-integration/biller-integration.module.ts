import { Module } from '@nestjs/common';
import { BillerAdapterRepository } from './repositories/biller-adapter.repository.js';

@Module({
  providers: [BillerAdapterRepository],
  exports: [BillerAdapterRepository],
})
export class BillerIntegrationModule {}
