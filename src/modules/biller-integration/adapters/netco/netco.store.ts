import { Injectable } from '@nestjs/common';
import type { BillerPaymentResult } from '../../dto/biller-result.dto.js';

export const NETCO_BATCH_STORE = Symbol('NETCO_BATCH_STORE');

export type NetCoStagedPaymentState =
  | 'PendingExport'
  | 'Exported'
  | 'Finalized';

export type NetCoFinalPaymentResult = Extract<
  BillerPaymentResult,
  { status: 'Confirmed' | 'Refused' }
>;

export interface StagedNetCoPayment {
  readonly paymentReference: string;
  readonly idempotencyKey: string;
  readonly billerId: string;
  readonly serviceId: string;
  readonly customerIdentifier: string;
  /** Exact DECIMAL(19, 2) EGP amount string. */
  readonly amount: string;
  readonly currency: 'EGP';
  readonly stagedAt: Date;
  readonly state: NetCoStagedPaymentState;
  readonly batchId?: string;
  readonly exportedAt?: Date;
  readonly finalResult?: NetCoFinalPaymentResult;
  readonly finalizedBatchId?: string;
}

export interface INetCoBatchStore {
  /**
   * Idempotently stages a payment for the next daily outbound NetCo CSV batch.
   * If a record for `paymentReference` already exists, returns the existing entry.
   */
  stagePayment(
    entry: Omit<StagedNetCoPayment, 'state'>,
  ): Promise<StagedNetCoPayment>;

  findByPaymentReference(
    paymentReference: string,
  ): Promise<StagedNetCoPayment | null>;

  /**
   * Atomically transitions all `PendingExport` entries to `Exported` for the
   * given `batchId` and returns them in deterministic order.
   */
  drainPendingForExport(
    batchId: string,
    exportedAt: Date,
  ): Promise<StagedNetCoPayment[]>;

  /**
   * Records a final next-morning CSV outcome (`Confirmed` or `Refused`).
   * Returns `true` if newly finalized, or `false` if already finalized
   * (protecting against duplicate result CSV re-ingestion).
   */
  recordFinalOutcome(
    paymentReference: string,
    finalResult: NetCoFinalPaymentResult,
    resultBatchId: string,
    billerId: string,
  ): Promise<{ newlyFinalized: boolean; billerId: string }>;
}

/**
 * Default in-memory NetCo batch store for staging, atomic daily export draining,
 * and idempotent next-morning result finalization. Can be swapped via
 * `NETCO_BATCH_STORE` DI token with a persistent database/object-store implementation.
 */
@Injectable()
export class InMemoryNetCoBatchStore implements INetCoBatchStore {
  private readonly records = new Map<string, StagedNetCoPayment>();

  async stagePayment(
    entry: Omit<StagedNetCoPayment, 'state'>,
  ): Promise<StagedNetCoPayment> {
    const existing = this.records.get(entry.paymentReference);
    if (existing) {
      return existing;
    }

    const staged: StagedNetCoPayment = {
      ...entry,
      state: 'PendingExport',
    };
    this.records.set(entry.paymentReference, staged);
    return staged;
  }

  async findByPaymentReference(
    paymentReference: string,
  ): Promise<StagedNetCoPayment | null> {
    return this.records.get(paymentReference) ?? null;
  }

  async drainPendingForExport(
    batchId: string,
    exportedAt: Date,
  ): Promise<StagedNetCoPayment[]> {
    const pending: StagedNetCoPayment[] = [];
    for (const record of this.records.values()) {
      if (record.state === 'PendingExport') {
        pending.push(record);
      }
    }

    pending.sort((a, b) => {
      const timeDiff = a.stagedAt.getTime() - b.stagedAt.getTime();
      return timeDiff !== 0
        ? timeDiff
        : a.paymentReference.localeCompare(b.paymentReference);
    });

    const exported: StagedNetCoPayment[] = [];
    for (const record of pending) {
      const updated: StagedNetCoPayment = {
        ...record,
        state: 'Exported',
        batchId,
        exportedAt,
      };
      this.records.set(record.paymentReference, updated);
      exported.push(updated);
    }

    return exported;
  }

  async recordFinalOutcome(
    paymentReference: string,
    finalResult: NetCoFinalPaymentResult,
    resultBatchId: string,
    fallbackBillerId: string,
  ): Promise<{ newlyFinalized: boolean; billerId: string }> {
    const existing = this.records.get(paymentReference);
    if (existing?.state === 'Finalized') {
      return { newlyFinalized: false, billerId: existing.billerId };
    }

    const resolvedBillerId = existing?.billerId ?? fallbackBillerId;
    const finalized: StagedNetCoPayment = existing
      ? {
          ...existing,
          state: 'Finalized',
          finalResult,
          finalizedBatchId: resultBatchId,
        }
      : {
          paymentReference,
          idempotencyKey: paymentReference,
          billerId: resolvedBillerId,
          serviceId: '',
          customerIdentifier: '',
          amount:
            finalResult.status === 'Confirmed' ? finalResult.amount : '0.00',
          currency: 'EGP',
          stagedAt: new Date(),
          state: 'Finalized',
          finalResult,
          finalizedBatchId: resultBatchId,
        };

    this.records.set(paymentReference, finalized);
    return { newlyFinalized: true, billerId: resolvedBillerId };
  }
}
