import {
  getAccountBlockStatus,
  getEffectiveAccountBlockState,
  isAccountBlocked,
  isManuallyBlocked,
  isVelocityBlocked,
} from '../utils/account-block.util.js';

describe('account-block.util', () => {
  const now = new Date('2026-12-16T12:00:00.000Z');
  const future = new Date('2026-12-16T12:10:00.000Z');
  const past = new Date('2026-12-16T11:50:00.000Z');

  it('treats active accounts (isBlocked=false, blockedUntil=null) as unblocked', () => {
    const user = { isBlocked: false, blockedUntil: null };

    expect(isManuallyBlocked(user)).toBe(false);
    expect(isVelocityBlocked(user, now)).toBe(false);
    expect(isAccountBlocked(user, now)).toBe(false);
    expect(getAccountBlockStatus(user, now)).toBe('Active');
  });

  it('treats manual blocks (isBlocked=true, blockedUntil=null) as persistent', () => {
    const user = { isBlocked: true, blockedUntil: null };

    expect(isManuallyBlocked(user)).toBe(true);
    expect(isVelocityBlocked(user, now)).toBe(false);
    expect(isAccountBlocked(user, now)).toBe(true);
    expect(
      isAccountBlocked(user, new Date('2030-01-01T00:00:00.000Z')),
    ).toBe(true);
    expect(getAccountBlockStatus(user, now)).toBe('ManuallyBlocked');
  });

  it('treats active velocity blocks (blockedUntil > now) as blocked regardless of isBlocked flag', () => {
    const velocityWithFlagFalse = { isBlocked: false, blockedUntil: future };
    const velocityWithFlagTrue = { isBlocked: true, blockedUntil: future };

    for (const user of [velocityWithFlagFalse, velocityWithFlagTrue]) {
      expect(isManuallyBlocked(user)).toBe(false);
      expect(isVelocityBlocked(user, now)).toBe(true);
      expect(isAccountBlocked(user, now)).toBe(true);
      expect(getAccountBlockStatus(user, now)).toBe('VelocityBlocked');
    }
  });

  it('automatically clears expired velocity blocks (blockedUntil <= now)', () => {
    const expiredExact = { isBlocked: true, blockedUntil: now };
    const expiredPastFlagTrue = { isBlocked: true, blockedUntil: past };
    const expiredPastFlagFalse = { isBlocked: false, blockedUntil: past };

    for (const user of [
      expiredExact,
      expiredPastFlagTrue,
      expiredPastFlagFalse,
    ]) {
      expect(isManuallyBlocked(user)).toBe(false);
      expect(isVelocityBlocked(user, now)).toBe(false);
      expect(isAccountBlocked(user, now)).toBe(false);
      expect(getAccountBlockStatus(user, now)).toBe('Active');
    }
  });

  it('supports escalation from velocity block to manual block by clearing blockedUntil', () => {
    const velocityBlocked = { isBlocked: true, blockedUntil: future };
    expect(getAccountBlockStatus(velocityBlocked, now)).toBe('VelocityBlocked');

    const escalated = { isBlocked: true, blockedUntil: null };
    expect(getAccountBlockStatus(escalated, now)).toBe('ManuallyBlocked');
    expect(isManuallyBlocked(escalated)).toBe(true);
    expect(isVelocityBlocked(escalated, now)).toBe(false);
  });

  it('computes effective account block state without mutating raw snapshot', () => {
    const active = { isBlocked: false, blockedUntil: null };
    expect(getEffectiveAccountBlockState(active, now)).toEqual({
      isBlocked: false,
      blockedUntil: null,
    });

    const manual = { isBlocked: true, blockedUntil: null };
    expect(getEffectiveAccountBlockState(manual, now)).toEqual({
      isBlocked: true,
      blockedUntil: null,
    });

    const activeVelocityRawFalse = { isBlocked: false, blockedUntil: future };
    expect(
      getEffectiveAccountBlockState(activeVelocityRawFalse, now),
    ).toEqual({
      isBlocked: true,
      blockedUntil: future,
    });
    expect(activeVelocityRawFalse).toEqual({
      isBlocked: false,
      blockedUntil: future,
    });

    const activeVelocityRawTrue = { isBlocked: true, blockedUntil: future };
    expect(getEffectiveAccountBlockState(activeVelocityRawTrue, now)).toEqual({
      isBlocked: true,
      blockedUntil: future,
    });

    const expiredExact = { isBlocked: true, blockedUntil: now };
    expect(getEffectiveAccountBlockState(expiredExact, now)).toEqual({
      isBlocked: false,
      blockedUntil: null,
    });

    const expiredPastRawTrue = { isBlocked: true, blockedUntil: past };
    expect(getEffectiveAccountBlockState(expiredPastRawTrue, now)).toEqual({
      isBlocked: false,
      blockedUntil: null,
    });
    expect(expiredPastRawTrue).toEqual({
      isBlocked: true,
      blockedUntil: past,
    });

    const expiredPastRawFalse = { isBlocked: false, blockedUntil: past };
    expect(getEffectiveAccountBlockState(expiredPastRawFalse, now)).toEqual({
      isBlocked: false,
      blockedUntil: null,
    });
  });
});
