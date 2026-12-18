import { z } from 'zod';
import type {
  PaymentCompletedEvent,
  PaymentFailedEvent,
} from '../constants/events.js';

const EXACT_DECIMAL_STRING_REGEX = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;

const exactDecimalStringSchema = z
  .string()
  .regex(
    EXACT_DECIMAL_STRING_REGEX,
    'Amount must be an exact non-negative decimal string in EGP (e.g. "1234.56")',
  );

const isoDatetimeSchema = z.iso.datetime({ offset: true });

export const paymentCompletedWireEventSchema = z.object({
  paymentId: z.string().min(1),
  paymentReference: z.string().min(1),
  customerId: z.string().min(1),
  agentId: z.string().min(1).nullable(),
  billerName: z.string().min(1).optional(),
  billAmount: exactDecimalStringSchema,
  serviceFee: exactDecimalStringSchema,
  totalAmount: exactDecimalStringSchema,
  customerMobile: z.string().nullable().optional(),
  pushDeviceToken: z.string().nullable().optional(),
  customerEmail: z.string().nullable().optional(),
  occurredAt: isoDatetimeSchema,
});

export type PaymentCompletedWireEvent = z.infer<
  typeof paymentCompletedWireEventSchema
>;

export const paymentFailedWireEventSchema = z.object({
  paymentId: z.string().min(1),
  paymentReference: z.string().min(1),
  customerId: z.string().min(1),
  billerName: z.string().min(1).optional(),
  totalAmount: exactDecimalStringSchema,
  failureReason: z.string().min(1),
  customerMobile: z.string().nullable().optional(),
  pushDeviceToken: z.string().nullable().optional(),
  customerEmail: z.string().nullable().optional(),
  occurredAt: isoDatetimeSchema,
});

export type PaymentFailedWireEvent = z.infer<
  typeof paymentFailedWireEventSchema
>;

export function encodePaymentCompletedWireEvent(
  event: PaymentCompletedEvent,
): PaymentCompletedWireEvent {
  if (
    !(event.completedAt instanceof Date) ||
    Number.isNaN(event.completedAt.getTime())
  ) {
    throw new Error('PaymentCompletedEvent.completedAt must be a valid Date');
  }

  return paymentCompletedWireEventSchema.parse({
    paymentId: event.paymentId,
    paymentReference: event.paymentReference,
    customerId: event.customerId,
    agentId: event.agentId,
    ...(event.billerName !== undefined ? { billerName: event.billerName } : {}),
    billAmount: event.billAmount,
    serviceFee: event.serviceFee,
    totalAmount: event.totalAmount,
    ...(event.customerMobile !== undefined
      ? { customerMobile: event.customerMobile }
      : {}),
    ...(event.customerDeviceToken !== undefined
      ? { pushDeviceToken: event.customerDeviceToken }
      : {}),
    ...(event.customerEmail !== undefined
      ? { customerEmail: event.customerEmail }
      : {}),
    occurredAt: event.completedAt.toISOString(),
  });
}

export function encodePaymentFailedWireEvent(
  event: PaymentFailedEvent,
): PaymentFailedWireEvent {
  if (
    !(event.failedAt instanceof Date) ||
    Number.isNaN(event.failedAt.getTime())
  ) {
    throw new Error('PaymentFailedEvent.failedAt must be a valid Date');
  }

  return paymentFailedWireEventSchema.parse({
    paymentId: event.paymentId,
    paymentReference: event.paymentReference,
    customerId: event.customerId,
    ...(event.billerName !== undefined ? { billerName: event.billerName } : {}),
    totalAmount: event.totalAmount,
    failureReason: event.failureReason,
    ...(event.customerMobile !== undefined
      ? { customerMobile: event.customerMobile }
      : {}),
    ...(event.customerDeviceToken !== undefined
      ? { pushDeviceToken: event.customerDeviceToken }
      : {}),
    ...(event.customerEmail !== undefined
      ? { customerEmail: event.customerEmail }
      : {}),
    occurredAt: event.failedAt.toISOString(),
  });
}

export function decodePaymentCompletedWireEvent(
  raw: unknown,
): PaymentCompletedEvent {
  const wire = paymentCompletedWireEventSchema.parse(raw);
  return {
    paymentId: wire.paymentId,
    paymentReference: wire.paymentReference,
    customerId: wire.customerId,
    agentId: wire.agentId,
    billAmount: wire.billAmount,
    serviceFee: wire.serviceFee,
    totalAmount: wire.totalAmount,
    completedAt: new Date(wire.occurredAt),
    ...(wire.billerName !== undefined ? { billerName: wire.billerName } : {}),
    ...(wire.customerMobile !== undefined
      ? { customerMobile: wire.customerMobile }
      : {}),
    ...(wire.pushDeviceToken !== undefined
      ? { customerDeviceToken: wire.pushDeviceToken }
      : {}),
    ...(wire.customerEmail !== undefined
      ? { customerEmail: wire.customerEmail }
      : {}),
  };
}

export function decodePaymentFailedWireEvent(raw: unknown): PaymentFailedEvent {
  const wire = paymentFailedWireEventSchema.parse(raw);
  return {
    paymentId: wire.paymentId,
    paymentReference: wire.paymentReference,
    customerId: wire.customerId,
    totalAmount: wire.totalAmount,
    failureReason: wire.failureReason,
    failedAt: new Date(wire.occurredAt),
    ...(wire.billerName !== undefined ? { billerName: wire.billerName } : {}),
    ...(wire.customerMobile !== undefined
      ? { customerMobile: wire.customerMobile }
      : {}),
    ...(wire.pushDeviceToken !== undefined
      ? { customerDeviceToken: wire.pushDeviceToken }
      : {}),
    ...(wire.customerEmail !== undefined
      ? { customerEmail: wire.customerEmail }
      : {}),
  };
}
