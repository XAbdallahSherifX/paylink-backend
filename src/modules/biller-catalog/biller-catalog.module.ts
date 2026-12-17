import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { BillerCatalogService } from './biller-catalog.service.js';
import { BillersController } from './billers.controller.js';
import { BillerServiceRepository } from './repositories/biller-service.repository.js';
import { BillerRepository } from './repositories/biller.repository.js';
import { CatalogMetaRepository } from './repositories/catalog-meta.repository.js';

@Module({
  imports: [AuditModule],
  controllers: [BillersController],
  providers: [BillerRepository, BillerServiceRepository, CatalogMetaRepository, BillerCatalogService],
  exports: [BillerRepository, BillerServiceRepository, CatalogMetaRepository, BillerCatalogService],
})
export class BillerCatalogModule {}