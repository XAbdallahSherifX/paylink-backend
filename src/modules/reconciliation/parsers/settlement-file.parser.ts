import { Injectable } from '@nestjs/common';
import type { SettlementFileLine } from '../dto/reconciliation.dto.js';

export interface ParseSettlementFileInput {
  readonly content: string;
  readonly expectedSettlementDate: string;
  readonly format?: 'csv' | 'json';
}

export interface ParsedSettlementFile {
  readonly lines: readonly SettlementFileLine[];
  readonly settlementDate: string;
}

@Injectable()
export class SettlementFileParser {
  parse(_input: ParseSettlementFileInput): ParsedSettlementFile {
    throw new Error('SettlementFileParser.parse is not implemented yet');
  }
}
