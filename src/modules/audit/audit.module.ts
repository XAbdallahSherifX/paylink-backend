import { Module } from '@nestjs/common';
import { AuditLogRepository } from './repositories/audit-log.repository.js';

@Module({
  providers: [AuditLogRepository],
  exports: [AuditLogRepository],
})
export class AuditModule {}
