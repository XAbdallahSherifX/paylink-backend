import {
  MAX_EGP_DECIMAL_19_2,
  nonNegativeEgpAmountSchema,
  parseStrictPositiveEgpString,
  positiveEgpAmountSchema,
} from '../dto/egp-money.schema.js';

describe('egp-money.schema', () => {
  it.each([
    ['500', '500.00'],
    ['500.5', '500.50'],
    ['500.50', '500.50'],
    ['0.01', '0.01'],
    ['0.5', '0.50'],
    ['1000000.00', '1000000.00'],
    [MAX_EGP_DECIMAL_19_2, MAX_EGP_DECIMAL_19_2],
  ])('accepts valid positive EGP string %s -> %s', (input, expected) => {
    const parsed = positiveEgpAmountSchema.safeParse(input);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toBe(expected);
    }
    expect(parseStrictPositiveEgpString(input)).toBe(expected);
  });

  it.each([
    ['0', '0.00'],
    ['0.0', '0.00'],
    ['0.00', '0.00'],
    ['500', '500.00'],
    [MAX_EGP_DECIMAL_19_2, MAX_EGP_DECIMAL_19_2],
  ])('accepts valid non-negative EGP string %s -> %s', (input, expected) => {
    const parsed = nonNegativeEgpAmountSchema.safeParse(input);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toBe(expected);
    }
  });

  it.each([
    500,
    500.5,
    0,
    -50,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    null,
    undefined,
    {},
    ['500.00'],
  ])('rejects non-string JSON numeric or non-primitive input %p', (input) => {
    expect(positiveEgpAmountSchema.safeParse(input).success).toBe(false);
    expect(nonNegativeEgpAmountSchema.safeParse(input).success).toBe(false);
    expect(() => parseStrictPositiveEgpString(input)).toThrow(RangeError);
  });

  it.each(['0', '0.0', '0.00'])(
    'rejects zero value %s for positiveEgpAmountSchema',
    (input) => {
      expect(positiveEgpAmountSchema.safeParse(input).success).toBe(false);
    },
  );

  it.each([
    '-50',
    '-0.01',
    '+50',
    '10.555',
    '0.001',
    '10.500',
    '0050',
    '05.00',
    '.50',
    '500.',
    '500 ',
    ' 500',
    '',
    'NaN',
    'Infinity',
    '-Infinity',
    '1e5',
    '500,00',
    'abc',
    '100000000000000000.00',
    '999999999999999999.99',
  ])(
    'rejects invalid, excessive-precision, non-finite, or out-of-bounds string %p without silent rounding',
    (input) => {
      expect(positiveEgpAmountSchema.safeParse(input).success).toBe(false);
      expect(nonNegativeEgpAmountSchema.safeParse(input).success).toBe(false);
    },
  );
});
