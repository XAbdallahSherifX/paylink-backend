import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import {
  fileIdParamSchema,
  runReconciliationDtoSchema,
  settlementDateParamSchema,
  type DailyReconciliationReportDto,
  type ReconciliationFileReportDto,
  type ReconciliationItemReportDto,
  type RunReconciliationDto,
} from '../dto/reconciliation.dto.js';
import { ReconciliationService } from '../services/reconciliation.service.js';

@Controller('reconciliation')
export class ReconciliationController {
  constructor(private readonly reconciliationService: ReconciliationService) {}

  @Post('upload')
  @Authenticate()
  @Can(RolePolicy, 'supportOrAdmin')
  @HttpCode(HttpStatus.OK)
  async uploadSettlementFile(
    @CurrentUser() actor: AuthenticatedUser,
    @Body({ schema: runReconciliationDtoSchema }) dto: RunReconciliationDto,
  ): Promise<ReconciliationFileReportDto> {
    return this.reconciliationService.processSettlementFile(dto, actor);
  }

  @Get('reports/:date')
  @Authenticate()
  @Can(RolePolicy, 'support')
  @HttpCode(HttpStatus.OK)
  async getDailyReport(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('date', { schema: settlementDateParamSchema }) date: string,
  ): Promise<DailyReconciliationReportDto> {
    return this.reconciliationService.getReportByDate(date, actor);
  }

  @Get('files/:fileId/discrepancies')
  @Authenticate()
  @Can(RolePolicy, 'support')
  @HttpCode(HttpStatus.OK)
  async getDiscrepancies(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('fileId', { schema: fileIdParamSchema }) fileId: string,
  ): Promise<readonly ReconciliationItemReportDto[]> {
    return this.reconciliationService.getDiscrepancies(fileId, actor);
  }
}
