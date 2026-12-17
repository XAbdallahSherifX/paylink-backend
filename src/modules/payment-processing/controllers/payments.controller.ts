import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import {
  billInquiryDtoSchema,
  type BillInquiryDto,
} from '../dto/bill-inquiry.dto.js';
import {
  createPaymentDtoSchema,
  type CreatePaymentDto,
} from '../dto/create-payment.dto.js';
import {
  PaymentsService,
  type BillInquiryPreviewDto,
  type PaymentSubmissionResponseDto,
} from '../services/payments.service.js';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post()
  @Authenticate()
  @Can(RolePolicy, 'customerOrAgent')
  @HttpCode(HttpStatus.CREATED)
  async submitPayment(
    @CurrentUser() actor: AuthenticatedUser,
    @Body({ schema: createPaymentDtoSchema }) dto: CreatePaymentDto,
  ): Promise<PaymentSubmissionResponseDto> {
    return this.paymentsService.pay(actor, dto);
  }

  @Post('inquire')
  @Authenticate()
  @Can(RolePolicy, 'customerOrAgent')
  @HttpCode(HttpStatus.OK)
  async inquireBill(
    @Body({ schema: billInquiryDtoSchema }) dto: BillInquiryDto,
  ): Promise<BillInquiryPreviewDto> {
    return this.paymentsService.inquire(dto);
  }
}
