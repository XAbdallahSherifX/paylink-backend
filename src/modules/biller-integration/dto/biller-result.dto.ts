import { z } from 'zod';
import {
  CURRENCY_EGP,
  MAX_RAW_ERROR_CODE_LENGTH,
} from '../constants/biller-integration.constants.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  canonicalBillerErrorCodeSchema,
} from '../errors/biller-error.types.js';
import { egpAmountSchema, positiveEgpAmountSchema } from './egp-money.schema.js';

export const BILLER_RESULT_STATUS = {
  Confirmed: 'Confirmed',
  Accepted: 'Accepted',
  Refused: 'Refused',
  NotFound: 'NotFound',
  Timeout: 'Timeout',
  TechnicalError: 'TechnicalError',
} as const;

export type BillerResultStatus =
  (typeof BILLER_RESULT_STATUS)[keyof typeof BILLER_RESULT_STATUS];

const rawBillerErrorCodeSchema = z
  .string()
  .min(1)
  .max(MAX_RAW_ERROR_CODE_LENGTH)
  .nullable();

// ============================================================================
// Inquiry Input & Canonical Result DTOs
// ============================================================================

export const billerInquiryInputSchema = z.object({
  billerId: z.string().trim().min(1),
  serviceId: z.string().trim().min(1),
  customerIdentifier: z.string().trim().min(1).max(255),
  additionalFields: z.record(z.string(), z.unknown()).optional(),
});

export type BillerInquiryInput = z.infer<typeof billerInquiryInputSchema>;

const billerInquiryConfirmedSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.Confirmed),
  customerIdentifier: z.string().min(1).max(255),
  customerName: z.string().nullable().optional(),
  dueAmount: egpAmountSchema,
  currency: z.literal(CURRENCY_EGP),
  minimumAmount: egpAmountSchema.nullable().optional(),
  maximumAmount: egpAmountSchema.nullable().optional(),
  allowsPartialPayment: z.boolean().optional(),
  allowsOverpayment: z.boolean().optional(),
  dueDate: z.string().nullable().optional(),
  billerInquiryReference: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const billerInquiryRefusedSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.Refused),
  canonicalErrorCode: canonicalBillerErrorCodeSchema,
  customerSafeReason: z.string().min(1),
  rawBillerErrorCode: rawBillerErrorCodeSchema,
});

const billerInquiryTimeoutSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.Timeout),
  canonicalErrorCode: z.literal(CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT),
  customerSafeReason: z.string().min(1),
  rawBillerErrorCode: rawBillerErrorCodeSchema,
  elapsedMs: z.number().nonnegative(),
});

const billerInquiryTechnicalErrorSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.TechnicalError),
  canonicalErrorCode: canonicalBillerErrorCodeSchema,
  customerSafeReason: z.string().min(1),
  rawBillerErrorCode: rawBillerErrorCodeSchema,
  httpStatus: z.number().int().min(100).max(599).nullable().optional(),
});

export const billerInquiryResultSchema = z.discriminatedUnion('status', [
  billerInquiryConfirmedSchema,
  billerInquiryRefusedSchema,
  billerInquiryTimeoutSchema,
  billerInquiryTechnicalErrorSchema,
]);

export type BillerInquiryResult = z.infer<typeof billerInquiryResultSchema>;

// ============================================================================
// Payment Input & Canonical Result DTOs
// ============================================================================

export const billerPaymentInputSchema = z.object({
  paymentReference: z.string().trim().min(1).max(64),
  idempotencyKey: z.string().trim().min(1).max(255),
  billerId: z.string().trim().min(1),
  serviceId: z.string().trim().min(1),
  customerIdentifier: z.string().trim().min(1).max(255),
  amount: positiveEgpAmountSchema,
  currency: z.literal(CURRENCY_EGP).default(CURRENCY_EGP),
  additionalFields: z.record(z.string(), z.unknown()).optional(),
});

