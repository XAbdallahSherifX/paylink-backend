import { CURRENCY_EGP } from '../../constants/biller-integration.constants.js';
import {
  BILLER_RESULT_STATUS,
  billerPaymentInputSchema,
  billerPaymentResultSchema,
  billerRequeryResultSchema,
  type BillerInquiryInput,
  type BillerInquiryResult,
  type BillerPaymentInput,
  type BillerPaymentResult,
  type BillerRequeryResult,
} from '../../dto/biller-result.dto.js';
import {
  BillerConfigurationError,
  LiveInquiryNotSupportedError,
} from '../../errors/biller-integration.errors.js';
import type { IBillerAdapter } from '../../interfaces/biller-adapter.interface.js';
import type { NetCoBatchService } from './netco-batch.service.js';

export interface NetCoAdapterParams {
  readonly billerId: string;
  readonly batchService: NetCoBatchService;
}

/**
 * NetCo daily batch CSV adapter (Internet bills).
 *
 * - `inquire(input)` immediately rejects with `LiveInquiryNotSupportedError`.
 * - `pay(input)` stages the payment for the once-per-day outbound CSV upload
 *   and returns canonical `Accepted` (`subStatus: 'PendingBatch'`) without
 *   issuing any live HTTP call or hitting a 10-second timeout.
 * - `requery(paymentReference)` returns inconclusive `Accepted`
 *   (`subStatus: 'PendingBatch'`) while awaiting the next morning's result CSV
 *   (or the finalized `Confirmed` / `Refused` result once ingested).
 */
export class NetCoAdapter implements IBillerAdapter {
  readonly billerId: string;
  readonly adapterType = 'BATCH_CSV' as const;

  private readonly batchService: NetCoBatchService;

  constructor(params: NetCoAdapterParams) {
    this.billerId = params.billerId;
    this.batchService = params.batchService;
  }

  inquire(_input: BillerInquiryInput): Promise<BillerInquiryResult> {
    return Promise.reject(
      new LiveInquiryNotSupportedError(this.billerId, 'NetCo'),
    );
  }

  async pay(input: BillerPaymentInput): Promise<BillerPaymentResult> {
    const validatedInput = billerPaymentInputSchema.parse(input);
    const staged = await this.batchService.stagePayment(validatedInput);

    return billerPaymentResultSchema.parse({
      status: BILLER_RESULT_STATUS.Accepted,
      subStatus: 'PendingBatch',
      paymentReference: staged.paymentReference,
      billerTransactionId: null,
      amount: staged.amount,
      currency: CURRENCY_EGP,
      acceptedAt: staged.stagedAt,
    });
  }

  async requery(paymentReference: string): Promise<BillerRequeryResult> {
    const trimmedReference = paymentReference.trim();
    if (trimmedReference.length === 0 || trimmedReference.length > 64) {
      throw new BillerConfigurationError(
        'paymentReference must be a non-empty string of at most 64 characters',
      );
    }

    const record = await this.batchService.getPaymentRecord(trimmedReference);

    if (record?.state === 'Finalized' && record.finalResult) {
      return billerRequeryResultSchema.parse(record.finalResult);
    }

    return billerRequeryResultSchema.parse({
      status: BILLER_RESULT_STATUS.Accepted,
      subStatus: 'PendingBatch',
      paymentReference: trimmedReference,
      billerTransactionId: null,
      amount: record?.amount ?? null,
      currency: CURRENCY_EGP,
      acceptedAt: record?.stagedAt ?? new Date(),
    });
  }
}
