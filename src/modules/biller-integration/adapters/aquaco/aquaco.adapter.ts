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
  AQUACO_ERROR_MAPPER,
  isKnownAquaCoBusinessError,
} from './aquaco.error-mapper.js';
import {
  AQUACO_SOAP_ACTIONS,
  buildAquaCoInquirySoapRequest,
  buildAquaCoPaymentSoapRequest,
  buildAquaCoRequerySoapRequest,
  getChildText,
  parseSoapEnvelope,
  type ParsedSoapEnvelope,
  type ParsedSoapFault,
} from './aquaco.xml.js';

export interface AquaCoAdapterParams {
  readonly billerId: string;
  readonly httpClient: BillerHttpClient;
}

const CONFIRMED_STATUSES = new Set([
  'CONFIRMED',
  'PAID',
  'SUCCESS',
  'COMPLETED',
]);
const ACCEPTED_STATUSES = new Set(['ACCEPTED', 'PENDING', 'PROCESSING']);
const REFUSED_STATUSES = new Set([
  'REFUSED',
  'REJECTED',
  'FAILED',
  'DECLINED',
  'ERROR',
  'NOT_FOUND',
]);

/**
 * AquaCo SOAP-style XML over HTTP adapter.
 *
 * Handles slower 2–4 second SOAP responses within the strict 10-second per-biller
 * timeout, parses SOAP envelopes & Faults safely, and maps proprietary AquaCo
 * XML refusal codes (such as `ERR_OVERPAYMENT` — Hard Case 3) to customer-safe
 * PayLink reasons while preserving the raw XML error code for Support diagnostics.
 */
export class AquaCoAdapter extends BaseLiveBillerAdapter {
  constructor(params: AquaCoAdapterParams) {
    super({
      billerId: params.billerId,
      adapterType: 'SOAP_XML',
      httpClient: params.httpClient,
      errorMapper: AQUACO_ERROR_MAPPER,
    });
  }

  protected async performInquiry(
    input: BillerInquiryInput,
  ): Promise<BillerInquiryResult> {
    const soapBody = buildAquaCoInquirySoapRequest(input.customerIdentifier);
    const response = await this.httpClient.post('', {
      headers: this.buildSoapHeaders(AQUACO_SOAP_ACTIONS.INQUIRE),
      body: soapBody,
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

    const envelope = this.tryParseSoap(
      response.body,
      response.statusCode >= 200 && response.statusCode < 300,
    );

    if (response.statusCode === 401 || response.statusCode === 403) {
      const rawAuthCode =
        envelope?.fault?.detailErrorCode ??
        envelope?.fault?.faultCode ??
        (envelope?.firstPayloadElement
          ? getChildText(
              envelope.firstPayloadElement,
              'ErrorCode',
              'RejectionCode',
              'FaultCode',
            )
          : null);
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR
          ],
        rawBillerErrorCode:
          sanitizeRawBillerErrorCode(rawAuthCode) ??
          `HTTP_${response.statusCode}`,
        httpStatus: response.statusCode,
      };
    }

    if (envelope?.fault) {
      return this.mapInquiryFault(envelope.fault, response.statusCode);
    }

    if (response.statusCode >= 500 || response.statusCode === 429) {
      const mapped = mapHttpStatusToCanonicalError(response.statusCode);
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
        httpStatus: response.statusCode,
      };
    }

    const payload = envelope?.firstPayloadElement ?? null;
    const rawErrorCode = payload
      ? getChildText(payload, 'ErrorCode', 'RejectionCode', 'FaultCode')
      : null;
    const opStatus = payload
      ? getChildText(payload, 'OperationStatus', 'Status')?.toUpperCase() ??
        null
      : null;

