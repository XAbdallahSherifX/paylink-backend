import { Authenticate } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import {
  billInquiryDtoSchema,
  type BillInquiryDto,
} from '../dto/bill-inquiry.dto.js';
import {
  PaymentsService,
  type BillInquiryPreviewDto,
} from '../services/payments.service.js';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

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
