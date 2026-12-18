import { Inject, Injectable, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { AuditService } from '../../audit/audit.service.js';
import { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import type {
  DailyReconciliationReportDto,
  ReconciliationFileReportDto,
  ReconciliationItemReportDto,
  RunReconciliationDto,
} from '../dto/reconciliation.dto.js';
import {
  SETTLEMENT_FILE_PROVIDER,
  type ISettlementFileProvider,
} from '../interfaces/settlement-file-provider.interface.js';
import { SettlementFileParser } from '../parsers/settlement-file.parser.js';
import { ReconciliationItemRepository } from '../repositories/reconciliation-item.repository.js';
import { SettlementFileRepository } from '../repositories/settlement-file.repository.js';

@Injectable()
export class ReconciliationService {
  constructor(
    private readonly settlementFileRepository: SettlementFileRepository,
    private readonly reconciliationItemRepository: ReconciliationItemRepository,
    private readonly paymentRepository: PaymentRepository,
    private readonly billerRepository: BillerRepository,
    private readonly settlementFileParser: SettlementFileParser,
    @Optional() private readonly auditService?: AuditService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
    @Optional()
    @Inject(SETTLEMENT_FILE_PROVIDER)
    private readonly settlementFileProvider?: ISettlementFileProvider,
  ) {}

  async processSettlementFile(
    _dto: RunReconciliationDto,
    _actor?: AuthenticatedUser,
  ): Promise<ReconciliationFileReportDto> {
    throw new Error('ReconciliationService.processSettlementFile is not implemented yet');
  }

  async runNightlyReconciliation(
    _settlementDate?: string,
  ): Promise<DailyReconciliationReportDto> {
    throw new Error('ReconciliationService.runNightlyReconciliation is not implemented yet');
  }

  async getReportByDate(
    _settlementDate: string,
    _actor?: AuthenticatedUser,
  ): Promise<DailyReconciliationReportDto> {
    throw new Error('ReconciliationService.getReportByDate is not implemented yet');
  }

  async getDiscrepancies(
    _fileId: string,
    _actor?: AuthenticatedUser,
  ): Promise<readonly ReconciliationItemReportDto[]> {
    throw new Error('ReconciliationService.getDiscrepancies is not implemented yet');
  }
}
