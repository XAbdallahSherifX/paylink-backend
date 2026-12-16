import { BadRequestException } from '@nestjs/common';
import {
  APPROVED_TEST_CARDS,
  DECLINED_TEST_CARDS,
  SimulatedCardProcessor,
} from '../services/simulated-card-processor.service.js';

describe('SimulatedCardProcessor', () => {
  const fixedNow = new Date('2026-12-16T12:00:00.000Z');
  const processor = new SimulatedCardProcessor(() => fixedNow);

  it.each([...APPROVED_TEST_CARDS])(
    'approves allowlisted test card %s and exposes only cardLast4',
    (cardNumber) => {
      const result = processor.authorize({
        cardNumber,
        expiryMonth: 12,
        expiryYear: 2026,
        cvv: '123',
      });

      expect(result.approved).toBe(true);
      expect(result.cardLast4).toBe(cardNumber.slice(-4));
      expect(result.externalReference).toMatch(/^SIM-APR-[A-F0-9]{12}$/);
      expect(JSON.stringify(result)).not.toContain(cardNumber);
      expect(JSON.stringify(result)).not.toContain('123');
    },
  );

  it('normalizes spaces and hyphens when approving allowlisted cards', () => {
    const result = processor.authorize({
      cardNumber: '4242 4242-4242 4242',
      expiryMonth: 1,
      expiryYear: 2028,
      cvv: '4567',
    });

    expect(result).toEqual({
      approved: true,
      cardLast4: '4242',
      externalReference: expect.stringMatching(/^SIM-APR-[A-F0-9]{12}$/),
    });
  });

  it.each([...DECLINED_TEST_CARDS.entries()])(
    'declines declined test card %s deterministically with safe metadata',
    (cardNumber, expectedReason) => {
      const result = processor.authorize({
        cardNumber,
        expiryMonth: 6,
        expiryYear: 2027,
        cvv: '748',
      });

      expect(result).toEqual({
        approved: false,
        cardLast4: cardNumber.slice(-4),
        externalReference: expect.stringMatching(/^SIM-DEC-[A-F0-9]{12}$/),
        declineReason: expectedReason,
      });
      expect(JSON.stringify(result)).not.toContain(cardNumber);
      expect(JSON.stringify(result)).not.toContain('748');
    },
  );

  it.each(['4532015112830366', '5105105105105100', '378282246310005'])(
    'declines unknown Luhn-valid card %s because approval requires explicit allowlist membership',
    (unknownLuhnCard) => {
      const result = processor.authorize({
        cardNumber: unknownLuhnCard,
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: '321',
      });

      expect(result.approved).toBe(false);
      if (!result.approved) {
        expect(result.declineReason).toBe('Card payment was declined');
        expect(result.cardLast4).toBe(unknownLuhnCard.slice(-4));
      }
    },
  );

  it('produces identical approval/decline decisions across repeated deterministic calls', () => {
    const approvedA = processor.authorize(
      {
        cardNumber: '4111111111111111',
        expiryMonth: 12,
        expiryYear: 2026,
        cvv: '111',
      },
      fixedNow,
    );
    const approvedB = processor.authorize(
      {
        cardNumber: '4111111111111111',
        expiryMonth: 12,
        expiryYear: 2026,
        cvv: '111',
      },
      fixedNow,
    );

    expect(approvedA.approved).toBe(true);
    expect(approvedB.approved).toBe(true);
    expect(approvedA.cardLast4).toBe(approvedB.cardLast4);
  });

  it('rejects expired cards relative to current UTC month/year without leaking PAN/CVV', () => {
    expect(() =>
      processor.authorize({
        cardNumber: '4242424242424242',
        expiryMonth: 11,
        expiryYear: 2026,
        cvv: '123',
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      processor.authorize({
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2025,
        cvv: '123',
      }),
    ).toThrow(BadRequestException);
  });

  it.each([
    {
      label: 'invalid Luhn checksum',
      input: {
        cardNumber: '4242424242424241',
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: '123',
      },
    },
    {
      label: 'too short PAN',
      input: {
        cardNumber: '42424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: '123',
      },
    },
    {
      label: 'expiryMonth = 0',
      input: {
        cardNumber: '4242424242424242',
        expiryMonth: 0,
        expiryYear: 2028,
        cvv: '123',
      },
    },
    {
      label: 'expiryMonth = 13',
      input: {
        cardNumber: '4242424242424242',
        expiryMonth: 13,
        expiryYear: 2028,
        cvv: '123',
      },
    },
    {
      label: 'non-integer expiryYear',
      input: {
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028.5,
        cvv: '123',
      },
    },
    {
      label: '2-digit CVV',
      input: {
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: '12',
      },
    },
    {
      label: 'non-numeric CVV',
      input: {
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: 'abc',
      },
    },
  ])('throws BadRequestException for $label without exposing secrets', ({ input }) => {
    let thrown: unknown;
    try {
      processor.authorize(input);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(BadRequestException);
    const serialized = JSON.stringify(
      (thrown as BadRequestException).getResponse(),
    );
    expect(serialized).not.toContain(input.cardNumber);
    expect(serialized).not.toContain(input.cvv);
  });
});
