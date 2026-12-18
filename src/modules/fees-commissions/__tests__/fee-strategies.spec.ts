import { UnprocessableEntityException } from '@nestjs/common';
import { FixedFeeStrategy } from '../strategies/fixed-fee.strategy.js';
import { PercentageFeeStrategy } from '../strategies/percentage-fee.strategy.js';
import { TieredFeeStrategy } from '../strategies/tiered-fee.strategy.js';

describe('Fee strategies', () => {
  it('fixed returns the flat fee', () => {
    expect(new FixedFeeStrategy('3.5').calculate()).toBe('3.50');
  });

  it.each([
    ['40.00', '1.00'], // 0.60 -> floor
    ['75.00', '1.13'], // 1.125 -> HALF_UP
    ['200.00', '3.00'],
  ])('percentage 1.5%% of %s = %s', (amount, fee) => {
    expect(new PercentageFeeStrategy('1.5', '1.00').calculate(amount)).toBe(fee);
  });

  it('percentage floor defaults to 1.00', () => {
    expect(new PercentageFeeStrategy('1').calculate('10.00')).toBe('1.00');
  });

  describe('tiered', () => {
    const s = new TieredFeeStrategy([
      { upTo: '100.00', fee: '2.00' },
      { upTo: '500.00', fee: '5.00' },
      { upTo: null, fee: '8.00' },
    ]);
    it('uses inclusive upper bounds', () => {
      expect(s.calculate('100.00')).toBe('2.00');
      expect(s.calculate('100.01')).toBe('5.00');
      expect(s.calculate('500.00')).toBe('5.00');
    });
    it('uses the unbounded tier', () => expect(s.calculate('10000.00')).toBe('8.00'));
    it('throws a configuration error (422) when no tier matches', () => {
      const bad = new TieredFeeStrategy([{ upTo: '10.00', fee: '1.00' }]);
      expect(() => bad.calculate('11.00')).toThrow(UnprocessableEntityException);
    });
  });
});