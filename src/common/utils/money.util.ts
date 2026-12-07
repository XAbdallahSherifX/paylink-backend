import { Decimal } from 'decimal.js';

const MoneyDecimal = Decimal.clone({
  precision: 24,
  rounding: Decimal.ROUND_HALF_UP,
});

function parseMoney(value: Decimal.Value): InstanceType<typeof MoneyDecimal> {
  const decimal = new MoneyDecimal(value);
  if (!decimal.isFinite()) {
    throw new RangeError(`Invalid monetary value: ${String(value)}`);
  }
  return decimal;
}

/**
 * Converts a numeric or string value to an exact 2-decimal EGP string using ROUND_HALF_UP.
 */
export function toMoney(value: Decimal.Value): string {
  return parseMoney(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function addMoney(a: Decimal.Value, b: Decimal.Value): string {
  return parseMoney(a)
    .plus(parseMoney(b))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);
}

export function subtractMoney(a: Decimal.Value, b: Decimal.Value): string {
  return parseMoney(a)
    .minus(parseMoney(b))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);
}

export function multiplyMoney(
  amount: Decimal.Value,
  factor: Decimal.Value,
): string {
  return parseMoney(amount)
    .times(parseMoney(factor))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);
}

export function compareMoney(a: Decimal.Value, b: Decimal.Value): -1 | 0 | 1 {
  return parseMoney(a).comparedTo(parseMoney(b)) as -1 | 0 | 1;
}

export function isPositiveMoney(value: Decimal.Value): boolean {
  return parseMoney(value).gt(0);
}

export function isNegativeMoney(value: Decimal.Value): boolean {
  return parseMoney(value).lt(0);
}
