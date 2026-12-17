import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { compareMoney } from '../../../common/utils/money.util.js';
import { reasonSchema } from '../../biller-catalog/dto/biller.dto.js';

const MONEY_RE = /^\d+(\.\d{1,2})?$/;
const PCT_RE = /^\d+(\.\d+)?$/;
const money = z.string().regex(MONEY_RE, 'Invalid amount');
const percent = z
  .string()
  .regex(PCT_RE, 'Invalid percentage')
  .refine((v) => {
    if (!PCT_RE.test(v)) return true;
    const d = new Decimal(v);
    return d.gt(0) && d.lte(100);
  }, 'Percentage must be greater than 0 and at most 100');

type Tier = { upTo: string | null; fee: string };
const tiersValid = (t: Tier[]) =>
  t.every((tier, i) =>
    i === t.length - 1
      ? tier.upTo === null
      : tier.upTo !== null && (i === 0 || compareMoney(tier.upTo, t[i - 1].upTo as string) > 0),
  );

export const feeRuleSchema = z.discriminatedUnion('strategyType', [
  z.object({ strategyType: z.literal('FIXED'), config: z.object({ fee: money }), reason: reasonSchema }),
  z.object({
    strategyType: z.literal('PERCENTAGE'),
    config: z.object({ percent, minFee: money.default('1.00') }),
    reason: reasonSchema,
  }),
  z.object({
    strategyType: z.literal('TIERED'),
    config: z.object({
      tiers: z
        .array(z.object({ upTo: money.nullable(), fee: money }))
        .min(1)
        .refine(tiersValid, 'Tiers must have strictly ascending upTo values and only the last may be null'),
    }),
    reason: reasonSchema,
  }),
]);

const promotionFields = z.object({
  name: z.string().trim().min(1).max(255),
  startAt: z.coerce.date(),
  endAt: z.coerce.date(),
});
const endAfterStart = { message: 'endAt must be after startAt', path: ['endAt'] };

export const createPromotionSchema = promotionFields
  .extend({ reason: reasonSchema })
  .refine((v) => v.endAt > v.startAt, endAfterStart);
export const updatePromotionSchema = promotionFields
  .extend({ isActive: z.boolean() })
  .partial()
  .extend({ reason: reasonSchema })
  .refine((v) => !v.startAt || !v.endAt || v.endAt > v.startAt, endAfterStart);

export type FeeRuleDto = z.infer<typeof feeRuleSchema>;
export type CreatePromotionDto = z.infer<typeof createPromotionSchema>;
export type UpdatePromotionDto = z.infer<typeof updatePromotionSchema>;