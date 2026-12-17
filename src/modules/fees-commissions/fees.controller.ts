import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface.js';
import { RolePolicy } from '../auth/policies/role.policy.js';
import {
  createPromotionSchema, feeRuleSchema, updatePromotionSchema,
  type CreatePromotionDto, type FeeRuleDto, type UpdatePromotionDto,
} from './dto/fees.dto.js';
import { FeesService } from './fees.service.js';

@Controller('admin')
@Authenticate()
@Can(RolePolicy, 'admin')
export class FeesController {
  constructor(private readonly fees: FeesService) {}

  @Get('billers/:billerId/fee-rule')
  getRule(@Param('billerId', ParseUUIDPipe) id: string) {
    return this.fees.getFeeRule(id);
  }

  @Put('billers/:billerId/fee-rule')
  setRule(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: feeRuleSchema }) dto: FeeRuleDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.fees.setFeeRule(id, dto, u);
  }

  @Post('billers/:billerId/promotions')
  createPromotion(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: createPromotionSchema }) dto: CreatePromotionDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.fees.createPromotion(id, dto, u);
  }

  @Patch('promotions/:promotionId')
  updatePromotion(
    @Param('promotionId', ParseUUIDPipe) id: string,
    @Body({ schema: updatePromotionSchema }) dto: UpdatePromotionDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.fees.updatePromotion(id, dto, u);
  }
}