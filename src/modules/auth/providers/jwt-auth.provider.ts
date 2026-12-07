import { type ExecutionContext, Injectable } from '@nestjs/common';
import {
  AuthenticationRegistry,
  type AuthenticationResult,
  JwtBearerProvider,
  type JwtClaims,
} from '@nestjs/authentication';
import { isRole } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';

@Injectable()
export class JwtAuthProvider extends JwtBearerProvider<AuthenticatedUser> {
  constructor(registry: AuthenticationRegistry) {
    super({
      realm: process.env.JWT_REALM?.trim() || 'paylink',
    });
    registry.registerProvider(this);
  }

  override async authenticate(
    context: ExecutionContext,
  ): Promise<AuthenticationResult<AuthenticatedUser, JwtClaims> | null> {
    if (context.getType() !== 'http') {
      return null;
    }

    return super.authenticate(context);
  }

  protected validate(claims: JwtClaims): AuthenticatedUser | null {
    const subject = claims.sub;
    if (typeof subject !== 'string' || subject.trim().length === 0) {
      return null;
    }

    if (!isRole(claims.role)) {
      return null;
    }

    return {
      userId: subject,
      role: claims.role,
      ...(typeof claims.email === 'string' && { email: claims.email }),
      ...(typeof claims.phoneNumber === 'string' && {
        phoneNumber: claims.phoneNumber,
      }),
    };
  }
}
