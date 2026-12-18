import {
  addMoney,
  compareMoney,
  isNegativeMoney,
  isPositiveMoney,
  multiplyMoney,
  subtractMoney,
  toMoney,
} from './money.util.js';

describe('money.util', () => {
  it('avoids IEEE-754 floating-point drift on EGP arithmetic', () => {
    expect(addMoney('0.10', '0.20')).toBe('0.30');
    expect(subtractMoney('1000.00', '352.50')).toBe('647.50');
  });

  it('rounds using ROUND_HALF_UP to 2 decimal places', () => {
    expect(toMoney('10.005')).toBe('10.01');
    expect(toMoney('10.004')).toBe('10.00');
    expect(multiplyMoney('100.00', '0.015')).toBe('1.50');
    expect(multiplyMoney('2.50', '0.4')).toBe('1.00');
  });

  it('compares and checks money signs accurately', () => {
    expect(compareMoney('350.00', '350')).toBe(0);
    expect(compareMoney('100.00', '200.00')).toBe(-1);
    expect(compareMoney('200.00', '100.00')).toBe(1);
    expect(isPositiveMoney('0.01')).toBe(true);
    expect(isPositiveMoney('0.00')).toBe(false);
    expect(isNegativeMoney('-0.01')).toBe(true);
    expect(isNegativeMoney('0.00')).toBe(false);
  });

  it('normalizes negative zero to positive 0.00 across all operations', () => {
    expect(toMoney('-0.001')).toBe('0.00');
    expect(toMoney(-0)).toBe('0.00');
    expect(multiplyMoney('-0.001', '1')).toBe('0.00');
    expect(addMoney('-0.004', '0.001')).toBe('0.00');
    expect(subtractMoney('0.00', '0.001')).toBe('0.00');
  });

  it('throws on non-finite monetary values', () => {
    expect(() => toMoney(Number.NaN)).toThrow(RangeError);
    expect(() => toMoney(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
