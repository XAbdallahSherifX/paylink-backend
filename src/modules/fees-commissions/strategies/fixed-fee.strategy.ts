import { toMoney } from '../../../common/utils/money.util.js';
import type { IFeeStrategy } from './fee-strategy.interface.js';

export class FixedFeeStrategy implements IFeeStrategy {
  constructor(private readonly fee: string) {}
  calculate(): string {
    return toMoney(this.fee);
  }
}