    if (
      response.statusCode >= 400 ||
      (opStatus !== null && REFUSED_STATUSES.has(opStatus)) ||
      (opStatus === null && rawErrorCode !== null)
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
        'AquaCo inquiry SOAP Body contains no response element',
        'AQUACO_EMPTY_SOAP_BODY',
      );
    }

    const rawDueAmount = getChildText(
      payload,
      'OutstandingBalanceEGP',
      'DueAmountEGP',
      'DueAmount',
    );
    if (rawDueAmount === null) {
      throw new BillerResponseParseError(
        'AquaCo inquiry response missing OutstandingBalanceEGP element',
        'AQUACO_MISSING_DUE_AMOUNT',
      );
    }

    const dueAmount = this.parseAmount(rawDueAmount);
    const minimumAmount = this.parseOptionalAmount(
      getChildText(payload, 'MinimumPayableEGP', 'MinimumAmount'),
    );
    const maximumAmount = this.parseOptionalAmount(
      getChildText(payload, 'MaximumPayableEGP', 'MaximumAmount'),
    );
    const customerIdentifier =
      getChildText(payload, 'SubscriberAccountNo', 'AccountNumber') ??
      input.customerIdentifier;
    const customerName = getChildText(
      payload,
      'SubscriberName',
      'CustomerName',
    );
    const allowsPartialPayment = this.parseOptionalBoolean(
      getChildText(payload, 'AllowPartialPayment'),
    );
    const allowsOverpayment =
      this.parseOptionalBoolean(getChildText(payload, 'AllowOverpayment')) ??
      false;
    const dueDate = getChildText(payload, 'DueDate');
    const billerInquiryReference = getChildText(
      payload,
      'InquiryRef',
      'InquiryReference',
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
      allowsOverpayment,
      ...(dueDate !== null ? { dueDate } : {}),
      ...(billerInquiryReference !== null ? { billerInquiryReference } : {}),
    };
  }

  protected async performPayment(
    input: BillerPaymentInput,
  ): Promise<BillerPaymentResult> {
    const soapBody = buildAquaCoPaymentSoapRequest({
      paymentReference: input.paymentReference,
      idempotencyKey: input.idempotencyKey,
      customerIdentifier: input.customerIdentifier,
      amount: input.amount,
      currency: input.currency,
    });

    const response = await this.httpClient.post('', {
      headers: this.buildSoapHeaders(AQUACO_SOAP_ACTIONS.PAY),
      body: soapBody,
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

    const envelope = this.tryParseSoap(
      response.body,
      response.statusCode >= 200 && response.statusCode < 300,
    );

    if (response.statusCode === 401 || response.statusCode === 403) {
      const rawAuthCode =
        envelope?.fault?.detailErrorCode ??
        envelope?.fault?.faultCode ??
        (envelope?.firstPayloadElement
          ? getChildText(
              envelope.firstPayloadElement,
              'ErrorCode',
              'RejectionCode',
              'FaultCode',
            )
          : null);
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: input.paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR
          ],
        rawBillerErrorCode:
          sanitizeRawBillerErrorCode(rawAuthCode) ??
          `HTTP_${response.statusCode}`,
        httpStatus: response.statusCode,
      };
    }

    if (envelope?.fault) {
      return this.mapTransactionFault(
        input.paymentReference,
        envelope.fault,
        response.statusCode,
      );
    }

    if (response.statusCode >= 500 || response.statusCode === 429) {
      const mapped = mapHttpStatusToCanonicalError(response.statusCode);
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: input.paymentReference,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
        httpStatus: response.statusCode,
      };
    }

    const payload = envelope?.firstPayloadElement ?? null;
    const rawErrorCode = payload
      ? getChildText(payload, 'ErrorCode', 'RejectionCode', 'FaultCode')
      : null;
    const billerTransactionId = payload
      ? getChildText(
          payload,
          'AquaTransactionId',
          'BillerTransactionId',
          'TransactionId',
        )
      : null;
    const opStatus = payload
      ? getChildText(payload, 'OperationStatus', 'Status')?.toUpperCase() ??
        null
      : null;

    if (
      response.statusCode >= 400 ||
      (opStatus !== null && REFUSED_STATUSES.has(opStatus)) ||
      (opStatus === null && rawErrorCode !== null)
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
        'AquaCo payment SOAP Body contains no response element',
        'AQUACO_EMPTY_SOAP_BODY',
      );
    }

    const rawAmount = getChildText(payload, 'PaidAmountEGP', 'Amount');
    const amount = rawAmount !== null ? this.parseAmount(rawAmount) : input.amount;

    if (opStatus !== null && ACCEPTED_STATUSES.has(opStatus)) {
      return {
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: input.paymentReference,
        billerTransactionId,
        amount,
        currency: CURRENCY_EGP,
        acceptedAt: this.parseOptionalTimestamp(
          getChildText(payload, 'ConfirmedAt', 'ProcessedAt'),
        ),
      };
    }

    if (opStatus !== null && !CONFIRMED_STATUSES.has(opStatus)) {
      throw new BillerResponseParseError(
        `Unexpected AquaCo payment OperationStatus "${opStatus}"`,
        'AQUACO_UNEXPECTED_STATUS',
      );
    }

    if (!billerTransactionId) {
      throw new BillerResponseParseError(
        'AquaCo confirmed payment missing AquaTransactionId element',
        'AQUACO_MISSING_TXN_ID',
      );
    }

    return {
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: input.paymentReference,
      billerTransactionId,
      amount,
      currency: CURRENCY_EGP,
      confirmedAt: this.parseOptionalTimestamp(
        getChildText(payload, 'ConfirmedAt', 'ProcessedAt'),
      ),
      receiptNumber: getChildText(payload, 'AquaReceiptNo', 'ReceiptNumber'),
    };
  }

  protected async performRequery(
    paymentReference: string,
  ): Promise<BillerRequeryResult> {
    const soapBody = buildAquaCoRequerySoapRequest(paymentReference);
    const response = await this.httpClient.post('', {
      headers: this.buildSoapHeaders(AQUACO_SOAP_ACTIONS.REQUERY),
      body: soapBody,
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

    const envelope = this.tryParseSoap(
      response.body,
      response.statusCode >= 200 && response.statusCode < 300,
    );

    if (response.statusCode === 401 || response.statusCode === 403) {
      const rawAuthCode =
        envelope?.fault?.detailErrorCode ??
        envelope?.fault?.faultCode ??
        (envelope?.firstPayloadElement
          ? getChildText(
              envelope.firstPayloadElement,
              'ErrorCode',
              'RejectionCode',
              'FaultCode',
            )
          : null);
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR
          ],
        rawBillerErrorCode:
          sanitizeRawBillerErrorCode(rawAuthCode) ??
          `HTTP_${response.statusCode}`,
        httpStatus: response.statusCode,
      };
    }

    if (envelope?.fault) {
      const mappedFault = this.mapTransactionFault(
        paymentReference,
        envelope.fault,
        response.statusCode,
      );
      if (
        mappedFault.status === BILLER_RESULT_STATUS.Refused &&
        mappedFault.canonicalErrorCode ===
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
          rawBillerErrorCode: mappedFault.rawBillerErrorCode,
        };
      }
      return mappedFault;
    }

    if (response.statusCode >= 500 || response.statusCode === 429) {
      const mapped = mapHttpStatusToCanonicalError(response.statusCode);
      return {
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
        httpStatus: response.statusCode,
      };
    }

    const payload = envelope?.firstPayloadElement ?? null;
    const rawErrorCode = payload
      ? getChildText(payload, 'ErrorCode', 'RejectionCode', 'FaultCode')
      : null;
    const billerTransactionId = payload
      ? getChildText(
          payload,
          'AquaTransactionId',
          'BillerTransactionId',
          'TransactionId',
        )
      : null;
    const opStatus = payload
      ? getChildText(payload, 'OperationStatus', 'Status')?.toUpperCase() ??
        null
      : null;

    if (response.statusCode === 404 || opStatus === 'NOT_FOUND') {
      const mapped = this.errorMapper.map(
        rawErrorCode ?? 'ERR_PAYMENT_NOT_FOUND',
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
      (opStatus !== null && REFUSED_STATUSES.has(opStatus))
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

    if (!payload || opStatus === null) {
      throw new BillerResponseParseError(
        'AquaCo requery response missing OperationStatus element',
        'AQUACO_MISSING_STATUS',
      );
    }

    const rawAmount = getChildText(payload, 'PaidAmountEGP', 'Amount');
    const amount = rawAmount !== null ? this.parseAmount(rawAmount) : null;

    if (ACCEPTED_STATUSES.has(opStatus)) {
      return {
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference,
        billerTransactionId,
        amount,
        currency: CURRENCY_EGP,
        acceptedAt: this.parseOptionalTimestamp(
          getChildText(payload, 'ConfirmedAt', 'ProcessedAt'),
        ),
      };
    }

    if (CONFIRMED_STATUSES.has(opStatus)) {
      if (!billerTransactionId) {
        throw new BillerResponseParseError(
          'AquaCo confirmed requery missing AquaTransactionId element',
          'AQUACO_MISSING_TXN_ID',
        );
      }

      return {
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference,
        billerTransactionId,
        amount,
        currency: CURRENCY_EGP,
        confirmedAt: this.parseOptionalTimestamp(
          getChildText(payload, 'ConfirmedAt', 'ProcessedAt'),
        ),
        receiptNumber: getChildText(payload, 'AquaReceiptNo', 'ReceiptNumber'),
      };
    }

    throw new BillerResponseParseError(
      `Unexpected AquaCo requery OperationStatus "${opStatus}"`,
      'AQUACO_UNEXPECTED_STATUS',
    );
  }

  private buildSoapHeaders(soapAction: string): Record<string, string> {
    return {
      'content-type': 'text/xml; charset=utf-8',
      accept: 'text/xml, application/xml',
      soapaction: soapAction,
    };
  }

  private tryParseSoap(
    body: string,
    strictOnFailure: boolean,
  ): ParsedSoapEnvelope | null {
    const trimmed = body.trim();
    if (trimmed.length === 0) {
      if (strictOnFailure) {
        throw new BillerResponseParseError(
          'AquaCo returned an empty SOAP response',
          'AQUACO_MALFORMED_XML',
        );
      }
      return null;
    }

    try {
      return parseSoapEnvelope(trimmed);
    } catch (error) {
      if (strictOnFailure) {
        throw error;
      }
      return null;
    }
  }

  private isBusinessFault(
    fault: ParsedSoapFault,
    httpStatus: number,
  ): boolean {
    if (
      isKnownAquaCoBusinessError(fault.detailErrorCode) ||
      isKnownAquaCoBusinessError(fault.faultCode)
    ) {
      return true;
    }

    const loweredFaultCode = fault.faultCode?.toLowerCase() ?? '';
    if (
      loweredFaultCode === 'client' ||
      loweredFaultCode.endsWith(':client') ||
      loweredFaultCode === 'sender' ||
      loweredFaultCode.endsWith(':sender')
    ) {
      return true;
    }

    return (
      httpStatus >= 400 &&
      httpStatus < 500 &&
      httpStatus !== 429 &&
      httpStatus !== 401 &&
      httpStatus !== 403
    );
  }

  private mapInquiryFault(
    fault: ParsedSoapFault,
    httpStatus: number,
  ): BillerInquiryResult {
    const rawCode = fault.detailErrorCode ?? fault.faultCode;
    if (this.isBusinessFault(fault, httpStatus)) {
      const mapped = this.errorMapper.map(rawCode ?? `HTTP_${httpStatus}`);
      return {
        status: BILLER_RESULT_STATUS.Refused,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
      };
    }

    const mapped = mapHttpStatusToCanonicalError(
      httpStatus >= 400 ? httpStatus : 500,
      rawCode,
    );
    return {
      status: BILLER_RESULT_STATUS.TechnicalError,
      canonicalErrorCode: mapped.canonicalCode,
      customerSafeReason: mapped.customerSafeReason,
      rawBillerErrorCode: mapped.rawBillerErrorCode,
      httpStatus,
    };
  }

  private mapTransactionFault(
    paymentReference: string,
    fault: ParsedSoapFault,
    httpStatus: number,
  ): BillerPaymentResult & BillerRequeryResult {
    const rawCode = fault.detailErrorCode ?? fault.faultCode;
    if (this.isBusinessFault(fault, httpStatus)) {
      const mapped = this.errorMapper.map(rawCode ?? `HTTP_${httpStatus}`);
      return {
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference,
        billerTransactionId: null,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
      };
    }

    const mapped = mapHttpStatusToCanonicalError(
      httpStatus >= 400 ? httpStatus : 500,
      rawCode,
    );
    return {
      status: BILLER_RESULT_STATUS.TechnicalError,
      paymentReference,
      canonicalErrorCode: mapped.canonicalCode,
      customerSafeReason: mapped.customerSafeReason,
      rawBillerErrorCode: mapped.rawBillerErrorCode,
      httpStatus,
    };
  }

  private parseAmount(raw: string): string {
    try {
      return toCanonicalEgpAmount(raw);
    } catch (error) {
      throw new BillerResponseParseError(
        `Invalid monetary value in AquaCo XML response: "${raw}"`,
        'AQUACO_INVALID_AMOUNT',
        { cause: error },
      );
    }
  }

  private parseOptionalAmount(raw: string | null): string | undefined {
    if (raw === null) {
      return undefined;
    }
    return this.parseAmount(raw);
  }

  private parseOptionalBoolean(raw: string | null): boolean | undefined {
    if (raw === null) {
      return undefined;
    }
    const lowered = raw.trim().toLowerCase();
    if (lowered === 'true' || lowered === '1') {
      return true;
    }
    if (lowered === 'false' || lowered === '0') {
      return false;
    }
    return undefined;
  }

  private parseOptionalTimestamp(raw: string | null): Date {
    if (raw === null) {
      return new Date();
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BillerResponseParseError(
        'Unparseable timestamp in AquaCo XML response',
        'AQUACO_INVALID_TIMESTAMP',
      );
    }
    return parsed;
  }
}
