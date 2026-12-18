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
import {
  BillerConfigurationError,
  BillerResponseParseError,
} from '../../errors/biller-integration.errors.js';
import type { BillerHttpClient } from '../../http/biller-http.client.js';
import { BaseLiveBillerAdapter } from '../base-live-biller.adapter.js';
import {
  DEFAULT_ELECTROCO_V2_CONFIG,
  createElectroCoHmacSigner,
  egpToPiasters,
  piastersToEgp,
  type ElectroCoConfig,
  type ElectroCoRequestSigner,
} from './electroco.config.js';
import { ELECTROCO_ERROR_MAPPER } from './electroco.error-mapper.js';

export interface ElectroCoAdapterParams {
  readonly billerId: string;
  readonly httpClient: BillerHttpClient;
  readonly config?: ElectroCoConfig;
  readonly signer?: ElectroCoRequestSigner;
}

const CONFIRMED_STATUSES = new Set(['CONFIRMED', 'PAID', 'SUCCESS', 'COMPLETED']);
const ACCEPTED_STATUSES = new Set(['ACCEPTED', 'PENDING', 'PROCESSING']);
const REFUSED_STATUSES = new Set(['REFUSED', 'FAILED', 'DECLINED', 'REJECTED', 'ERROR']);

/**
 * ElectroCo fast synchronous REST/JSON biller adapter.
 *
 * All wire field names, EGP <-> piaster currency conversion, endpoint templates,
 * and request signing hooks are strictly encapsulated here and driven by
 * `ElectroCoConfig`, isolating Phase 2 API v2 changes to this module alone
 * (Hard Case 8, QA4).
 */
export class ElectroCoAdapter extends BaseLiveBillerAdapter {
  private readonly config: ElectroCoConfig;
  private readonly signRequest: ElectroCoRequestSigner;

  constructor(params: ElectroCoAdapterParams) {
    super({
      billerId: params.billerId,
      adapterType: 'REST_JSON',
      httpClient: params.httpClient,
      errorMapper: ELECTROCO_ERROR_MAPPER,
    });

    this.config = params.config ?? DEFAULT_ELECTROCO_V2_CONFIG;
    if (
      this.config.apiVersion === 'v2' &&
      !this.config.signing.enabled &&
      !params.signer
    ) {
      throw new BillerConfigurationError(
        'ElectroCo API v2 requires outbound request signing to be enabled',
      );
    }
    this.signRequest =
      params.signer ?? createElectroCoHmacSigner(this.config.signing);
  }

