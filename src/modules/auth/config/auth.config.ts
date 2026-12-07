import type { ExecutionContext } from '@nestjs/common';
import type {
  AuthenticationModuleOptions,
  Duration,
} from '@nestjs/authentication';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';

export function buildAuthenticationOptions(): AuthenticationModuleOptions {
  const rawSecret = process.env.JWT_SECRET?.trim();
  const key = rawSecret;

  if (!key) {
    throw new Error(
      'Missing required environment variable JWT_SECRET (must be at least 32 characters for HS256).',
    );
  }

  const issuer = process.env.JWT_ISSUER?.trim() || 'paylink-api';
  const audience = process.env.JWT_AUDIENCE?.trim() || 'paylink-http-client';
  const ttl = (process.env.JWT_ACCESS_TTL?.trim() || '15m') as Duration;

  return {
    accessToken: {
      key,
      issuer,
      audience,
      ttl,
    },
    refreshToken: false,
  };
}

export function getHttpUser(
  context: ExecutionContext,
): AuthenticatedUser | null {
  if (context.getType() !== 'http') {
    return null;
  }


  const request = context
    .switchToHttp()
    .getRequest<Request & { user?: AuthenticatedUser | null }>();

  return request?.user ?? null;
}
