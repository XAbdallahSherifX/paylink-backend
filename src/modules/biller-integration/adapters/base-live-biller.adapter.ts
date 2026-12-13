import type { BillerAdapterType } from '../../../database/schema/index.js';
import {
  BILLER_RESULT_STATUS,
  billerInquiryInputSchema,
  billerInquiryResultSchema,
  billerPaymentInputSchema,
  billerPaymentResultSchema,
  billerRequeryResultSchema,
  type BillerInquiryInput,
  type BillerInquiryResult,
  type BillerPaymentInput,
  type BillerPaymentResult,
  type BillerRequeryResult,
} from '../dto/biller-result.dto.js';
import type { BillerErrorMapper } from '../errors/biller-error-mapper.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  CANONICAL_ERROR_MESSAGES,
} from '../errors/biller-error.types.js';
import {
  BillerConfigurationError,
  BillerHttpNetworkError,
  BillerHttpTimeoutError,
  BillerResponseParseError,
} from '../errors/biller-integration.errors.js';
import type { BillerHttpClient } from '../http/biller-http.client.js';
import type { IBillerAdapter } from '../interfaces/biller-adapter.interface.js';

export interface BaseLiveBillerAdapterParams {
  readonly billerId: string;
  readonly adapterType: BillerAdapterType;
  readonly httpClient: BillerHttpClient;
  readonly errorMapper: BillerErrorMapper;
}

/**
 * Shared foundation for live HTTP biller adapters (ElectroCo, AquaCo, TopUpNet).
 * Enforces input validation before any outbound call, translates timeout,
 * network, parse, and unexpected exceptions into canonical customer-safe DTOs
 * (preserving `rawBillerErrorCode` for internal `PaymentAttempt` logging), and
 * validates outgoing canonical DTOs (including exact DECIMAL(19, 2) amounts).
 */
export abstract class BaseLiveBillerAdapter implements IBillerAdapter {
  readonly billerId: string;
  readonly adapterType: BillerAdapterType;

  protected readonly httpClient: BillerHttpClient;
  protected readonly errorMapper: BillerErrorMapper;

  protected constructor(params: BaseLiveBillerAdapterParams) {
    this.billerId = params.billerId;
    this.adapterType = params.adapterType;
    this.httpClient = params.httpClient;
    this.errorMapper = params.errorMapper;
  }

  async inquire(input: BillerInquiryInput): Promise<BillerInquiryResult> {
    const validatedInput = billerInquiryInputSchema.parse(input);
    try {
      const result = await this.performInquiry(validatedInput);
      return billerInquiryResultSchema.parse(result);
    } catch (error) {
      return this.translateInquiryError(error);
    }
  }

  async pay(input: BillerPaymentInput): Promise<BillerPaymentResult> {
    const validatedInput = billerPaymentInputSchema.parse(input);
    try {
      const result = await this.performPayment(validatedInput);
      return billerPaymentResultSchema.parse(result);
    } catch (error) {
      return this.translateTransactionError(
        validatedInput.paymentReference,
        error,
      );
    }
  }

  async requery(paymentReference: string): Promise<BillerRequeryResult> {
    const trimmedReference = paymentReference.trim();
    if (trimmedReference.length === 0 || trimmedReference.length > 64) {
      throw new BillerConfigurationError(
        'paymentReference must be a non-empty string of at most 64 characters',
      );
    }

    try {
      const result = await this.performRequery(trimmedReference);
      return billerRequeryResultSchema.parse(result);
    } catch (error) {
      return this.translateTransactionError(trimmedReference, error);
    }
  }

  protected abstract performInquiry(
    input: BillerInquiryInput,
  ): Promise<BillerInquiryResult>;

  protected abstract performPayment(
    input: BillerPaymentInput,
  ): Promise<BillerPaymentResult>;

  protected abstract performRequery(
    paymentReference: string,
  ): Promise<BillerRequeryResult>;

  private translateInquiryError(error: unknown): BillerInquiryResult {
    if (error instanceof BillerHttpTimeoutError) {
      return {
        status: BILLER_RESULT_STATUS.Timeout,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT],
        rawBillerErrorCode: 'ETIMEDOUT',
        elapsedMs: error.elapsedMs,
      };
    }

    if (error instanceof BillerHttpNetworkError) {
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE
          ],
        rawBillerErrorCode: error.code ?? 'NETWORK_ERROR',
        httpStatus: null,
      };
    }

    if (error instanceof BillerResponseParseError) {
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE
          ],
        rawBillerErrorCode: error.rawBillerErrorCode ?? 'INVALID_RESPONSE',
        httpStatus: null,
      };
    }

    return {
      status: BILLER_RESULT_STATUS.TechnicalError,
      canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
      customerSafeReason:
        CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR],
      rawBillerErrorCode: 'UNEXPECTED_ADAPTER_ERROR',
      httpStatus: null,
    };
  }

  private translateTransactionError(
    paymentReference: string,
    error: unknown,
  ): BillerPaymentResult & BillerRequeryResult {
    if (error instanceof BillerHttpTimeoutError) {
      return {
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT],
        rawBillerErrorCode: 'ETIMEDOUT',
        elapsedMs: error.elapsedMs,
      };
    }

    if (error instanceof BillerHttpNetworkError) {
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE
          ],
        rawBillerErrorCode: error.code ?? 'NETWORK_ERROR',
        httpStatus: null,
      };
    }

    if (error instanceof BillerResponseParseError) {
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE
          ],
        rawBillerErrorCode: error.rawBillerErrorCode ?? 'INVALID_RESPONSE',
        httpStatus: null,
      };
    }

    return {
      status: BILLER_RESULT_STATUS.TechnicalError,
      paymentReference,
      canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
      customerSafeReason:
        CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR],
      rawBillerErrorCode: 'UNEXPECTED_ADAPTER_ERROR',
      httpStatus: null,
    };
  }
}
