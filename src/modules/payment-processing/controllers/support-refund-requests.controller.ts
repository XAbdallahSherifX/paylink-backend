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
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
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
  reviewRefundRequestDtoSchema,
  uuidIdParamSchema,
  type ReviewRefundRequestDto,
} from '../dto/refund-request.dto.js';
import {
  RefundRequestsService,
  type RefundRequestResponseDto,
} from '../services/refund-requests.service.js';

@ApiTags('Support')
@ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
@Controller('support/refund-requests')
export class SupportRefundRequestsController {
  constructor(private readonly refundRequestsService: RefundRequestsService) {}

  @Patch(':id')
  @Authenticate()
  @Can(RolePolicy, 'support')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Approve or reject a pending FR-27 post-completion refund request (Support only)',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'RefundRequest UUID' })
  @ApiOkResponse({ description: 'Refund decision applied atomically and audited.' })
  @ApiBadRequestResponse({ description: 'Invalid refund request ID or decision payload.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Support role required or self-review forbidden.' })
  @ApiNotFoundResponse({ description: 'Refund request not found.' })
  @ApiConflictResponse({ description: 'Refund request already resolved or payment no longer Completed.' })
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
