export const SETTLEMENT_FILE_PROVIDER = Symbol('SETTLEMENT_FILE_PROVIDER');

export interface SettlementFilePayload {
  readonly billerId: string;
  readonly settlementDate: string;
  readonly fileName: string;
  readonly content: string;
  readonly format?: 'csv' | 'json';
}

/**
 * Port for retrieving daily settlement files for a biller on a given Africa/Cairo date.
 * Returns `null` when no settlement file was received for that biller/date.
 */
export interface ISettlementFileProvider {
  getSettlementFile(
    billerId: string,
    settlementDate: string,
  ): Promise<SettlementFilePayload | null>;
}
