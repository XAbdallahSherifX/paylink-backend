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

function formatRoundedMoney(
  decimal: InstanceType<typeof MoneyDecimal>,
): string {
  const rounded = decimal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

/**
 * Converts a numeric or string value to an exact 2-decimal EGP string using ROUND_HALF_UP.
 */
export function toMoney(value: Decimal.Value): string {
  return formatRoundedMoney(parseMoney(value));
}

export function addMoney(a: Decimal.Value, b: Decimal.Value): string {
  return formatRoundedMoney(parseMoney(a).plus(parseMoney(b)));
}

export function subtractMoney(a: Decimal.Value, b: Decimal.Value): string {
  return formatRoundedMoney(parseMoney(a).minus(parseMoney(b)));
}

export function multiplyMoney(
  amount: Decimal.Value,
  factor: Decimal.Value,
): string {
  return formatRoundedMoney(parseMoney(amount).times(parseMoney(factor)));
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
