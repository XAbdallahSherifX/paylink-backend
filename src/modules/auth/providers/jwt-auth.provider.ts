import {
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import {
  AuthenticationRegistry,
  type AuthenticationResult,
  JwtBearerProvider,
  type JwtClaims,
} from '@nestjs/authentication';
import { isRole, Role } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { isAccountBlocked } from '../../accounts-wallet/utils/account-block.util.js';

@Injectable()
export class JwtAuthProvider extends JwtBearerProvider<AuthenticatedUser> {
  constructor(
    registry: AuthenticationRegistry,
    @Optional() private readonly userRepository?: UserRepository,
  ) {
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

    const result = await super.authenticate(context);
    if (!result || !this.userRepository) {
      return result;
    }

    const liveUser = await this.userRepository.findById(result.user.userId);
    if (!liveUser || !isRole(liveUser.role)) {
      return null;
    }

    if (
      (liveUser.role === Role.Admin || liveUser.role === Role.Support) &&
      isAccountBlocked(liveUser)
    ) {
      throw new ForbiddenException('Staff account is blocked');
    }

    return {
      ...result,
      user: {
        userId: liveUser.userId,
        role: liveUser.role,
        email: liveUser.email,
        phoneNumber: liveUser.phoneNumber,
      },
    };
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
