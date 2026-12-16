import type { User } from '../../../database/schema/index.js';

export type AccountBlockSnapshot = Pick<User, 'isBlocked' | 'blockedUntil'>;

export type AccountBlockStatus =
  | 'Active'
  | 'ManuallyBlocked'
  | 'VelocityBlocked';

export interface EffectiveAccountBlockState {
  isBlocked: boolean;
  blockedUntil: Date | null;
}

/**
 * Manual Support blocks set `isBlocked = true` with `blockedUntil = null`
 * and never auto-expire.
 */
export function isManuallyBlocked(user: AccountBlockSnapshot): boolean {
  return user.isBlocked && user.blockedUntil === null;
}

/**
 * Temporary 10-minute velocity blocks are active strictly while `blockedUntil > now`.
 * Once `blockedUntil <= now`, the velocity block is expired and treated as inactive.
 */
export function isVelocityBlocked(
  user: Pick<AccountBlockSnapshot, 'blockedUntil'>,
  now: Date = new Date(),
): boolean {
  return (
    user.blockedUntil !== null && user.blockedUntil.getTime() > now.getTime()
  );
}

/**
 * Returns true if the account is currently blocked either manually by Support
 * or under an active (unexpired) temporary velocity block.
 */
export function isAccountBlocked(
  user: AccountBlockSnapshot,
  now: Date = new Date(),
): boolean {
  return isManuallyBlocked(user) || isVelocityBlocked(user, now);
}

/**
 * Resolves the canonical block status for an account at timestamp `now`.
 */
export function getAccountBlockStatus(
  user: AccountBlockSnapshot,
  now: Date = new Date(),
): AccountBlockStatus {
  if (isManuallyBlocked(user)) {
    return 'ManuallyBlocked';
  }
  if (isVelocityBlocked(user, now)) {
    return 'VelocityBlocked';
  }
  return 'Active';
}

/**
 * Computes the effective, externally-visible block status for an account at
 * timestamp `now` without mutating persisted database fields:
 * - Manual block (`isBlocked = true, blockedUntil = null`) -> `{ isBlocked: true, blockedUntil: null }`
 * - Active velocity block (`blockedUntil > now`) -> `{ isBlocked: true, blockedUntil }`
 * - Expired velocity block (`blockedUntil <= now`) -> `{ isBlocked: false, blockedUntil: null }`
 * - Active account (`isBlocked = false, blockedUntil = null`) -> `{ isBlocked: false, blockedUntil: null }`
 */
export function getEffectiveAccountBlockState(
  user: AccountBlockSnapshot,
  now: Date = new Date(),
): EffectiveAccountBlockState {
  const effectiveBlocked = isAccountBlocked(user, now);
  const effectiveBlockedUntil = isVelocityBlocked(user, now)
    ? user.blockedUntil
    : null;

  return {
    isBlocked: effectiveBlocked,
    blockedUntil: effectiveBlockedUntil,
  };
}
