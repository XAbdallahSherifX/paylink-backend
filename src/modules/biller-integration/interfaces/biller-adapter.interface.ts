import type { BillerAdapterType } from '../../../database/schema/index.js';
import type {
  BillerInquiryInput,
  BillerInquiryResult,
  BillerPaymentInput,
  BillerPaymentResult,
  BillerRequeryResult,
} from '../dto/biller-result.dto.js';
import type { BillerHttpClient } from '../http/biller-http.client.js';
import type { BillerHttpClientOptions } from '../http/biller-http-client.types.js';

export interface BillerAdapterMetadata {
  readonly adapterId: string;
  readonly billerId: string;
  readonly adapterType: BillerAdapterType;
  readonly endpointUrl: string;
  readonly billerCode?: string;
}

/**
 * Protocol-agnostic contract implemented by every biller adapter in PayLink.
 */
export interface IBillerAdapter {
  readonly billerId: string;
  readonly adapterType: BillerAdapterType;

  inquire(input: BillerInquiryInput): Promise<BillerInquiryResult>;
  pay(input: BillerPaymentInput): Promise<BillerPaymentResult>;
  requery(paymentReference: string): Promise<BillerRequeryResult>;
}

export interface BillerAdapterCreatorContext {
  readonly config: BillerAdapterMetadata;
  /**
   * Lazily retrieves or creates the strictly isolated per-biller HTTP client
   * bound to `config.billerId` and `config.endpointUrl`.
   * Batch adapters (e.g. `BATCH_CSV`) do not need to invoke this.
   */
  readonly getHttpClient: (options?: BillerHttpClientOptions) => BillerHttpClient;
}

export type BillerAdapterCreator = (
  context: BillerAdapterCreatorContext,
) => IBillerAdapter;

export type BillerAdapterCreatorMap = Partial<
  Record<BillerAdapterType, BillerAdapterCreator>
>;

export type BillerCodeAdapterCreatorMap = Readonly<
  Record<string, BillerAdapterCreator>
>;
