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
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { SWAGGER_BEARER_AUTH_NAME } from '../../../common/swagger/setup-swagger.js';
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

@ApiTags('Reconciliation')
@ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
@Controller('reconciliation')
export class ReconciliationController {
  constructor(private readonly reconciliationService: ReconciliationService) {}

  @Post('upload')
  @Authenticate()
  @Can(RolePolicy, 'support')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Manually upload and reconcile a biller CSV/JSON settlement file (Support only)',
  })
  @ApiOkResponse({ description: 'Settlement file reconciled and report returned.' })
  @ApiBadRequestResponse({ description: 'Malformed or mismatched-date settlement file.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Support role required.' })
  @ApiNotFoundResponse({ description: 'Biller not found.' })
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
  @ApiOperation({
    summary: 'Get daily settlement reconciliation report for an Africa/Cairo date (Support only)',
  })
  @ApiParam({ name: 'date', example: '2026-12-17', description: 'Africa/Cairo business date (YYYY-MM-DD)' })
  @ApiOkResponse({ description: 'Daily reconciliation report returned.' })
  @ApiBadRequestResponse({ description: 'Invalid YYYY-MM-DD date format.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Support role required.' })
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
  @ApiOperation({
    summary: 'List unresolved discrepancies for a settlement file (Support only)',
  })
  @ApiParam({ name: 'fileId', format: 'uuid', description: 'SettlementFile UUID' })
  @ApiOkResponse({ description: 'Discrepancy items returned.' })
  @ApiBadRequestResponse({ description: 'Invalid fileId UUID.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Support role required.' })
  @ApiNotFoundResponse({ description: 'Settlement file not found.' })
  async getDiscrepancies(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('fileId', { schema: fileIdParamSchema }) fileId: string,
  ): Promise<readonly ReconciliationItemReportDto[]> {
    return this.reconciliationService.getDiscrepancies(fileId, actor);
  }
}
