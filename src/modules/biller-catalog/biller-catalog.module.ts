import { Module } from '@nestjs/common';
import { BillerServiceRepository } from './repositories/biller-service.repository.js';
import { BillerRepository } from './repositories/biller.repository.js';

@Module({
  providers: [BillerRepository, BillerServiceRepository],
  exports: [BillerRepository, BillerServiceRepository],
})
export class BillerCatalogModule {}
