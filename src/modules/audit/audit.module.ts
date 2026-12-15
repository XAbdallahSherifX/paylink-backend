import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service.js';
import { AUDIT_SERVICE } from './constants/audit.constants.js';
import { AuditLogRepository } from './repositories/audit-log.repository.js';

/**
 * Shared global auditing module exporting append-only `AuditService`
 * (and its `AUDIT_SERVICE` interface token) for injection across all
 * PayLink domain modules.
 */
@Global()
@Module({
  providers: [
    AuditLogRepository,
    AuditService,
    {
      provide: AUDIT_SERVICE,
      useExisting: AuditService,
    },
  ],
  exports: [AuditLogRepository, AuditService, AUDIT_SERVICE],
})
export class AuditModule {}
