import { InjectDrizzle } from '@nestjs/drizzle';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import argon2 from 'argon2';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { User } from '../../../database/schema/index.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import {
  toSanitizedUserProfile,
  type BlockStatusUserResponseDto,
  type RegisterUserDto,
  type RegisterUserResponseDto,
  type VerifyUserResponseDto,
} from '../dto/user.dto.js';
import { AccountBlockedException } from '../exceptions/accounts-wallet.exceptions.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WalletRepository } from '../repositories/wallet.repository.js';
import {
  getAccountBlockStatus,
  isAccountBlocked,
  isManuallyBlocked,
  isVelocityBlocked,
} from '../utils/account-block.util.js';
import { AccountLimitsService } from '../utils/account-limits.util.js';

const PG_UNIQUE_VIOLATION_CODE = '23505';
const USER_UNIQUE_CONSTRAINTS = new Set([
  'users_email_lower_uidx',
  'users_email_unique',
  'users_phone_number_unique',
]);
const REGISTRATION_AUDIT_REASON = 'Customer account registration';

function isPgUniqueViolation(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;

  while (
    current !== null &&
    typeof current === 'object' &&
    !visited.has(current) &&
    depth < 6
  ) {
    visited.add(current);
    const candidate = current as {
      code?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };

    if (candidate.code === PG_UNIQUE_VIOLATION_CODE) {
      if (typeof candidate.constraint === 'string') {
        return USER_UNIQUE_CONSTRAINTS.has(candidate.constraint);
      }
      return true;
    }

    current = candidate.cause;
    depth += 1;
  }

  return false;
}

