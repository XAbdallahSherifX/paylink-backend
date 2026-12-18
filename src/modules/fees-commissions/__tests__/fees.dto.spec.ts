import { createPromotionSchema, feeRuleSchema, updatePromotionSchema } from '../dto/fees.dto.js';

const rule = (config: object, strategyType = 'PERCENTAGE') => ({ strategyType, config, reason: 'r' });

describe('fee DTOs', () => {
  it('rejects percentage above 100 or zero, accepts 100', () => {
    expect(feeRuleSchema.safeParse(rule({ percent: '150' })).success).toBe(false);
    expect(feeRuleSchema.safeParse(rule({ percent: '0' })).success).toBe(false);
    expect(feeRuleSchema.safeParse(rule({ percent: '100' })).success).toBe(true);
  });
  it('defaults minFee to 1.00', () => {
    const r = feeRuleSchema.safeParse(rule({ percent: '1.5' }));
    expect(r.data?.config).toMatchObject({ minFee: '1.00' });
  });
  it('rejects unsorted tiers and a bounded last tier', () => {
    const t = (tiers: object[]) => feeRuleSchema.safeParse(rule({ tiers }, 'TIERED')).success;
    expect(t([{ upTo: '500.00', fee: '5.00' }, { upTo: '100.00', fee: '2.00' }, { upTo: null, fee: '8.00' }])).toBe(false);
    expect(t([{ upTo: '100.00', fee: '2.00' }])).toBe(false);
    expect(t([{ upTo: '100.00', fee: '2.00' }, { upTo: null, fee: '8.00' }])).toBe(true);
  });
  it('requires a reason', () => {
    expect(feeRuleSchema.safeParse({ strategyType: 'FIXED', config: { fee: '2.00' } }).success).toBe(false);
  });
  it('rejects end <= start on create and update (400 via Zod)', () => {
    const w = { name: 'Promo', startAt: '2026-02-01', endAt: '2026-01-01', reason: 'r' };
    expect(createPromotionSchema.safeParse(w).success).toBe(false);
    expect(updatePromotionSchema.safeParse(w).success).toBe(false);
  });
});