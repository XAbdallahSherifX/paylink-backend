import type { ExecutionContext } from '@nestjs/common';
import type {
  AuthenticationModuleOptions,
  Duration,
} from '@nestjs/authentication';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';

const MIN_JWT_SECRET_LENGTH = 32;
const KNOWN_EXAMPLE_JWT_SECRET =
  'Pxb2V3eB2gyRBwyF1h4+2FExMmFxtDo4mExkZnsR+Xc=';

export function buildAuthenticationOptions(): AuthenticationModuleOptions {
  const rawSecret = process.env.JWT_SECRET?.trim();
  const key = rawSecret;

  if (!key || key.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      'Missing or weak environment variable JWT_SECRET (must be at least 32 characters for HS256).',
    );
  }

  if (
    process.env.NODE_ENV === 'production' &&
    key === KNOWN_EXAMPLE_JWT_SECRET
  ) {
    throw new Error(
      'JWT_SECRET must not use the committed .env.example placeholder in production.',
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
