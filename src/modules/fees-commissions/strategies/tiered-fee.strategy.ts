import { UnprocessableEntityException } from '@nestjs/common';
import { compareMoney, toMoney } from '../../../common/utils/money.util.js';
import type { IFeeStrategy } from './fee-strategy.interface.js';

export interface FeeTier {
  upTo: string | null; // inclusive upper bound; null = unbounded
  fee: string;
}

export class TieredFeeStrategy implements IFeeStrategy {
  constructor(private readonly tiers: FeeTier[]) {}
  calculate(billAmount: string): string {
    const tier = this.tiers.find((t) => t.upTo === null || compareMoney(billAmount, t.upTo) <= 0);
    if (!tier) {
      throw new UnprocessableEntityException(
        `Fee rule configuration error: no fee tier covers amount ${billAmount}`,
      );
    }
    return toMoney(tier.fee);
  }
}