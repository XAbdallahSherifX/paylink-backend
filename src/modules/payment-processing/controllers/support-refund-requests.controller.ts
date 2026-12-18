import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import {
  reviewRefundRequestDtoSchema,
  uuidIdParamSchema,
  type ReviewRefundRequestDto,
} from '../dto/refund-request.dto.js';
import {
  RefundRequestsService,
  type RefundRequestResponseDto,
} from '../services/refund-requests.service.js';

@Controller('support/refund-requests')
export class SupportRefundRequestsController {
  constructor(private readonly refundRequestsService: RefundRequestsService) {}

  @Patch(':id')
  @Authenticate()
  @Can(RolePolicy, 'support')
  @HttpCode(HttpStatus.OK)
  async reviewRefundRequest(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', { schema: uuidIdParamSchema }) refundRequestId: string,
    @Body({ schema: reviewRefundRequestDtoSchema }) dto: ReviewRefundRequestDto,
  ): Promise<RefundRequestResponseDto> {
    return this.refundRequestsService.reviewRefundRequest(
      actor,
      refundRequestId,
      dto,
    );
  }
}
