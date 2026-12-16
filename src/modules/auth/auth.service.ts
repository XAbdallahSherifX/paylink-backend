import { TokenService } from '@nestjs/authentication';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import argon2 from 'argon2';
import { isRole } from '../../common/enums/role.enum.js';
import type {
  User,
  UserRole,
  VerificationLevel,
} from '../../database/schema/index.js';
import { UserRepository } from '../accounts-wallet/repositories/user.repository.js';
import { getEffectiveAccountBlockState } from '../accounts-wallet/utils/account-block.util.js';
import { isEgyptianMobileIdentifier, type LoginDto } from './dto/login.dto.js';

export const INVALID_CREDENTIALS_MESSAGE = 'Invalid credentials';

/**
 * Precomputed valid Argon2id PHC hash verified when a login identifier is not
 * found, equalizing response timing so callers cannot enumerate valid accounts.
 */
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$mYZVgYX3G25IJy2sMg4kEA$P8suvkCzCKV4nh2D3UkCdNhMVUAd2HKtzWY5lom4JNY';

export interface UserProfile {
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

export interface LoginResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user: UserProfile;
}

export function toUserProfile(
  user: User,
  now: Date = new Date(),
): UserProfile {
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

@Injectable()
export class AuthService {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly tokenService: TokenService,
  ) {}

  async login(dto: LoginDto, now: Date = new Date()): Promise<LoginResult> {
    const normalizedIdentifier = dto.identifier.trim();
    const user = isEgyptianMobileIdentifier(normalizedIdentifier)
      ? await this.userRepository.findByPhoneNumber(normalizedIdentifier)
      : await this.userRepository.findByEmail(
          normalizedIdentifier.toLowerCase(),
        );

    const hashToVerify = user?.passwordHash ?? DUMMY_PASSWORD_HASH;
    const isPasswordValid = await this.verifyPassword(
      hashToVerify,
      dto.password,
    );

    if (!user || !isPasswordValid || !isRole(user.role)) {
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }

    const issued = await this.tokenService.issue(user.userId, {
      claims: {
        role: user.role,
        email: user.email,
        phoneNumber: user.phoneNumber,
      },
      method: 'password',
    });

    return {
      accessToken: issued.accessToken,
      tokenType: 'Bearer',
      expiresIn: issued.expiresIn,
      user: toUserProfile(user, now),
    };
  }

  async getProfile(
    userId: string,
    now: Date = new Date(),
  ): Promise<UserProfile> {
    const user = await this.userRepository.findById(userId);
    if (!user) {
      throw new UnauthorizedException('User account not found');
    }

    return toUserProfile(user, now);
  }

  private async verifyPassword(
    storedHash: string,
    plainPassword: string,
  ): Promise<boolean> {
    try {
      return await argon2.verify(storedHash, plainPassword);
    } catch {
      return false;
    }
  }
}
