import { Public } from '@nestjs/authentication';
import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiSecurity,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { SWAGGER_TOPUPNET_HMAC_AUTH_NAME } from '../../../common/swagger/setup-swagger.js';
import {
  topUpNetCallbackDtoSchema,
  type TopUpNetCallbackDto,
} from '../dto/topupnet-callback.dto.js';
import {
  TopUpNetHmacGuard,
  type TopUpNetCallbackHttpRequest,
} from '../guards/topupnet-hmac.guard.js';
import {
  BillerCallbacksService,
  type TopUpNetCallbackAckDto,
} from '../services/biller-callbacks.service.js';

/**
 * Authenticated asynchronous biller webhook endpoints (FR-14).
 *
 * Decorated with `@Public()` to opt out of `@nestjs/authentication`'s global
 * Bearer JWT guard so `TopUpNetHmacGuard` exclusively authenticates the raw
 * HTTP body HMAC signature BEFORE `StandardSchemaValidationPipe` validates the
 * Zod schema, guaranteeing:
 * - Missing/invalid HMAC -> `401 Unauthorized` (+ security audit log)
 * - Malformed payload with valid HMAC -> `400 Bad Request`
 * - Unknown `paymentReference` -> `404 Not Found`
 * - Processed, `DuplicateIgnored`, or `ConflictingIgnored` -> `200 OK`
 */
@ApiTags('Biller Callbacks')
@Controller('callbacks')
export class BillerCallbacksController {
  constructor(
    private readonly billerCallbacksService: BillerCallbacksService,
  ) {}

  @Post('topupnet')
  @Public()
  @UseGuards(TopUpNetHmacGuard)
  @HttpCode(HttpStatus.OK)
  @ApiSecurity(SWAGGER_TOPUPNET_HMAC_AUTH_NAME)
  @ApiOperation({
    summary: 'Receive TopUpNet asynchronous HMAC-authenticated callback webhook',
  })
  @ApiHeader({
    name: 'X-PayLink-Signature',
    required: true,
    description: 'Hex HMAC-SHA256 signature computed over the exact raw request body.',
  })
  @ApiOkResponse({ description: 'Callback processed or idempotently ignored (`Processed`, `DuplicateIgnored`, or `ConflictingIgnored`).' })
  @ApiBadRequestResponse({ description: 'Malformed callback payload.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid HMAC signature.' })
  @ApiForbiddenResponse({ description: 'Payment belongs to another biller.' })
  @ApiNotFoundResponse({ description: 'Payment reference not found.' })
  async handleTopUpNetCallback(
    @Req() req: TopUpNetCallbackHttpRequest,
    @Body({ schema: topUpNetCallbackDtoSchema }) dto: TopUpNetCallbackDto,
  ): Promise<TopUpNetCallbackAckDto> {
    const rawBody =
      req.callbackRawBody ?? req.rawBody ?? JSON.stringify(dto);
    return this.billerCallbacksService.processTopUpNetCallback(dto, rawBody);
  }
}
