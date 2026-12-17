import { Authenticate } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Controller, Get, HttpCode, HttpStatus, Query } from '@nestjs/common';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import {
  dailyTotalsQuerySchema,
  type DailyTotalsQueryDto,
} from '../dto/daily-totals-query.dto.js';
import {
  AdminReportsService,
  type AdminDailyTotalsResponseDto,
} from '../services/admin-reports.service.js';

@Controller('admin/reports')
export class AdminReportsController {
  constructor(private readonly adminReportsService: AdminReportsService) {}

  @Get('daily-totals')
  @Authenticate()
  @Can(RolePolicy, 'admin')
  @HttpCode(HttpStatus.OK)
  async getDailyTotals(
    @Query({ schema: dailyTotalsQuerySchema }) query: DailyTotalsQueryDto,
  ): Promise<AdminDailyTotalsResponseDto> {
    return this.adminReportsService.getDailyTotals(query.date);
  }
}
