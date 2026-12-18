import { CURRENCY_EGP } from '../../constants/biller-integration.constants.js';
import {
  BILLER_RESULT_STATUS,
  type BillerInquiryInput,
  type BillerInquiryResult,
  type BillerPaymentInput,
  type BillerPaymentResult,
  type BillerRequeryResult,
} from '../../dto/biller-result.dto.js';
import { toCanonicalEgpAmount } from '../../dto/egp-money.schema.js';
import {
  mapHttpStatusToCanonicalError,
  sanitizeRawBillerErrorCode,
} from '../../errors/biller-error-mapper.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  CANONICAL_ERROR_MESSAGES,
} from '../../errors/biller-error.types.js';
import { BillerResponseParseError } from '../../errors/biller-integration.errors.js';
import type { BillerHttpClient } from '../../http/biller-http.client.js';
import { BaseLiveBillerAdapter } from '../base-live-biller.adapter.js';
import {
  DEFAULT_TOPUPNET_CONFIG,
  type TopUpNetConfig,
} from './topupnet.config.js';
import { TOPUPNET_ERROR_MAPPER } from './topupnet.error-mapper.js';
import { verifyTopUpNetCallbackSignature } from './topupnet.hmac.js';

export interface TopUpNetAdapterParams {
  readonly billerId: string;
  readonly httpClient: BillerHttpClient;
  readonly config?: TopUpNetConfig;
}

const ACCEPTED_STATUSES = new Set([
  'ACCEPTED',
  'PENDING',
  'QUEUED',
  'PROCESSING',
]);
const CONFIRMED_STATUSES = new Set([
  'CONFIRMED',
  'COMPLETED',
  'SUCCESS',
  'DELIVERED',
]);
const REFUSED_STATUSES = new Set([
  'REFUSED',
  'REJECTED',
  'FAILED',
  'DECLINED',
  'ERROR',
]);

/**
 * TopUpNet asynchronous REST/JSON biller adapter.
 *
 * - `pay(input)` submits the mobile top-up asynchronously and returns canonical
 *   `Accepted` on initial acknowledgment (within the strict 10-second timeout).
 * - `requery(paymentReference)` queries TopUpNet status to resolve `Unknown`
 *   or delayed transactions.
 * - `verifyCallbackSignature(headers, rawBody)` authenticates incoming TopUpNet
 *   HMAC-SHA256 webhook callbacks via timing-safe comparison.
 */
export class TopUpNetAdapter extends BaseLiveBillerAdapter {
  private readonly config: TopUpNetConfig;

  constructor(params: TopUpNetAdapterParams) {
    super({
      billerId: params.billerId,
      adapterType: 'ASYNC_REST',
      httpClient: params.httpClient,
      errorMapper: TOPUPNET_ERROR_MAPPER,
    });
    this.config = params.config ?? DEFAULT_TOPUPNET_CONFIG;
  }

  /**
   * Authenticates an incoming TopUpNet webhook callback by verifying its
   * HMAC-SHA256 signature against the exact raw request body.
   * Always fails closed (`false`) on missing/invalid signatures or unconfigured secret.
   */
  verifyCallbackSignature(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string | Buffer,
  ): boolean {
    return verifyTopUpNetCallbackSignature(headers, rawBody, {
      secret: this.config.callbackWebhookSecret,
      signatureHeaderName: this.config.signatureHeaderName,
    });
  }

  protected async performInquiry(
    input: BillerInquiryInput,
  ): Promise<BillerInquiryResult> {
    const body = JSON.stringify({
      msisdn: input.customerIdentifier,
    });

    const response = await this.httpClient.post(this.config.endpoints.inquire, {
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body,
    });

    if (response.statusCode === 408) {
      return {
        status: BILLER_RESULT_STATUS.Timeout,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT],
        rawBillerErrorCode: 'HTTP_408',
        elapsedMs: response.elapsedMs,
      };
    }

    const payload = this.parseJsonObject(
      response.body,
      response.statusCode >= 200 && response.statusCode < 300,
    );
    const rawErrorCode = this.readOptionalString(payload, 'errorCode');

