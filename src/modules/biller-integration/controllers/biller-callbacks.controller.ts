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
@Controller('callbacks')
export class BillerCallbacksController {
  constructor(
    private readonly billerCallbacksService: BillerCallbacksService,
  ) {}

  @Post('topupnet')
  @Public()
  @UseGuards(TopUpNetHmacGuard)
  @HttpCode(HttpStatus.OK)
  async handleTopUpNetCallback(
    @Req() req: TopUpNetCallbackHttpRequest,
    @Body({ schema: topUpNetCallbackDtoSchema }) dto: TopUpNetCallbackDto,
  ): Promise<TopUpNetCallbackAckDto> {
    const rawBody =
      req.callbackRawBody ?? req.rawBody ?? JSON.stringify(dto);
    return this.billerCallbacksService.processTopUpNetCallback(dto, rawBody);
  }
}
