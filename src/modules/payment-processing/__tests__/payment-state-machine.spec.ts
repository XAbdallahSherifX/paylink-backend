import { getDrizzleToken } from '@nestjs/drizzle';
import { HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { DrizzleDb } from '../../../database/db.types.js';
import {
  paymentStatusEnum,
  type Payment,
  type PaymentStatus,
} from '../../../database/schema/index.js';
import { InvalidStateTransitionError } from '../errors/payment-processing.errors.js';
import { PaymentProcessingModule } from '../payment-processing.module.js';
import {
  PaymentStateMachine,
  TERMINAL_PAYMENT_STATUSES,
} from '../state-machine/payment-state-machine.js';

function makePayment(status: PaymentStatus): Payment {
  return {
    paymentId: '00000000-0000-4000-8000-000000000101',
    idempotencyKey: 'idem-secret-key-001',
    paymentReference: 'PAY-20261217-0001',
    customerId: '00000000-0000-4000-8000-000000000201',
    agentId: null,
    serviceId: '00000000-0000-4000-8000-000000000301',
    customerIdentifier: 'MTR-1001',
    billAmount: '350.00',
    serviceFee: '2.50',
    totalAmount: '352.50',
    agentCommission: '0.00',
    status,
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 1,
    createdAt: new Date('2026-12-17T10:00:00.000Z'),
    updatedAt: new Date('2026-12-17T10:00:00.000Z'),
  };
}

const ALLOWED_TRANSITION_PAIRS: ReadonlyArray<
  readonly [PaymentStatus, PaymentStatus]
> = [
  ['Initiated', 'FundsHeld'],
  ['Initiated', 'Rejected'],
  ['FundsHeld', 'SentToBiller'],
  ['SentToBiller', 'Completed'],
  ['SentToBiller', 'Failed'],
  ['SentToBiller', 'Unknown'],
  ['Unknown', 'Completed'],
  ['Unknown', 'Failed'],
  ['Failed', 'Refunded'],
];

describe('PaymentStateMachine (FR-11)', () => {
  const stateMachine = new PaymentStateMachine();
  const allStatuses = paymentStatusEnum.enumValues;

  describe('allowed transitions (exact 9 edges from payment-lifecycle-diagram.mmd)', () => {
    it.each(ALLOWED_TRANSITION_PAIRS)(
      'permits %s -> %s without mutating the original payment object',
      (fromStatus, toStatus) => {
        const original = Object.freeze(makePayment(fromStatus));

        expect(stateMachine.canTransition(fromStatus, toStatus)).toBe(true);
        expect(() =>
          stateMachine.assertTransition(fromStatus, toStatus),
        ).not.toThrow();

        const next = stateMachine.transition(original, toStatus);

        expect(next).not.toBe(original);
        expect(next.status).toBe(toStatus);
        expect(original.status).toBe(fromStatus);
        expect(next).toEqual({
          ...original,
          status: toStatus,
        });
      },
    );
  });

  describe('disallowed transitions and exhaustive transition matrix', () => {
    const allowedPairKeys = new Set(
      ALLOWED_TRANSITION_PAIRS.map(([from, to]) => `${from}->${to}`),
    );
    const disallowedPairs: Array<readonly [PaymentStatus, PaymentStatus]> = [];

    for (const fromStatus of allStatuses) {
      for (const toStatus of allStatuses) {
        if (!allowedPairKeys.has(`${fromStatus}->${toStatus}`)) {
          disallowedPairs.push([fromStatus, toStatus]);
        }
      }
    }

    it('partitions the full 8x8 state matrix into exactly 9 allowed and 55 disallowed transitions', () => {
      expect(ALLOWED_TRANSITION_PAIRS).toHaveLength(9);
      expect(disallowedPairs).toHaveLength(55);
    });

    it.each([
      ['Initiated', 'SentToBiller'],
      ['Initiated', 'Completed'],
      ['Initiated', 'Failed'],
      ['Initiated', 'Unknown'],
      ['Initiated', 'Refunded'],
      ['FundsHeld', 'Completed'],
      ['FundsHeld', 'Failed'],
      ['FundsHeld', 'Unknown'],
      ['FundsHeld', 'Rejected'],
      ['FundsHeld', 'Refunded'],
      ['SentToBiller', 'Refunded'],
      ['SentToBiller', 'FundsHeld'],
      ['SentToBiller', 'Rejected'],
      ['Unknown', 'Refunded'],
      ['Unknown', 'SentToBiller'],
      ['Failed', 'Completed'],
      ['Failed', 'SentToBiller'],
      ['Initiated', 'Initiated'],
    ] as const)(
      'rejects representative invalid transition %s -> %s with InvalidStateTransitionError',
      (fromStatus, toStatus) => {
        const payment = Object.freeze(makePayment(fromStatus));

        expect(stateMachine.canTransition(fromStatus, toStatus)).toBe(false);
        expect(() =>
          stateMachine.assertTransition(fromStatus, toStatus),
        ).toThrow(InvalidStateTransitionError);
        expect(() => stateMachine.transition(payment, toStatus)).toThrow(
          InvalidStateTransitionError,
        );
        expect(payment.status).toBe(fromStatus);
      },
    );

    it.each(disallowedPairs)(
      'rejects matrix-disallowed transition %s -> %s without mutating payment',
      (fromStatus, toStatus) => {
        const payment = Object.freeze(makePayment(fromStatus));

        expect(stateMachine.canTransition(fromStatus, toStatus)).toBe(false);

        let caught: unknown;
        try {
          stateMachine.transition(payment, toStatus);
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(InvalidStateTransitionError);
        expect(payment.status).toBe(fromStatus);
      },
    );
  });

  describe('terminal states & ordinary rejection of Completed -> Refunded (FR-27 limitation)', () => {
    it('identifies Completed, Rejected, and Refunded as terminal states', () => {
      expect([...TERMINAL_PAYMENT_STATUSES].sort()).toEqual([
        'Completed',
        'Refunded',
        'Rejected',
      ]);

      for (const status of allStatuses) {
        const expected =
          status === 'Completed' ||
          status === 'Rejected' ||
          status === 'Refunded';
        expect(stateMachine.isTerminalStatus(status)).toBe(expected);
      }
    });

    it.each(['Completed', 'Rejected', 'Refunded'] as const)(
      'forbids all ordinary transitions out of terminal state %s',
      (terminalStatus) => {
        const payment = Object.freeze(makePayment(terminalStatus));

        for (const targetStatus of allStatuses) {
          expect(stateMachine.canTransition(terminalStatus, targetStatus)).toBe(
            false,
          );
          expect(() => stateMachine.transition(payment, targetStatus)).toThrow(
            InvalidStateTransitionError,
          );
          expect(payment.status).toBe(terminalStatus);
        }
      },
    );

    it('strictly rejects Completed -> Refunded through ordinary transitions without a bypass', () => {
      const completedPayment = Object.freeze(makePayment('Completed'));

      expect(stateMachine.canTransition('Completed', 'Refunded')).toBe(false);

      let caught: unknown;
      try {
        stateMachine.transition(completedPayment, 'Refunded');
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(InvalidStateTransitionError);
      const err = caught as InvalidStateTransitionError;
      expect(err.code).toBe('INVALID_STATE_TRANSITION');
      expect(err.fromStatus).toBe('Completed');
      expect(err.toStatus).toBe('Refunded');
      expect(completedPayment.status).toBe('Completed');
    });
  });

  describe('InvalidStateTransitionError contract & edge cases', () => {
    it('throws a pure domain Error (not NestJS HttpException) with safe context and zero sensitive data', () => {
      const payment = makePayment('Initiated');

      let caught: unknown;
      try {
        stateMachine.transition(payment, 'Completed');
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught).toBeInstanceOf(InvalidStateTransitionError);
      expect(caught).not.toBeInstanceOf(HttpException);

      const err = caught as InvalidStateTransitionError;
      expect(err.name).toBe('InvalidStateTransitionError');
      expect(err.code).toBe('INVALID_STATE_TRANSITION');
      expect(err.fromStatus).toBe('Initiated');
      expect(err.toStatus).toBe('Completed');
      expect(err.message).toBe(
        'Invalid payment state transition from "Initiated" to "Completed"',
      );

      expect(err.message).not.toContain(payment.paymentId);
      expect(err.message).not.toContain(payment.idempotencyKey);
      expect(err.message).not.toContain(payment.paymentReference);
      expect(err.message).not.toContain(payment.customerId);
      expect(err.message).not.toContain(payment.customerIdentifier);
      expect(err.message).not.toContain(payment.totalAmount);
    });

    it('safely handles unrecognized runtime status values and Object.prototype property names', () => {
      const bogusStatuses = [
        'UnknownStatus',
        'constructor',
        'toString',
        '__proto__',
      ] as unknown as PaymentStatus[];

      for (const bogus of bogusStatuses) {
        expect(stateMachine.canTransition(bogus, 'Completed')).toBe(false);
        expect(stateMachine.canTransition('Initiated', bogus)).toBe(false);
        expect(stateMachine.isTerminalStatus(bogus)).toBe(false);
        expect(() => stateMachine.assertTransition(bogus, 'Completed')).toThrow(
          InvalidStateTransitionError,
        );
      }
    });
  });

  describe('NestJS module registration', () => {
    it('exports PaymentStateMachine from PaymentProcessingModule', async () => {
      const mockDb = {} as unknown as DrizzleDb;

      const moduleRef = await Test.createTestingModule({
        imports: [PaymentProcessingModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return mockDb;
          }
          return undefined;
        })
        .compile();

      const resolved = moduleRef.get(PaymentStateMachine);
      expect(resolved).toBeInstanceOf(PaymentStateMachine);
      expect(resolved.canTransition('Initiated', 'FundsHeld')).toBe(true);
    });
  });
});
