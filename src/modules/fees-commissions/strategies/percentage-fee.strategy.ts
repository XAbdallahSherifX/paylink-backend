import { Decimal } from 'decimal.js';
import { compareMoney, multiplyMoney, toMoney } from '../../../common/utils/money.util.js';
import type { IFeeStrategy } from './fee-strategy.interface.js';

export class PercentageFeeStrategy implements IFeeStrategy {
  constructor(
    private readonly percent: string,
    private readonly minFee: string = '1.00',
  ) {}
  calculate(billAmount: string): string {
    const fee = multiplyMoney(billAmount, new Decimal(this.percent).div(100));
    return compareMoney(fee, this.minFee) < 0 ? toMoney(this.minFee) : fee;
  }
}