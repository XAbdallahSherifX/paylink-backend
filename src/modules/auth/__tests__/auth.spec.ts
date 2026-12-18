import {
  AuthenticationRegistry,
  type JwtClaims,
} from '@nestjs/authentication';
import type { ExecutionContext } from '@nestjs/common';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import {
  buildAuthenticationOptions,
  getHttpUser,
} from '../config/auth.config.js';
import { RolePolicy } from '../policies/role.policy.js';
import { JwtAuthProvider } from '../providers/jwt-auth.provider.js';

class TestJwtAuthProvider extends JwtAuthProvider {
  public runValidate(claims: JwtClaims): AuthenticatedUser | null {
    return this.validate(claims);
  }
}

describe('AuthModule & RBAC', () => {
  describe('RolePolicy', () => {
    const policy = new RolePolicy();
    const makeUser = (role: Role): AuthenticatedUser => ({
      userId: 'u-1',
      role,
    });

    it('checks authenticated user presence', () => {
      expect(policy.authenticated(null)).toBe(false);
      expect(policy.authenticated(makeUser(Role.Customer))).toBe(true);
    });

    it('enforces single-role checks accurately', () => {
      expect(policy.customer(makeUser(Role.Customer))).toBe(true);
      expect(policy.customer(makeUser(Role.Agent))).toBe(false);
      expect(policy.customer(null)).toBe(false);

      expect(policy.agent(makeUser(Role.Agent))).toBe(true);
      expect(policy.agent(makeUser(Role.Customer))).toBe(false);

      expect(policy.support(makeUser(Role.Support))).toBe(true);
      expect(policy.support(makeUser(Role.Admin))).toBe(false);

      expect(policy.admin(makeUser(Role.Admin))).toBe(true);
      expect(policy.admin(makeUser(Role.Support))).toBe(false);
    });

    it('enforces combined-role checks and hasAnyRole', () => {
      expect(policy.customerOrAgent(makeUser(Role.Customer))).toBe(true);
      expect(policy.customerOrAgent(makeUser(Role.Agent))).toBe(true);
      expect(policy.customerOrAgent(makeUser(Role.Admin))).toBe(false);
      expect(policy.customerOrAgent(null)).toBe(false);

      expect(policy.supportOrAdmin(makeUser(Role.Support))).toBe(true);
      expect(policy.supportOrAdmin(makeUser(Role.Admin))).toBe(true);
      expect(policy.supportOrAdmin(makeUser(Role.Customer))).toBe(false);

      expect(
        policy.hasAnyRole(makeUser(Role.Agent), [Role.Agent, Role.Admin]),
      ).toBe(true);
      expect(
        policy.hasAnyRole(makeUser(Role.Support), [Role.Agent, Role.Admin]),
      ).toBe(false);
      expect(policy.hasAnyRole(null, [Role.Customer])).toBe(false);
    });
  });

  describe('auth.config', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('throws when JWT_SECRET is missing, blank, shorter than 32 chars, or uses the .env.example placeholder in production', () => {
      delete process.env.JWT_SECRET;
      expect(() => buildAuthenticationOptions()).toThrow(/JWT_SECRET/);

      process.env.JWT_SECRET = '   ';
      expect(() => buildAuthenticationOptions()).toThrow(/JWT_SECRET/);

      process.env.JWT_SECRET = 'too-short-secret-under-32';
      expect(() => buildAuthenticationOptions()).toThrow(/32 characters/);

      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'Pxb2V3eB2gyRBwyF1h4+2FExMmFxtDo4mExkZnsR+Xc=';
      expect(() => buildAuthenticationOptions()).toThrow(/placeholder/);
    });

    it('builds accessToken options from env with defaults', () => {
      process.env.JWT_SECRET = 'super-secret-key-at-least-32-characters';
      delete process.env.JWT_ISSUER;
      delete process.env.JWT_AUDIENCE;
      delete process.env.JWT_ACCESS_TTL;

      expect(buildAuthenticationOptions()).toEqual({
        accessToken: {
          key: 'super-secret-key-at-least-32-characters',
          issuer: 'paylink-api',
          audience: 'paylink-http-client',
          ttl: '15m',
        },
        refreshToken: false,
      });

      process.env.JWT_ISSUER = 'custom-iss';
      process.env.JWT_AUDIENCE = 'custom-aud';
      process.env.JWT_ACCESS_TTL = '1h';

      expect(buildAuthenticationOptions()).toEqual({
        accessToken: {
          key: 'super-secret-key-at-least-32-characters',
          issuer: 'custom-iss',
          audience: 'custom-aud',
          ttl: '1h',
        },
        refreshToken: false,
      });
    });

    it('extracts HTTP user only for http contexts', () => {
      const nonHttpCtx = {
        getType: () => 'rpc',
      } as unknown as ExecutionContext;
      expect(getHttpUser(nonHttpCtx)).toBeNull();

      const user: AuthenticatedUser = { userId: 'u-1', role: Role.Customer };
      const httpWithUser = {
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({ user }),
        }),
      } as unknown as ExecutionContext;
      expect(getHttpUser(httpWithUser)).toEqual(user);

      const httpWithoutUser = {
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({}),
        }),
      } as unknown as ExecutionContext;
      expect(getHttpUser(httpWithoutUser)).toBeNull();
    });
  });

  describe('JwtAuthProvider', () => {
    it('registers itself on construction and ignores non-http contexts', async () => {
      const registerProvider = vi.fn();
      const registry = { registerProvider } as unknown as AuthenticationRegistry;

      const provider = new TestJwtAuthProvider(registry);
      expect(registerProvider).toHaveBeenCalledWith(provider);

      const nonHttpCtx = {
        getType: () => 'ws',
      } as unknown as ExecutionContext;
      await expect(provider.authenticate(nonHttpCtx)).resolves.toBeNull();
    });

    it('validates JWT claims into AuthenticatedUser or returns null when invalid', () => {
      const registry = {
        registerProvider: vi.fn(),
      } as unknown as AuthenticationRegistry;
      const provider = new TestJwtAuthProvider(registry);

      expect(
        provider.runValidate({
          sub: 'user-123',
          role: Role.Agent,
          email: 'agent@example.com',
          phoneNumber: '+201001234567',
        }),
      ).toEqual({
        userId: 'user-123',
        role: Role.Agent,
        email: 'agent@example.com',
        phoneNumber: '+201001234567',
      });

      expect(
        provider.runValidate({
          sub: '   ',
          role: Role.Customer,
        }),
      ).toBeNull();

      expect(
        provider.runValidate({
          sub: 'user-123',
          role: 'SuperAdmin',
        }),
      ).toBeNull();
    });

    it('revalidates live DB actor state: returns null for deleted user, updates live role, blocks staff, and allows blocked Customer read-only auth', async () => {
      const registry = { registerProvider: vi.fn() } as unknown as AuthenticationRegistry;
      const findById = vi.fn();
      const provider = new TestJwtAuthProvider(registry, { findById } as never);

      const superAuth = vi
        .spyOn(
          Object.getPrototypeOf(JwtAuthProvider.prototype),
          'authenticate',
        );

      const ctx = { getType: () => 'http' } as unknown as ExecutionContext;

      // 1. Deleted user -> null (triggers 401)
      superAuth.mockResolvedValueOnce({
        user: { userId: 'u-del', role: Role.Admin },
        session: { sub: 'u-del', role: Role.Admin },
      });
      findById.mockResolvedValueOnce(null);
      await expect(provider.authenticate(ctx)).resolves.toBeNull();

      // 2. Live role demotion updates AuthenticatedUser role
      superAuth.mockResolvedValueOnce({
        user: { userId: 'u-demote', role: Role.Admin },
        session: { sub: 'u-demote', role: Role.Admin },
      });
      findById.mockResolvedValueOnce({
        userId: 'u-demote',
        role: Role.Customer,
        email: 'demoted@paylink.eg',
        phoneNumber: '+201000000001',
        isBlocked: false,
        blockedUntil: null,
      });
      const demoted = await provider.authenticate(ctx);
      expect(demoted?.user.role).toBe(Role.Customer);

      // 3. Blocked Admin / Support -> throws ForbiddenException (403)
      superAuth.mockResolvedValueOnce({
        user: { userId: 'u-staff', role: Role.Support },
        session: { sub: 'u-staff', role: Role.Support },
      });
      findById.mockResolvedValueOnce({
        userId: 'u-staff',
        role: Role.Support,
        email: 'staff@paylink.eg',
        phoneNumber: '+201000000002',
        isBlocked: true,
        blockedUntil: null,
      });
      await expect(provider.authenticate(ctx)).rejects.toThrow(
        /Staff account is blocked/,
      );

      // 4. Blocked Customer -> still authenticates for US-21a read-only profile/balance/history
      superAuth.mockResolvedValueOnce({
        user: { userId: 'u-cust', role: Role.Customer },
        session: { sub: 'u-cust', role: Role.Customer },
      });
      findById.mockResolvedValueOnce({
        userId: 'u-cust',
        role: Role.Customer,
        email: 'cust@paylink.eg',
        phoneNumber: '+201000000003',
        isBlocked: true,
        blockedUntil: null,
      });
      const blockedCust = await provider.authenticate(ctx);
      expect(blockedCust?.user.userId).toBe('u-cust');
      expect(blockedCust?.user.role).toBe(Role.Customer);

      superAuth.mockRestore();
    });
  });
});