@Injectable()
export class UsersService {
  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly userRepository: UserRepository,
    private readonly walletRepository: WalletRepository,
    private readonly accountLimitsService: AccountLimitsService,
    private readonly auditService: AuditService,
  ) {}

  async register(dto: RegisterUserDto): Promise<RegisterUserResponseDto> {
    const fullName = dto.fullName.trim();
    const email = dto.email.trim().toLowerCase();
    const phoneNumber = dto.phoneNumber.trim();

    // Perform Argon2id password hashing outside the DB transaction so connections are not held during CPU work.
    const passwordHash = await argon2.hash(dto.password, {
      type: argon2.argon2id,
    });

    try {
      return await this.db.transaction(async (tx) => {
        const existingUser = await this.userRepository.findByEmailOrPhone(
          email,
          phoneNumber,
          tx,
        );
        if (existingUser) {
          throw new ConflictException(
            'An account with this email or phone number already exists',
          );
        }

        const createdUser = await this.userRepository.save(
          {
            fullName,
            phoneNumber,
            email,
            passwordHash,
            role: Role.Customer,
            verificationLevel: 'Basic',
            isBlocked: false,
            blockedUntil: null,
          },
          tx,
        );

        const createdWallet = await this.walletRepository.save(
          {
            userId: createdUser.userId,
            currency: 'EGP',
            availableBalance: '0.00',
            heldBalance: '0.00',
          },
          tx,
        );

        const dailyPaymentLimit =
          this.accountLimitsService.getDailyPaymentLimitForUser(createdUser);

        await this.auditService.logAction(
          {
            actorRole: AUDIT_ACTOR_ROLES.Customer,
            actorId: createdUser.userId,
            actionType: AUDIT_ACTION_TYPES.AccountCreation,
            targetEntity: AUDIT_TARGET_ENTITIES.User,
            targetId: createdUser.userId,
            reason: REGISTRATION_AUDIT_REASON,
            oldValue: null,
            newValue: {
              userId: createdUser.userId,
              fullName: createdUser.fullName,
              email: createdUser.email,
              phoneNumber: createdUser.phoneNumber,
              role: createdUser.role,
              verificationLevel: createdUser.verificationLevel,
              isBlocked: createdUser.isBlocked,
              blockedUntil: null,
              walletId: createdWallet.walletId,
              currency: createdWallet.currency,
              dailyPaymentLimit,
            },
          },
          tx,
        );

        return {
          user: toSanitizedUserProfile(createdUser),
          wallet: {
            walletId: createdWallet.walletId,
            currency: createdWallet.currency,
            availableBalance: createdWallet.availableBalance,
            heldBalance: createdWallet.heldBalance,
          },
          dailyPaymentLimit,
        };
      });
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException(
          'An account with this email or phone number already exists',
        );
      }
      throw error;
    }
  }

  async upgradeToVerified(
    adminId: string,
    targetUserId: string,
    reason: string,
    now: Date = new Date(),
  ): Promise<VerifyUserResponseDto> {
    const normalizedReason = this.assertNormalizedReason(reason);

    return this.db.transaction(async (tx) => {
      const lockedUsers = await this.userRepository.findManyForUpdate(
        [adminId, targetUserId],
        tx,
      );
      const usersById = new Map(lockedUsers.map((user) => [user.userId, user]));

      const actor = this.assertLivePrivilegedActor(
        usersById.get(adminId),
        Role.Admin,
        now,
      );

      const target = usersById.get(targetUserId);
      if (!target) {
        throw new NotFoundException('Target user account not found');
      }

      if (target.role !== Role.Customer) {
        throw new ConflictException(
          'Only Customer accounts can be upgraded to Verified',
        );
      }

      if (isAccountBlocked(target, now)) {
        throw new ConflictException('Cannot verify a blocked customer account');
      }

      if (target.verificationLevel !== 'Basic') {
        throw new ConflictException('Customer account is already Verified');
      }

      const oldDailyPaymentLimit =
        this.accountLimitsService.getDailyPaymentLimitForUser(target);

      const updatedUser = await this.userRepository.save(
        {
          ...target,
          verificationLevel: 'Verified',
        },
        tx,
      );

      const newDailyPaymentLimit =
        this.accountLimitsService.getDailyPaymentLimitForUser(updatedUser);

      await this.auditService.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.Admin,
          actorId: actor.userId,
          actionType: AUDIT_ACTION_TYPES.VerificationUpgrade,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: updatedUser.userId,
          reason: normalizedReason,
          oldValue: {
            verificationLevel: target.verificationLevel,
            dailyPaymentLimit: oldDailyPaymentLimit,
          },
          newValue: {
            verificationLevel: updatedUser.verificationLevel,
            dailyPaymentLimit: newDailyPaymentLimit,
          },
        },
        tx,
      );

      return {
        user: toSanitizedUserProfile(updatedUser, now),
        dailyPaymentLimit: newDailyPaymentLimit,
      };
    });
  }

  async blockAccount(
    supportId: string,
    targetUserId: string,
    reason: string,
    now: Date = new Date(),
  ): Promise<BlockStatusUserResponseDto> {
    const normalizedReason = this.assertNormalizedReason(reason);

    return this.db.transaction(async (tx) => {
      const lockedUsers = await this.userRepository.findManyForUpdate(
        [supportId, targetUserId],
        tx,
      );
      const usersById = new Map(lockedUsers.map((user) => [user.userId, user]));

      const actor = this.assertLivePrivilegedActor(
        usersById.get(supportId),
        Role.Support,
        now,
      );

      const target = usersById.get(targetUserId);
      if (!target) {
        throw new NotFoundException('Target user account not found');
      }

      if (target.role !== Role.Customer && target.role !== Role.Agent) {
        throw new ForbiddenException(
          'Support can only block Customer and Agent accounts',
        );
      }

      if (isManuallyBlocked(target)) {
        throw new ConflictException('Account is already manually blocked');
      }

      const previousBlockStatus = getAccountBlockStatus(target, now);
      const escalatedFromVelocityBlock = isVelocityBlocked(target, now);

      const updatedUser = await this.userRepository.save(
        {
          ...target,
          isBlocked: true,
          blockedUntil: null,
        },
        tx,
      );

      await this.auditService.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.Support,
          actorId: actor.userId,
          actionType: AUDIT_ACTION_TYPES.AccountBlock,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: updatedUser.userId,
          reason: normalizedReason,
          oldValue: {
            isBlocked: target.isBlocked,
            blockedUntil: target.blockedUntil
              ? target.blockedUntil.toISOString()
              : null,
            blockStatus: previousBlockStatus,
          },
          newValue: {
            isBlocked: true,
            blockedUntil: null,
            blockStatus: 'ManuallyBlocked',
            escalatedFromVelocityBlock,
          },
        },
        tx,
      );

      return {
        user: toSanitizedUserProfile(updatedUser, now),
      };
    });
  }

  async unblockAccount(
    supportId: string,
    targetUserId: string,
    reason: string,
    now: Date = new Date(),
  ): Promise<BlockStatusUserResponseDto> {
    const normalizedReason = this.assertNormalizedReason(reason);

    return this.db.transaction(async (tx) => {
      const lockedUsers = await this.userRepository.findManyForUpdate(
        [supportId, targetUserId],
        tx,
      );
      const usersById = new Map(lockedUsers.map((user) => [user.userId, user]));

      const actor = this.assertLivePrivilegedActor(
        usersById.get(supportId),
        Role.Support,
        now,
      );

      const target = usersById.get(targetUserId);
      if (!target) {
        throw new NotFoundException('Target user account not found');
      }

      if (target.role !== Role.Customer && target.role !== Role.Agent) {
        throw new ForbiddenException(
          'Support can only unblock Customer and Agent accounts',
        );
      }

      if (!isAccountBlocked(target, now)) {
        throw new ConflictException('Account is not currently blocked');
      }

      const previousBlockStatus = getAccountBlockStatus(target, now);

      const updatedUser = await this.userRepository.save(
        {
          ...target,
          isBlocked: false,
          blockedUntil: null,
        },
        tx,
      );

      await this.auditService.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.Support,
          actorId: actor.userId,
          actionType: AUDIT_ACTION_TYPES.AccountUnblock,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: updatedUser.userId,
          reason: normalizedReason,
          oldValue: {
            isBlocked: target.isBlocked,
            blockedUntil: target.blockedUntil
              ? target.blockedUntil.toISOString()
              : null,
            blockStatus: previousBlockStatus,
          },
          newValue: {
            isBlocked: false,
            blockedUntil: null,
            blockStatus: 'Active',
          },
        },
        tx,
      );

      return {
        user: toSanitizedUserProfile(updatedUser, now),
      };
    });
  }

  private assertNormalizedReason(reason: string): string {
    const trimmed = reason.trim();
    if (trimmed.length === 0) {
      throw new BadRequestException('Reason must not be empty');
    }
    return trimmed;
  }

  private assertLivePrivilegedActor(
    actor: User | undefined,
    expectedRole: Role.Admin | Role.Support,
    now: Date,
  ): User {
    if (!actor) {
      throw new UnauthorizedException(
        'Authenticated user account no longer exists',
      );
    }

    if (actor.role !== expectedRole) {
      throw new ForbiddenException(
        `${expectedRole} role is required for this operation`,
      );
    }

    if (isAccountBlocked(actor, now)) {
      throw new AccountBlockedException(
        'Actor account is blocked and cannot perform this operation',
        {
          blockType: isManuallyBlocked(actor) ? 'Manual' : 'Velocity',
          blockedUntil: actor.blockedUntil,
        },
      );
    }

    return actor;
  }
}
