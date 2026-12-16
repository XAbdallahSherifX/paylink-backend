import { z } from 'zod';
import type {
  User,
  UserRole,
  VerificationLevel,
} from '../../../database/schema/index.js';
import { MAX_AUDIT_REASON_LENGTH } from '../../audit/constants/audit.constants.js';
import {
  egyptianMobileSchema,
  emailIdentifierSchema,
  MAX_LOGIN_PASSWORD_LENGTH,
} from '../../auth/dto/login.dto.js';
import { getEffectiveAccountBlockState } from '../utils/account-block.util.js';

export const MAX_USER_FULL_NAME_LENGTH = 255;
export const MIN_USER_PASSWORD_LENGTH = 8;

export const uuidParamSchema = z.uuid('Identifier must be a valid UUID');

export const mandatoryReasonSchema = z
  .string({ error: 'Reason must be a string' })
  .trim()
  .min(1, 'Reason must not be empty')
  .max(
    MAX_AUDIT_REASON_LENGTH,
    `Reason must not exceed ${MAX_AUDIT_REASON_LENGTH} characters`,
  );

export const registerFullNameSchema = z
  .string({ error: 'Full name must be a string' })
  .trim()
  .min(1, 'Full name must not be empty')
  .max(
    MAX_USER_FULL_NAME_LENGTH,
    `Full name must not exceed ${MAX_USER_FULL_NAME_LENGTH} characters`,
  );

export const registerPasswordSchema = z
  .string({ error: 'Password must be a string' })
  .min(
    MIN_USER_PASSWORD_LENGTH,
    `Password must be at least ${MIN_USER_PASSWORD_LENGTH} characters`,
  )
  .max(
    MAX_LOGIN_PASSWORD_LENGTH,
    `Password must not exceed ${MAX_LOGIN_PASSWORD_LENGTH} characters`,
  )
  .refine(
    (value) => /[A-Z]/.test(value),
    'Password must contain at least one uppercase letter',
  )
  .refine(
    (value) => /[a-z]/.test(value),
    'Password must contain at least one lowercase letter',
  )
  .refine(
    (value) => /[0-9]/.test(value),
    'Password must contain at least one numeric character',
  );

export const registerUserDtoSchema = z.strictObject({
  fullName: registerFullNameSchema,
  phoneNumber: egyptianMobileSchema,
  email: emailIdentifierSchema,
  password: registerPasswordSchema,
});

export const verifyUserDtoSchema = z.strictObject({
  reason: mandatoryReasonSchema,
});

export const blockUserDtoSchema = z.strictObject({
  reason: mandatoryReasonSchema,
});

export const unblockUserDtoSchema = z.strictObject({
  reason: mandatoryReasonSchema,
});

export type RegisterUserDtoInput = z.input<typeof registerUserDtoSchema>;
export type RegisterUserDto = z.output<typeof registerUserDtoSchema>;

export type VerifyUserDtoInput = z.input<typeof verifyUserDtoSchema>;
export type VerifyUserDto = z.output<typeof verifyUserDtoSchema>;

export type BlockUserDtoInput = z.input<typeof blockUserDtoSchema>;
export type BlockUserDto = z.output<typeof blockUserDtoSchema>;

export type UnblockUserDtoInput = z.input<typeof unblockUserDtoSchema>;
export type UnblockUserDto = z.output<typeof unblockUserDtoSchema>;

export interface SanitizedUserProfileDto {
  userId: string;
  fullName: string;
  email: string;
  phoneNumber: string;
  role: UserRole;
  verificationLevel: VerificationLevel;
  isBlocked: boolean;
  blockedUntil: Date | null;
  createdAt: Date;
}

export interface WalletSummaryDto {
  walletId: string;
  currency: string;
  availableBalance: string;
  heldBalance: string;
}

export interface RegisterUserResponseDto {
  user: SanitizedUserProfileDto;
  wallet: WalletSummaryDto;
  dailyPaymentLimit: string;
}

export interface VerifyUserResponseDto {
  user: SanitizedUserProfileDto;
  dailyPaymentLimit: string;
}

export interface BlockStatusUserResponseDto {
  user: SanitizedUserProfileDto;
}

/**
 * Maps a database User entity to a public profile using an explicit allowlist
 * so credentials (`passwordHash`) are never exposed, normalizing `isBlocked`
 * and `blockedUntil` against `isAccountBlocked(user, now)` without mutating
 * the persisted record.
 */
export function toSanitizedUserProfile(
  user: User,
  now: Date = new Date(),
): SanitizedUserProfileDto {
  const effectiveBlock = getEffectiveAccountBlockState(user, now);

  return {
    userId: user.userId,
    fullName: user.fullName,
    email: user.email,
    phoneNumber: user.phoneNumber,
    role: user.role,
    verificationLevel: user.verificationLevel,
    isBlocked: effectiveBlock.isBlocked,
    blockedUntil: effectiveBlock.blockedUntil,
    createdAt: user.createdAt,
  };
}
