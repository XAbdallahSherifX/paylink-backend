import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface.js';
import { SWAGGER_BEARER_AUTH_NAME } from '../../common/swagger/setup-swagger.js';
import { RolePolicy } from '../auth/policies/role.policy.js';
import {
  createPromotionSchema, feeRuleSchema, updatePromotionSchema,
  type CreatePromotionDto, type FeeRuleDto, type UpdatePromotionDto,
} from './dto/fees.dto.js';
import { FeesService } from './fees.service.js';

@ApiTags('Fees & Promotions')
@ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
@Controller('admin')
@Authenticate()
@Can(RolePolicy, 'admin')
export class FeesController {
  constructor(private readonly fees: FeesService) {}

  @Get('billers/:billerId/fee-rule')
  @ApiOperation({ summary: 'Get active fee rule for a biller (Admin only)' })
  @ApiParam({ name: 'billerId', format: 'uuid', description: 'Biller UUID' })
  @ApiOkResponse({ description: 'Fee rule returned.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Biller or fee rule not found.' })
  getRule(@Param('billerId', ParseUUIDPipe) id: string) {
    return this.fees.getFeeRule(id);
  }

  @Put('billers/:billerId/fee-rule')
  @ApiOperation({ summary: 'Create or replace biller fee rule (Admin only)' })
  @ApiParam({ name: 'billerId', format: 'uuid', description: 'Biller UUID' })
  @ApiOkResponse({ description: 'Fee rule saved and audited.' })
  @ApiBadRequestResponse({ description: 'Invalid fee strategy payload.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Biller not found.' })
  setRule(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: feeRuleSchema }) dto: FeeRuleDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.fees.setFeeRule(id, dto, u);
  }

  @Post('billers/:billerId/promotions')
  @ApiOperation({ summary: 'Create zero-fee promotional window for a biller (Admin only)' })
  @ApiParam({ name: 'billerId', format: 'uuid', description: 'Biller UUID' })
  @ApiCreatedResponse({ description: 'Promotion created and audited.' })
  @ApiBadRequestResponse({ description: 'Invalid promotion date window.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Biller not found.' })
  @ApiConflictResponse({ description: 'Overlapping promotion window for this biller.' })
  createPromotion(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: createPromotionSchema }) dto: CreatePromotionDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.fees.createPromotion(id, dto, u);
  }

  @Patch('promotions/:promotionId')
  @ApiOperation({ summary: 'Update a promotional window (Admin only)' })
  @ApiParam({ name: 'promotionId', format: 'uuid', description: 'Promotion UUID' })
  @ApiOkResponse({ description: 'Promotion updated and audited.' })
  @ApiBadRequestResponse({ description: 'Invalid promotion dates or reason.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Promotion not found.' })
  @ApiConflictResponse({ description: 'Overlapping promotion window.' })
  updatePromotion(
    @Param('promotionId', ParseUUIDPipe) id: string,
    @Body({ schema: updatePromotionSchema }) dto: UpdatePromotionDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.fees.updatePromotion(id, dto, u);
  }
}