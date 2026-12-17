import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Controller, Get, HttpCode, HttpStatus, Param } from '@nestjs/common';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import { paymentReferenceParamSchema } from '../dto/payment-reference.dto.js';
import {
  SupportPaymentsService,
  type SupportPaymentLookupResponseDto,
} from '../services/support-payments.service.js';

@Controller('support/payments')
export class SupportPaymentsController {
  constructor(
    private readonly supportPaymentsService: SupportPaymentsService,
  ) {}

  @Get(':reference')
  @Authenticate()
  @Can(RolePolicy, 'support')
  @HttpCode(HttpStatus.OK)
  async lookupPaymentByReference(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('reference', { schema: paymentReferenceParamSchema })
    reference: string,
  ): Promise<SupportPaymentLookupResponseDto> {
    return this.supportPaymentsService.lookupByReference(actor, reference);
  }
}
