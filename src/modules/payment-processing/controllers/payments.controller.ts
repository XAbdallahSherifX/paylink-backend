import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  InternalServerErrorException,
  Optional,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiGatewayTimeoutResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { SWAGGER_BEARER_AUTH_NAME } from '../../../common/swagger/setup-swagger.js';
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
  createRefundRequestDtoSchema,
  uuidIdParamSchema,
  type CreateRefundRequestDto,
} from '../dto/refund-request.dto.js';
import {
  PaymentsService,
  type BillInquiryPreviewDto,
  type PaymentSubmissionResponseDto,
} from '../services/payments.service.js';
import {
  RefundRequestsService,
  type RefundRequestResponseDto,
} from '../services/refund-requests.service.js';

@ApiTags('Payments')
@ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    @Optional()
    private readonly refundRequestsService?: RefundRequestsService,
  ) {}

  @Post()
  @Authenticate()
  @Can(RolePolicy, 'customerOrAgent')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Submit an idempotent bill payment (Customer or Agent)',
    description:
      'Enforces mandatory idempotencyKey uniqueness, fraud/velocity rules, atomic EGP wallet holds, and 10s per-biller timeout isolation.',
  })
  @ApiCreatedResponse({
    description:
      'Payment processed (`Completed`, `Unknown`, `SentToBiller`, `Rejected`, or idempotent duplicate replay).',
  })
  @ApiBadRequestResponse({ description: 'Invalid payload or biller/service disabled.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Customer or Agent role required.' })
  @ApiConflictResponse({ description: 'Idempotency key reused with conflicting payload details.' })
  @ApiServiceUnavailableResponse({ description: 'Biller adapter unavailable.' })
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
  @ApiOperation({
    summary: 'Live bill amount, service fee, and total preview without placing wallet holds',
  })
  @ApiOkResponse({
    description: 'Bill inquiry preview returned.',
    schema: {
      type: 'object',
      properties: {
        billAmount: { type: 'string', example: '350.00' },
        serviceFee: { type: 'string', example: '5.25' },
        totalAmount: { type: 'string', example: '355.25' },
      },
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid input or live inquiry unsupported by service.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Account blocked or role not allowed.' })
  @ApiNotFoundResponse({ description: 'Biller or service not found.' })
  @ApiUnprocessableEntityResponse({ description: 'Biller refused inquiry.' })
  @ApiBadGatewayResponse({ description: 'Biller returned technical error.' })
  @ApiGatewayTimeoutResponse({ description: 'Biller inquiry timed out (10s).' })
  async inquireBill(
    @CurrentUser() actor: AuthenticatedUser,
    @Body({ schema: billInquiryDtoSchema }) dto: BillInquiryDto,
  ): Promise<BillInquiryPreviewDto> {
    return this.paymentsService.inquire(dto, undefined, actor);
  }

  @Post(':id/refund-requests')
  @Authenticate()
  @Can(RolePolicy, 'customerOrAgent')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Submit a post-completion FR-27 refund request (owning Customer or Agent)',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Completed payment UUID' })
  @ApiCreatedResponse({ description: 'Refund request submitted for Support review.' })
  @ApiBadRequestResponse({ description: 'Invalid payment ID or reason.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Caller does not own the funding payment.' })
  @ApiNotFoundResponse({ description: 'Payment not found.' })
  @ApiConflictResponse({ description: 'Payment is not Completed or duplicate refund request exists.' })
  async requestRefund(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', { schema: uuidIdParamSchema }) paymentId: string,
    @Body({ schema: createRefundRequestDtoSchema }) dto: CreateRefundRequestDto,
  ): Promise<RefundRequestResponseDto> {
    if (!this.refundRequestsService) {
      throw new InternalServerErrorException(
        'Refund request workflow is not configured',
      );
    }
    return this.refundRequestsService.createRefundRequest(
      actor,
      paymentId,
      dto,
    );
  }
}