export type BillerPaymentInput = z.infer<typeof billerPaymentInputSchema>;

const billerPaymentConfirmedSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.Confirmed),
  paymentReference: z.string().min(1).max(64),
  billerTransactionId: z.string().min(1).max(255),
  amount: positiveEgpAmountSchema,
  currency: z.literal(CURRENCY_EGP),
  confirmedAt: z.date(),
  receiptNumber: z.string().nullable().optional(),
});

const acceptedSubStatusSchema = z.enum(['PendingBatch', 'PendingCallback']);

const billerPaymentAcceptedSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.Accepted),
  subStatus: acceptedSubStatusSchema.optional(),
  paymentReference: z.string().min(1).max(64),
  billerTransactionId: z.string().min(1).max(255).nullable(),
  amount: positiveEgpAmountSchema,
  currency: z.literal(CURRENCY_EGP),
  acceptedAt: z.date(),
});

const billerTransactionRefusedSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.Refused),
  paymentReference: z.string().min(1).max(64),
  billerTransactionId: z.string().min(1).max(255).nullable(),
  canonicalErrorCode: canonicalBillerErrorCodeSchema,
  customerSafeReason: z.string().min(1),
  rawBillerErrorCode: rawBillerErrorCodeSchema,
});

const billerTransactionTimeoutSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.Timeout),
  paymentReference: z.string().min(1).max(64),
  canonicalErrorCode: z.literal(CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT),
  customerSafeReason: z.string().min(1),
  rawBillerErrorCode: rawBillerErrorCodeSchema,
  elapsedMs: z.number().nonnegative(),
});

const billerTransactionTechnicalErrorSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.TechnicalError),
  paymentReference: z.string().min(1).max(64),
  canonicalErrorCode: canonicalBillerErrorCodeSchema,
  customerSafeReason: z.string().min(1),
  rawBillerErrorCode: rawBillerErrorCodeSchema,
  httpStatus: z.number().int().min(100).max(599).nullable().optional(),
});

export const billerPaymentResultSchema = z.discriminatedUnion('status', [
  billerPaymentConfirmedSchema,
  billerPaymentAcceptedSchema,
  billerTransactionRefusedSchema,
  billerTransactionTimeoutSchema,
  billerTransactionTechnicalErrorSchema,
]);

export type BillerPaymentResult = z.infer<typeof billerPaymentResultSchema>;

// ============================================================================
// Requery Canonical Result DTOs
// ============================================================================

const billerRequeryConfirmedSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.Confirmed),
  paymentReference: z.string().min(1).max(64),
  billerTransactionId: z.string().min(1).max(255),
  amount: positiveEgpAmountSchema.nullable(),
  currency: z.literal(CURRENCY_EGP),
  confirmedAt: z.date(),
  receiptNumber: z.string().nullable().optional(),
});

const billerRequeryAcceptedSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.Accepted),
  subStatus: acceptedSubStatusSchema.optional(),
  paymentReference: z.string().min(1).max(64),
  billerTransactionId: z.string().min(1).max(255).nullable(),
  amount: positiveEgpAmountSchema.nullable(),
  currency: z.literal(CURRENCY_EGP),
  acceptedAt: z.date(),
});

const billerRequeryNotFoundSchema = z.object({
  status: z.literal(BILLER_RESULT_STATUS.NotFound),
  paymentReference: z.string().min(1).max(64),
  canonicalErrorCode: z.literal(CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND),
  customerSafeReason: z.string().min(1),
  rawBillerErrorCode: rawBillerErrorCodeSchema,
});

export const billerRequeryResultSchema = z.discriminatedUnion('status', [
  billerRequeryConfirmedSchema,
  billerRequeryAcceptedSchema,
  billerTransactionRefusedSchema,
  billerRequeryNotFoundSchema,
  billerTransactionTimeoutSchema,
  billerTransactionTechnicalErrorSchema,
]);

export type BillerRequeryResult = z.infer<typeof billerRequeryResultSchema>;