    if (response.statusCode === 401 || response.statusCode === 403) {
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR
          ],
        rawBillerErrorCode:
          sanitizeRawBillerErrorCode(rawErrorCode) ??
          `HTTP_${response.statusCode}`,
        httpStatus: response.statusCode,
      };
    }

    if (response.statusCode >= 500 || response.statusCode === 429) {
      const mapped = mapHttpStatusToCanonicalError(
        response.statusCode,
        rawErrorCode,
      );
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
        httpStatus: response.statusCode,
      };
    }

    const wireStatus = this.readNormalizedStatus(payload, 'status');
    if (
      response.statusCode >= 400 ||
      (wireStatus !== null && REFUSED_STATUSES.has(wireStatus)) ||
      (wireStatus === null && rawErrorCode !== null)
    ) {
      const mapped = this.errorMapper.map(
        rawErrorCode ?? `HTTP_${response.statusCode}`,
      );
      return {
        status: BILLER_RESULT_STATUS.Refused,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
      };
    }

    if (!payload) {
      throw new BillerResponseParseError(
        'TopUpNet inquiry returned an empty response body',
        'TOPUPNET_INVALID_JSON',
      );
    }

    const dueAmount = this.parseAmount(payload.dueAmount ?? '0.00');
    const minimumAmount = this.parseOptionalAmount(payload.minimumAmount);
    const maximumAmount = this.parseOptionalAmount(payload.maximumAmount);
    const customerIdentifier =
      this.readOptionalString(payload, 'msisdn') ?? input.customerIdentifier;
    const customerName =
      this.readOptionalString(payload, 'subscriberName') ??
      this.readOptionalString(payload, 'customerName');
    const allowsPartialPayment = this.readOptionalBoolean(
      payload,
      'allowsPartialPayment',
    );
    const allowsOverpayment = this.readOptionalBoolean(
      payload,
      'allowsOverpayment',
    );
    const dueDate = this.readOptionalString(payload, 'dueDate');
    const billerInquiryReference = this.readOptionalString(
      payload,
      'inquiryReference',
    );

    return {
      status: BILLER_RESULT_STATUS.Confirmed,
      customerIdentifier,
      ...(customerName !== null ? { customerName } : {}),
      dueAmount,
      currency: CURRENCY_EGP,
      ...(minimumAmount !== undefined ? { minimumAmount } : {}),
      ...(maximumAmount !== undefined ? { maximumAmount } : {}),
      ...(allowsPartialPayment !== undefined ? { allowsPartialPayment } : {}),
      ...(allowsOverpayment !== undefined ? { allowsOverpayment } : {}),
      ...(dueDate !== null ? { dueDate } : {}),
      ...(billerInquiryReference !== null ? { billerInquiryReference } : {}),
    };
  }

  protected async performPayment(
    input: BillerPaymentInput,
  ): Promise<BillerPaymentResult> {
    const body = JSON.stringify({
      paymentReference: input.paymentReference,
      idempotencyKey: input.idempotencyKey,
      msisdn: input.customerIdentifier,
      amount: input.amount,
      currency: input.currency,
    });

    const response = await this.httpClient.post(this.config.endpoints.pay, {
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'idempotency-key': input.idempotencyKey,
      },
      body,
    });

    if (response.statusCode === 408) {
      return {
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference: input.paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT],
        rawBillerErrorCode: 'HTTP_408',
        elapsedMs: response.elapsedMs,
      };
    }

    const payload = this.parseJsonObject(
      response.body,
      response.statusCode >= 200 && response.statusCode < 300,
    );
    const rawErrorCode = this.readOptionalString(payload, 'errorCode');
    const billerTransactionId = this.readTransactionId(payload);

    if (response.statusCode === 401 || response.statusCode === 403) {
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: input.paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR
          ],
        rawBillerErrorCode:
          sanitizeRawBillerErrorCode(rawErrorCode) ??
          `HTTP_${response.statusCode}`,
        httpStatus: response.statusCode,
      };
    }

    if (response.statusCode >= 500 || response.statusCode === 429) {
      const mapped = mapHttpStatusToCanonicalError(
        response.statusCode,
        rawErrorCode,
      );
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: input.paymentReference,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
        httpStatus: response.statusCode,
      };
    }

    const wireStatus = this.readNormalizedStatus(payload, 'status');

    if (
      response.statusCode >= 400 ||
      (wireStatus !== null && REFUSED_STATUSES.has(wireStatus)) ||
      (wireStatus === null && rawErrorCode !== null)
    ) {
      const mapped = this.errorMapper.map(
        rawErrorCode ?? `HTTP_${response.statusCode}`,
      );
      return {
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: input.paymentReference,
        billerTransactionId,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
      };
    }

    if (!payload) {
      throw new BillerResponseParseError(
        'TopUpNet payment returned an empty response body',
        'TOPUPNET_INVALID_JSON',
      );
    }

    const amount =
      payload.amount !== undefined && payload.amount !== null
        ? this.parseAmount(payload.amount)
        : input.amount;

    // Async acknowledgment (HTTP 202 or ACCEPTED/PENDING/QUEUED/PROCESSING)
    if (
      wireStatus === null
        ? response.statusCode === 202
        : ACCEPTED_STATUSES.has(wireStatus)
    ) {
      return {
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: input.paymentReference,
        billerTransactionId,
        amount,
        currency: CURRENCY_EGP,
        acceptedAt: this.parseOptionalTimestamp(
          payload.acceptedAt ?? payload.receivedAt,
        ),
      };
    }

    if (wireStatus !== null && CONFIRMED_STATUSES.has(wireStatus)) {
      if (!billerTransactionId) {
        throw new BillerResponseParseError(
          'TopUpNet confirmed payment missing topupId/transactionId',
          'TOPUPNET_MISSING_TXN_ID',
        );
      }

      return {
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: input.paymentReference,
        billerTransactionId,
        amount,
        currency: CURRENCY_EGP,
        confirmedAt: this.parseOptionalTimestamp(
          payload.completedAt ?? payload.confirmedAt,
        ),
        receiptNumber: this.readOptionalString(payload, 'receiptNumber'),
      };
    }

    throw new BillerResponseParseError(
      `Unexpected TopUpNet payment status "${wireStatus ?? 'NONE'}"`,
      'TOPUPNET_UNEXPECTED_STATUS',
    );
  }

  protected async performRequery(
    paymentReference: string,
  ): Promise<BillerRequeryResult> {
    const path = this.config.endpoints.requery.replace(
      '{paymentReference}',
      encodeURIComponent(paymentReference),
    );

    const response = await this.httpClient.get(path, {
      headers: {
        accept: 'application/json',
      },
    });

    if (response.statusCode === 408) {
      return {
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT],
        rawBillerErrorCode: 'HTTP_408',
        elapsedMs: response.elapsedMs,
      };
    }

    const payload = this.parseJsonObject(
      response.body,
      response.statusCode >= 200 && response.statusCode < 300,
    );
    const rawErrorCode = this.readOptionalString(payload, 'errorCode');
    const billerTransactionId = this.readTransactionId(payload);

    if (response.statusCode === 401 || response.statusCode === 403) {
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR
          ],
        rawBillerErrorCode:
          sanitizeRawBillerErrorCode(rawErrorCode) ??
          `HTTP_${response.statusCode}`,
        httpStatus: response.statusCode,
      };
    }

    if (response.statusCode >= 500 || response.statusCode === 429) {
      const mapped = mapHttpStatusToCanonicalError(
        response.statusCode,
        rawErrorCode,
      );
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
        httpStatus: response.statusCode,
      };
    }

    const wireStatus = this.readNormalizedStatus(payload, 'status');

    if (response.statusCode === 404 || wireStatus === 'NOT_FOUND') {
      const mapped = this.errorMapper.map(
        rawErrorCode ?? 'TUN_TOPUP_NOT_FOUND',
      );
      return {
        status: BILLER_RESULT_STATUS.NotFound,
        paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND
          ],
        rawBillerErrorCode: mapped.rawBillerErrorCode,
      };
    }

    if (
      response.statusCode >= 400 ||
      (wireStatus !== null && REFUSED_STATUSES.has(wireStatus))
    ) {
      const mapped = this.errorMapper.map(
        rawErrorCode ?? `HTTP_${response.statusCode}`,
      );
      if (
        mapped.canonicalCode ===
        CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND
      ) {
        return {
          status: BILLER_RESULT_STATUS.NotFound,
          paymentReference,
          canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND,
          customerSafeReason:
            CANONICAL_ERROR_MESSAGES[
              CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND
            ],
          rawBillerErrorCode: mapped.rawBillerErrorCode,
        };
      }
      return {
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference,
        billerTransactionId,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
      };
    }

    if (!payload || wireStatus === null) {
      throw new BillerResponseParseError(
        'TopUpNet requery response missing required status field',
        'TOPUPNET_MISSING_STATUS',
      );
    }

    const amount =
      payload.amount !== undefined && payload.amount !== null
        ? this.parseAmount(payload.amount)
        : null;

    if (ACCEPTED_STATUSES.has(wireStatus)) {
      return {
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference,
        billerTransactionId,
        amount,
        currency: CURRENCY_EGP,
        acceptedAt: this.parseOptionalTimestamp(
          payload.acceptedAt ?? payload.receivedAt,
        ),
      };
    }

    if (CONFIRMED_STATUSES.has(wireStatus)) {
      if (!billerTransactionId) {
        throw new BillerResponseParseError(
          'TopUpNet confirmed requery missing topupId/transactionId',
          'TOPUPNET_MISSING_TXN_ID',
        );
      }

      return {
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference,
        billerTransactionId,
        amount,
        currency: CURRENCY_EGP,
        confirmedAt: this.parseOptionalTimestamp(
          payload.completedAt ?? payload.confirmedAt,
        ),
        receiptNumber: this.readOptionalString(payload, 'receiptNumber'),
      };
    }

    throw new BillerResponseParseError(
      `Unexpected TopUpNet requery status "${wireStatus}"`,
      'TOPUPNET_UNEXPECTED_STATUS',
    );
  }

  private parseJsonObject(
    body: string,
    strictOnFailure: boolean,
  ): Record<string, unknown> | null {
    const trimmed = body.trim();
    if (trimmed.length === 0) {
      return null;
    }

    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        if (strictOnFailure) {
          throw new BillerResponseParseError(
            'TopUpNet JSON response must be an object',
            'TOPUPNET_INVALID_JSON',
          );
        }
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof BillerResponseParseError) {
        throw error;
      }
      if (strictOnFailure) {
        throw new BillerResponseParseError(
          'Malformed JSON response from TopUpNet',
          'TOPUPNET_INVALID_JSON',
          { cause: error },
        );
      }
      return null;
    }
  }

  private readTransactionId(
    payload: Record<string, unknown> | null,
  ): string | null {
    return (
      this.readOptionalString(payload, 'topupId') ??
      this.readOptionalString(payload, 'transactionId') ??
      this.readOptionalString(payload, 'billerTransactionId')
    );
  }

  private readOptionalString(
    payload: Record<string, unknown> | null,
    key: string,
  ): string | null {
    if (!payload) {
      return null;
    }
    const value = payload[key];
    if (typeof value !== 'string') {
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private readNormalizedStatus(
    payload: Record<string, unknown> | null,
    key: string,
  ): string | null {
    const raw = this.readOptionalString(payload, key);
    return raw ? raw.toUpperCase() : null;
  }

  private readOptionalBoolean(
    payload: Record<string, unknown> | null,
    key: string,
  ): boolean | undefined {
    if (!payload) {
      return undefined;
    }
    const value = payload[key];
    return typeof value === 'boolean' ? value : undefined;
  }

  private parseAmount(raw: unknown): string {
    try {
      if (typeof raw !== 'string' && typeof raw !== 'number') {
        throw new RangeError('Expected monetary value');
      }
      return toCanonicalEgpAmount(raw);
    } catch (error) {
      throw new BillerResponseParseError(
        'Invalid monetary amount returned by TopUpNet',
        'TOPUPNET_INVALID_AMOUNT',
        { cause: error },
      );
    }
  }

  private parseOptionalAmount(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) {
      return undefined;
    }
    return this.parseAmount(raw);
  }

  private parseOptionalTimestamp(raw: unknown): Date {
    if (raw === undefined || raw === null || raw === '') {
      return new Date();
    }
    if (typeof raw !== 'string') {
      throw new BillerResponseParseError(
        'Invalid timestamp returned by TopUpNet',
        'TOPUPNET_INVALID_TIMESTAMP',
      );
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BillerResponseParseError(
        'Unparseable timestamp returned by TopUpNet',
        'TOPUPNET_INVALID_TIMESTAMP',
      );
    }
    return parsed;
  }
}
