import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { cardNumberInputSchema } from '../dto/wallet.dto.js';

/**
 * Optional DI token for injecting a deterministic UTC clock (`() => Date`)
 * into `SimulatedCardProcessor` for testing card expiration behavior.
 */
export const SIMULATED_CARD_CLOCK = Symbol('SIMULATED_CARD_CLOCK');

export type SimulatedCardClock = () => Date;

export const APPROVED_TEST_CARDS: ReadonlySet<string> = new Set([
  '4242424242424242',
  '4111111111111111',
  '5555555555554444',
]);

export const DECLINED_TEST_CARDS: ReadonlyMap<string, string> = new Map([
  ['4000000000000002', 'Card payment was declined'],
  ['4000000000009995', 'Card payment was declined: insufficient card funds'],
  ['5500000000000004', 'Card payment was declined by card issuer'],
]);

export interface CardAuthorizationInput {
  cardNumber: string;
  expiryMonth: number;
  expiryYear: number;
  cvv: string;
}

export type CardAuthorizationResult =
  | {
      approved: true;
      cardLast4: string;
      externalReference: string;
    }
  | {
      approved: false;
      cardLast4: string;
      externalReference: string;
      declineReason: string;
    };

@Injectable()
export class SimulatedCardProcessor {
  private readonly clock: SimulatedCardClock;

  constructor(
    @Optional() @Inject(SIMULATED_CARD_CLOCK) clock?: SimulatedCardClock,
  ) {
    this.clock = clock ?? (() => new Date());
  }

  /**
   * Validates card metadata and deterministically authorizes against the
   * explicit test-card allowlist completely in memory. Never persists or logs
   * full PAN or CVV values.
   */
  authorize(
    input: CardAuthorizationInput,
    now?: Date,
  ): CardAuthorizationResult {
    const parsedCard = cardNumberInputSchema.safeParse(input.cardNumber);
    if (!parsedCard.success) {
      const message =
        parsedCard.error.issues[0]?.message ?? 'Invalid card number';
      throw new BadRequestException(message);
    }
    const normalizedCardNumber = parsedCard.data;

    if (
      !Number.isSafeInteger(input.expiryMonth) ||
      input.expiryMonth < 1 ||
      input.expiryMonth > 12
    ) {
      throw new BadRequestException(
        'Expiry month must be an integer between 1 and 12',
      );
    }

    if (
      !Number.isSafeInteger(input.expiryYear) ||
      input.expiryYear < 2000 ||
      input.expiryYear > 2100
    ) {
      throw new BadRequestException(
        'Expiry year must be an integer between 2000 and 2100',
      );
    }

    const trimmedCvv =
      typeof input.cvv === 'string' ? input.cvv.trim() : '';
    if (!/^\d{3,4}$/.test(trimmedCvv)) {
      throw new BadRequestException('CVV must be 3 or 4 digits');
    }

    const evalNow = now ?? this.clock();
    if (!(evalNow instanceof Date) || Number.isNaN(evalNow.getTime())) {
      throw new RangeError('Simulated card clock must return a valid Date');
    }

    const currentUtcYear = evalNow.getUTCFullYear();
    const currentUtcMonth = evalNow.getUTCMonth() + 1;
    if (
      input.expiryYear < currentUtcYear ||
      (input.expiryYear === currentUtcYear && input.expiryMonth < currentUtcMonth)
    ) {
      throw new BadRequestException('Card has expired');
    }

    const cardLast4 = normalizedCardNumber.slice(-4);
    const refSuffix = randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase();

    if (APPROVED_TEST_CARDS.has(normalizedCardNumber)) {
      return {
        approved: true,
        cardLast4,
        externalReference: `SIM-APR-${refSuffix}`,
      };
    }

    const declineReason =
      DECLINED_TEST_CARDS.get(normalizedCardNumber) ??
      'Card payment was declined';

    return {
      approved: false,
      cardLast4,
      externalReference: `SIM-DEC-${refSuffix}`,
      declineReason,
    };
  }
}
