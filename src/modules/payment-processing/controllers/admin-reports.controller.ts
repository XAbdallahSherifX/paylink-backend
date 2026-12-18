import { Authenticate } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Controller, Get, HttpCode, HttpStatus, Query } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { SWAGGER_BEARER_AUTH_NAME } from '../../../common/swagger/setup-swagger.js';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import {
  dailyTotalsQuerySchema,
  type DailyTotalsQueryDto,
} from '../dto/daily-totals-query.dto.js';
import {
  AdminReportsService,
  type AdminDailyTotalsResponseDto,
} from '../services/admin-reports.service.js';

@ApiTags('Admin Reports')
@ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
@Controller('admin/reports')
export class AdminReportsController {
  constructor(private readonly adminReportsService: AdminReportsService) {}

  @Get('daily-totals')
  @Authenticate()
  @Can(RolePolicy, 'admin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get daily EGP bill payment totals, fee revenue, and agent commissions (Admin only)',
  })
  @ApiOkResponse({ description: 'Daily Africa/Cairo financial totals report returned.' })
  @ApiBadRequestResponse({ description: 'Invalid YYYY-MM-DD date query parameter.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  async getDailyTotals(
    @Query({ schema: dailyTotalsQuerySchema }) query: DailyTotalsQueryDto,
  ): Promise<AdminDailyTotalsResponseDto> {
    return this.adminReportsService.getDailyTotals(query.date);
  }
}
