import { z } from 'zod';
import { MAX_AUDIT_REASON_LENGTH } from '../../audit/constants/audit.constants.js';

export const uuidIdParamSchema = z
  .string()
  .trim()
  .uuid('Identifier must be a valid UUID');

export const createRefundRequestDtoSchema = z.strictObject({
  reason: z
    .string({
      error: 'Refund reason is required',
    })
    .trim()
    .min(1, 'Refund reason must not be blank')
    .max(
      MAX_AUDIT_REASON_LENGTH,
      `Refund reason must not exceed ${MAX_AUDIT_REASON_LENGTH} characters`,
    ),
});

export type CreateRefundRequestDto = z.infer<
  typeof createRefundRequestDtoSchema
>;

export const reviewRefundRequestDtoSchema = z.strictObject({
  decision: z.enum(['Approved', 'Rejected'], {
    error: 'Decision must be either Approved or Rejected',
  }),
  reason: z
    .string({
      error: 'Review reason is required',
    })
    .trim()
    .min(1, 'Review reason must not be blank')
    .max(
      MAX_AUDIT_REASON_LENGTH,
      `Review reason must not exceed ${MAX_AUDIT_REASON_LENGTH} characters`,
    ),
});

export type ReviewRefundRequestDto = z.infer<
  typeof reviewRefundRequestDtoSchema
>;
