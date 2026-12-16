import {
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';

export interface InsufficientFundsDetails {
  readonly availableBalance?: string;
  readonly requiredAmount?: string;
}

export class InsufficientFundsException extends UnprocessableEntityException {
  readonly code = 'INSUFFICIENT_FUNDS' as const;
  readonly availableBalance?: string;
  readonly requiredAmount?: string;

  constructor(
    message = 'Insufficient available wallet balance',
    details: InsufficientFundsDetails = {},
  ) {
    super({
      statusCode: 422,
      error: 'Unprocessable Entity',
      code: 'INSUFFICIENT_FUNDS',
      message,
      ...(details.availableBalance !== undefined && {
        availableBalance: details.availableBalance,
      }),
      ...(details.requiredAmount !== undefined && {
        requiredAmount: details.requiredAmount,
      }),
    });
    this.availableBalance = details.availableBalance;
    this.requiredAmount = details.requiredAmount;
  }
}

export interface AccountBlockedDetails {
  readonly blockType?: 'Manual' | 'Velocity';
  readonly blockedUntil?: Date | null;
}

export class AccountBlockedException extends ForbiddenException {
  readonly code = 'ACCOUNT_BLOCKED' as const;
  readonly blockType?: 'Manual' | 'Velocity';
  readonly blockedUntil?: Date | null;

  constructor(
    message = 'Account is blocked and cannot perform this operation',
    details: AccountBlockedDetails = {},
  ) {
    super({
      statusCode: 403,
      error: 'Forbidden',
      code: 'ACCOUNT_BLOCKED',
      message,
      ...(details.blockType !== undefined && { blockType: details.blockType }),
      ...(details.blockedUntil !== undefined && {
        blockedUntil: details.blockedUntil
          ? details.blockedUntil.toISOString()
          : null,
      }),
    });
    this.blockType = details.blockType;
    this.blockedUntil = details.blockedUntil;
  }
}

export class CardDeclinedException extends UnprocessableEntityException {
  readonly code = 'CARD_DECLINED' as const;

  constructor(message = 'Card payment was declined') {
    super({
      statusCode: 422,
      error: 'Unprocessable Entity',
      code: 'CARD_DECLINED',
      message,
    });
  }
}
