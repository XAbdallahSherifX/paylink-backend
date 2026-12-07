import {
  AuthenticationRegistry,
  type JwtClaims,
} from '@nestjs/authentication';
import type { ExecutionContext } from '@nestjs/common';
import { vi } from 'vitest';
import { Role } from '../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface.js';
import {
  buildAuthenticationOptions,
  getHttpUser,
} from './config/auth.config.js';
import { RolePolicy } from './policies/role.policy.js';
import { JwtAuthProvider } from './providers/jwt-auth.provider.js';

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

    it('throws when JWT_SECRET is missing or blank', () => {
      delete process.env.JWT_SECRET;
      expect(() => buildAuthenticationOptions()).toThrow(/JWT_SECRET/);

      process.env.JWT_SECRET = '   ';
      expect(() => buildAuthenticationOptions()).toThrow(/JWT_SECRET/);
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
  });
});
