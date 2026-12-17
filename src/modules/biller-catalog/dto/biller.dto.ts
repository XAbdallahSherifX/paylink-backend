import { z } from 'zod';
import { compareMoney } from '../../../common/utils/money.util.js';
import { billerCategoryEnum } from '../../../database/schema/enums.js';
import { MAX_AUDIT_REASON_LENGTH } from '../../audit/constants/audit.constants.js';

export const PLATFORM_MIN_AMOUNT = '5.00';
export const PLATFORM_MAX_AMOUNT = '10000.00';
const AMOUNT_RE = /^\d+(\.\d{1,2})?$/;

export const reasonSchema = z.string().trim().min(1, 'reason is required').max(MAX_AUDIT_REASON_LENGTH);
export const reasonBodySchema = z.strictObject({ reason: reasonSchema });

const amount = z.string().regex(AMOUNT_RE, 'must be an amount with at most 2 decimal places');
const minAmount = amount.refine(
  (v) => !AMOUNT_RE.test(v) || compareMoney(v, PLATFORM_MIN_AMOUNT) >= 0,
  `must be at least ${PLATFORM_MIN_AMOUNT} EGP`,
);
const maxAmount = amount.refine(
  (v) => !AMOUNT_RE.test(v) || compareMoney(v, PLATFORM_MAX_AMOUNT) <= 0,
  `must not exceed ${PLATFORM_MAX_AMOUNT} EGP`,
);
const boundsOk = (v: { minAmount?: string; maxAmount?: string }) =>
  v.minAmount === undefined ||
  v.maxAmount === undefined ||
  !AMOUNT_RE.test(v.minAmount) ||
  !AMOUNT_RE.test(v.maxAmount) ||
  compareMoney(v.minAmount, v.maxAmount) <= 0;
const boundsIssue = { message: 'minAmount must not exceed maxAmount', path: ['minAmount'] };

// ---- billers ----
const billerFields = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,32}$/, 'code must be 2-32 chars: A-Z, 0-9, _'),
  name: z.string().trim().min(1).max(128),
  category: z.enum(billerCategoryEnum.enumValues),
});
export const createBillerSchema = billerFields.extend({ reason: reasonSchema });
// code is immutable after creation
export const updateBillerSchema = billerFields
  .omit({ code: true })
  .partial()
  .extend({ reason: reasonSchema })
  .refine((v) => v.name !== undefined || v.category !== undefined, 'nothing to update');

// ---- services ----
const serviceFields = z.object({
  serviceName: z.string().trim().min(1).max(128),
  requiredFieldsSchema: z
    .record(z.string(), z.unknown())
    .refine((o) => Object.keys(o).length > 0, 'at least one required input field must be defined'),
  supportsLiveInquiry: z.boolean(),
  minAmount,
  maxAmount,
});
export const createServiceSchema = serviceFields
  .extend({ supportsLiveInquiry: z.boolean().default(false), reason: reasonSchema })
  .refine(boundsOk, boundsIssue);
export const updateServiceSchema = serviceFields
  .partial()
  .extend({ reason: reasonSchema })
  .refine(boundsOk, boundsIssue);

export type ReasonBodyDto = z.infer<typeof reasonBodySchema>;
export type CreateBillerDto = z.infer<typeof createBillerSchema>;
export type UpdateBillerDto = z.infer<typeof updateBillerSchema>;
export type CreateServiceDto = z.infer<typeof createServiceSchema>;
export type UpdateServiceDto = z.infer<typeof updateServiceSchema>;