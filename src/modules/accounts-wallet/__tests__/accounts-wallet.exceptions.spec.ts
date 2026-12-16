import {
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  AccountBlockedException,
  CardDeclinedException,
  InsufficientFundsException,
} from '../exceptions/accounts-wallet.exceptions.js';

describe('Accounts & Wallets Domain Exceptions', () => {
  it('InsufficientFundsException exposes HTTP 422 and structured details', () => {
    const ex = new InsufficientFundsException(
      'Insufficient funds for payment hold',
      { availableBalance: '47.50', requiredAmount: '352.50' },
    );

    expect(ex).toBeInstanceOf(UnprocessableEntityException);
    expect(ex.getStatus()).toBe(422);
    expect(ex.code).toBe('INSUFFICIENT_FUNDS');
    expect(ex.getResponse()).toEqual({
      statusCode: 422,
      error: 'Unprocessable Entity',
      code: 'INSUFFICIENT_FUNDS',
      message: 'Insufficient funds for payment hold',
      availableBalance: '47.50',
      requiredAmount: '352.50',
    });
  });

  it('AccountBlockedException exposes HTTP 403 and optional block metadata', () => {
    const blockedUntil = new Date('2026-12-16T12:10:00.000Z');
    const velocityEx = new AccountBlockedException(
      'Account is temporarily velocity-blocked',
      { blockType: 'Velocity', blockedUntil },
    );

    expect(velocityEx).toBeInstanceOf(ForbiddenException);
    expect(velocityEx.getStatus()).toBe(403);
    expect(velocityEx.code).toBe('ACCOUNT_BLOCKED');
    expect(velocityEx.getResponse()).toEqual({
      statusCode: 403,
      error: 'Forbidden',
      code: 'ACCOUNT_BLOCKED',
      message: 'Account is temporarily velocity-blocked',
      blockType: 'Velocity',
      blockedUntil: '2026-12-16T12:10:00.000Z',
    });

    const manualEx = new AccountBlockedException('Account is blocked', {
      blockType: 'Manual',
      blockedUntil: null,
    });
    expect(manualEx.getResponse()).toEqual({
      statusCode: 403,
      error: 'Forbidden',
      code: 'ACCOUNT_BLOCKED',
      message: 'Account is blocked',
      blockType: 'Manual',
      blockedUntil: null,
    });
  });

  it('CardDeclinedException exposes HTTP 422 and CARD_DECLINED code', () => {
    const ex = new CardDeclinedException();

    expect(ex).toBeInstanceOf(UnprocessableEntityException);
    expect(ex.getStatus()).toBe(422);
    expect(ex.code).toBe('CARD_DECLINED');
    expect(ex.getResponse()).toEqual({
      statusCode: 422,
      error: 'Unprocessable Entity',
      code: 'CARD_DECLINED',
      message: 'Card payment was declined',
    });
  });
});
