import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Controller, Get, HttpCode, HttpStatus, Param } from '@nestjs/common';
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
import { paymentReferenceParamSchema } from '../dto/payment-reference.dto.js';
import {
  SupportPaymentsService,
  type SupportPaymentLookupResponseDto,
} from '../services/support-payments.service.js';

@ApiTags('Support')
@ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
@Controller('support/payments')
export class SupportPaymentsController {
  constructor(
    private readonly supportPaymentsService: SupportPaymentsService,
  ) {}

  @Get(':reference')
  @Authenticate()
  @Can(RolePolicy, 'support')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Investigate payment lifecycle and biller exchange attempts by reference (Support only)',
  })
  @ApiParam({ name: 'reference', example: 'PAY-20261218-0001', description: 'PayLink payment reference' })
  @ApiOkResponse({ description: 'Payment investigation details and attempt log returned.' })
  @ApiBadRequestResponse({ description: 'Invalid payment reference format.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Support role required.' })
  @ApiNotFoundResponse({ description: 'Payment reference not found.' })
  async lookupPaymentByReference(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('reference', { schema: paymentReferenceParamSchema })
    reference: string,
  ): Promise<SupportPaymentLookupResponseDto> {
    return this.supportPaymentsService.lookupByReference(actor, reference);
  }
}