  protected async performInquiry(
    input: BillerInquiryInput,
  ): Promise<BillerInquiryResult> {
    const reqFields = this.config.fieldNames.request;
    const resFields = this.config.fieldNames.response;
    const path = this.config.endpoints.inquire;
    const body = JSON.stringify({
      [reqFields.meterNumber]: input.customerIdentifier,
    });

    const response = await this.httpClient.post(path, {
      headers: this.buildHeaders('POST', path, body),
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
    const rawErrorCode = this.readOptionalString(payload, resFields.errorCode);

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

    const wireStatus = this.readNormalizedStatus(payload, resFields.status);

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
        'ElectroCo inquiry returned an empty response body',
        'ELECTROCO_INVALID_JSON',
      );
    }

    const rawDueAmount = payload[resFields.dueAmount];
    if (rawDueAmount === undefined || rawDueAmount === null) {
      throw new BillerResponseParseError(
        `ElectroCo inquiry response missing required field "${resFields.dueAmount}"`,
        'ELECTROCO_MISSING_DUE_AMOUNT',
      );
    }

    const dueAmount = this.decodeWireAmount(rawDueAmount);
    const minimumAmount = this.decodeOptionalWireAmount(
      payload[resFields.minimumAmount],
    );
    const maximumAmount = this.decodeOptionalWireAmount(
      payload[resFields.maximumAmount],
    );

    const customerIdentifier =
      this.readOptionalString(payload, resFields.meterNumber) ??
      input.customerIdentifier;
    const customerName = this.readOptionalString(
      payload,
      resFields.customerName,
    );
    const allowsPartialPayment = this.readOptionalBoolean(
      payload,
      resFields.allowsPartialPayment,
    );
    const allowsOverpayment = this.readOptionalBoolean(
      payload,
      resFields.allowsOverpayment,
    );
    const dueDate = this.readOptionalString(payload, resFields.dueDate);
    const billerInquiryReference = this.readOptionalString(
      payload,
      resFields.inquiryReference,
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
    const reqFields = this.config.fieldNames.request;
    const resFields = this.config.fieldNames.response;
    const path = this.config.endpoints.pay;
    const body = JSON.stringify({
      [reqFields.meterNumber]: input.customerIdentifier,
      [reqFields.paymentReference]: input.paymentReference,
      [reqFields.idempotencyKey]: input.idempotencyKey,
      [reqFields.amount]: this.encodeWireAmount(input.amount),
      [reqFields.currency]: input.currency,
    });

    const response = await this.httpClient.post(path, {
      headers: this.buildHeaders('POST', path, body, {
        'idempotency-key': input.idempotencyKey,
      }),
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
    const rawErrorCode = this.readOptionalString(payload, resFields.errorCode);
    const billerTransactionId = this.readOptionalString(
      payload,
      resFields.transactionId,
    );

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

    const wireStatus = this.readNormalizedStatus(payload, resFields.status);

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
        'ElectroCo payment returned an empty response body',
        'ELECTROCO_INVALID_JSON',
      );
    }

    const decodedAmount =
      payload[resFields.amount] !== undefined &&
      payload[resFields.amount] !== null
        ? this.decodeWireAmount(payload[resFields.amount])
        : input.amount;

    if (wireStatus !== null && ACCEPTED_STATUSES.has(wireStatus)) {
      return {
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: input.paymentReference,
        billerTransactionId,
        amount: decodedAmount,
        currency: CURRENCY_EGP,
        acceptedAt: this.parseOptionalTimestamp(payload[resFields.paidAt]),
      };
    }

    if (wireStatus !== null && !CONFIRMED_STATUSES.has(wireStatus)) {
      throw new BillerResponseParseError(
        `Unexpected ElectroCo payment status "${wireStatus}"`,
        'ELECTROCO_UNEXPECTED_STATUS',
      );
    }

    if (!billerTransactionId) {
      throw new BillerResponseParseError(
        `ElectroCo confirmed payment missing required field "${resFields.transactionId}"`,
        'ELECTROCO_MISSING_TXN_ID',
      );
    }

    return {
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: input.paymentReference,
      billerTransactionId,
      amount: decodedAmount,
      currency: CURRENCY_EGP,
      confirmedAt: this.parseOptionalTimestamp(payload[resFields.paidAt]),
      receiptNumber: this.readOptionalString(payload, resFields.receiptNumber),
    };
  }

  protected async performRequery(
    paymentReference: string,
  ): Promise<BillerRequeryResult> {
    const resFields = this.config.fieldNames.response;
    const path = this.config.endpoints.requery.replace(
      '{paymentReference}',
      encodeURIComponent(paymentReference),
    );

    const response = await this.httpClient.get(path, {
      headers: this.buildHeaders('GET', path, ''),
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
    const rawErrorCode = this.readOptionalString(payload, resFields.errorCode);
    const billerTransactionId = this.readOptionalString(
      payload,
      resFields.transactionId,
    );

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

    const wireStatus = this.readNormalizedStatus(payload, resFields.status);

    if (response.statusCode === 404) {
      const mapped = this.errorMapper.map(
        rawErrorCode ?? 'ELC_PAYMENT_NOT_FOUND',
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
          CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND ||
        wireStatus === 'NOT_FOUND'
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
        `ElectroCo requery response missing required status field "${resFields.status}"`,
        'ELECTROCO_MISSING_STATUS',
      );
    }

    const decodedAmount =
      payload[resFields.amount] !== undefined &&
      payload[resFields.amount] !== null
        ? this.decodeWireAmount(payload[resFields.amount])
        : null;

    if (ACCEPTED_STATUSES.has(wireStatus)) {
      return {
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference,
        billerTransactionId,
        amount: decodedAmount,
        currency: CURRENCY_EGP,
        acceptedAt: this.parseOptionalTimestamp(payload[resFields.paidAt]),
      };
    }

    if (CONFIRMED_STATUSES.has(wireStatus)) {
      if (!billerTransactionId) {
        throw new BillerResponseParseError(
          `ElectroCo confirmed requery missing required field "${resFields.transactionId}"`,
          'ELECTROCO_MISSING_TXN_ID',
        );
      }

      return {
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference,
        billerTransactionId,
        amount: decodedAmount,
        currency: CURRENCY_EGP,
        confirmedAt: this.parseOptionalTimestamp(payload[resFields.paidAt]),
        receiptNumber: this.readOptionalString(
          payload,
          resFields.receiptNumber,
        ),
      };
    }

    throw new BillerResponseParseError(
      `Unexpected ElectroCo requery status "${wireStatus}"`,
      'ELECTROCO_UNEXPECTED_STATUS',
    );
  }

  private buildHeaders(
    method: string,
    path: string,
    body: string,
    extraHeaders?: Record<string, string>,
  ): Record<string, string> {
    const timestamp = new Date().toISOString();
    const signingPath = this.resolveSigningPath(path);
    const signingHeaders = this.signRequest({
      method,
      path: signingPath,
      body,
      timestamp,
    });

    return {
      accept: 'application/json',
      'x-electroco-api-version': this.config.apiVersion,
      ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
      ...signingHeaders,
    };
  }

  private resolveSigningPath(path: string): string {
    const trimmed = path.trim();
    const queryIndex = trimmed.indexOf('?');
    const rawPathPart =
      queryIndex === -1 ? trimmed : trimmed.slice(0, queryIndex);
    const basePathname = new URL(this.httpClient.baseUrl).pathname.replace(
      /\/+$/,
      '',
    );
    const relPathname = rawPathPart.replace(/^\/+/, '');
    return relPathname.length > 0
      ? `${basePathname}/${relPathname}`
      : basePathname || '/';
  }

  private encodeWireAmount(egpAmount: string): string | number {
    if (this.config.currencyUnit === 'PIASTERS_INTEGER') {
      return egpToPiasters(egpAmount);
    }
    return egpAmount;
  }

  private decodeWireAmount(raw: unknown): string {
    try {
      if (this.config.currencyUnit === 'PIASTERS_INTEGER') {
        if (typeof raw !== 'number' && typeof raw !== 'string') {
          throw new RangeError('Expected integer piaster value');
        }
        return piastersToEgp(raw);
      }

      if (typeof raw !== 'string' && typeof raw !== 'number') {
        throw new RangeError('Expected EGP decimal value');
      }
      return toCanonicalEgpAmount(raw);
    } catch (error) {
      throw new BillerResponseParseError(
        'Invalid monetary amount returned by ElectroCo',
        'ELECTROCO_INVALID_AMOUNT',
        { cause: error },
      );
    }
  }

  private decodeOptionalWireAmount(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) {
      return undefined;
    }
    return this.decodeWireAmount(raw);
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
            'ElectroCo response JSON must be an object',
            'ELECTROCO_INVALID_JSON',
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
          'Malformed JSON response from ElectroCo',
          'ELECTROCO_INVALID_JSON',
          { cause: error },
        );
      }
      return null;
    }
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

  private parseOptionalTimestamp(raw: unknown): Date {
    if (raw === undefined || raw === null || raw === '') {
      return new Date();
    }
    if (typeof raw !== 'string') {
      throw new BillerResponseParseError(
        'Invalid timestamp format returned by ElectroCo',
        'ELECTROCO_INVALID_TIMESTAMP',
      );
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BillerResponseParseError(
        'Unparseable timestamp returned by ElectroCo',
        'ELECTROCO_INVALID_TIMESTAMP',
      );
    }
    return parsed;
  }
}
