import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { asc, eq, inArray, or, sql } from 'drizzle-orm';
import type {
  DbExecutor,
  DrizzleDb,
  DrizzleTx,
} from '../../../database/db.types.js';
import { users, type NewUser, type User } from '../../../database/schema/index.js';

@Injectable()
export class UserRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findById(userId: string, tx?: DbExecutor): Promise<User | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(users)
      .where(eq(users.userId, userId))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Acquires a pessimistic row-level lock (`SELECT ... FOR NO KEY UPDATE`) on a user row.
   *
   * Safety & concurrency rationale:
   * - Account state mutations only modify non-key columns (`verification_level`,
   *   `is_blocked`, `blocked_until`) and never delete user rows or update primary/unique keys.
   * - `FOR NO KEY UPDATE` still mutually excludes concurrent `FOR NO KEY UPDATE`,
   *   `FOR UPDATE`, and `FOR SHARE` locks, preserving strict serialization of user
   *   state changes and top-up actor checks.
   * - Unlike `FOR UPDATE`, `FOR NO KEY UPDATE` does NOT conflict with `FOR KEY SHARE`
   *   acquired by PostgreSQL foreign-key validation (e.g., `audit_logs.actor_id -> users.user_id`),
   *   preventing `users -> wallets` vs `wallets -> audit_logs -> users(FK KEY SHARE)` lock-inversion deadlocks.
   *
   * Must be called inside an active database transaction (`tx`).
   */
  async findForUpdate(userId: string, tx: DrizzleTx): Promise<User | null> {
    if (!tx) {
      throw new Error(
        'UserRepository.findForUpdate requires an active database transaction',
      );
    }
    const rows = await tx
      .select()
      .from(users)
      .where(eq(users.userId, userId))
      .for('no key update');
    return rows[0] ?? null;
  }

  /**
   * Acquires pessimistic row-level locks on multiple user rows in deterministic
   * ascending `user_id` order (`ORDER BY user_id ASC FOR NO KEY UPDATE`) to prevent
   * multi-user lock-ordering deadlocks and avoid `FOR KEY SHARE` foreign-key conflicts
   * with `audit_logs` inserts while serializing concurrent non-key state changes.
   * Must be called inside an active database transaction (`tx`).
   */
  async findManyForUpdate(
    userIds: readonly string[],
    tx: DrizzleTx,
  ): Promise<User[]> {
    if (!tx) {
      throw new Error(
        'UserRepository.findManyForUpdate requires an active database transaction',
      );
    }
    const uniqueSortedIds = [...new Set(userIds)].sort();
    if (uniqueSortedIds.length === 0) {
      return [];
    }

    return tx
      .select()
      .from(users)
      .where(inArray(users.userId, uniqueSortedIds))
      .orderBy(asc(users.userId))
      .for('no key update');
  }

  async findByEmail(email: string, tx?: DbExecutor): Promise<User | null> {
    const executor = tx ?? this.db;
    const normalizedEmail = email.trim().toLowerCase();
    const rows = await executor
      .select()
      .from(users)
      .where(eq(sql`lower(${users.email})`, normalizedEmail))
      .limit(1);
    return rows[0] ?? null;
  }

  async findByPhoneNumber(
    phoneNumber: string,
    tx?: DbExecutor,
  ): Promise<User | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(users)
      .where(eq(users.phoneNumber, phoneNumber.trim()))
      .limit(1);
    return rows[0] ?? null;
  }

  async findByEmailOrPhone(
    email: string,
    phoneNumber: string,
    tx?: DbExecutor,
  ): Promise<User | null> {
    const executor = tx ?? this.db;
    const normalizedEmail = email.trim().toLowerCase();
    const normalizedPhone = phoneNumber.trim();
    const rows = await executor
      .select()
      .from(users)
      .where(
        or(
          eq(sql`lower(${users.email})`, normalizedEmail),
          eq(users.phoneNumber, normalizedPhone),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async save(user: NewUser, tx?: DbExecutor): Promise<User> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(users)
      .values(user)
      .onConflictDoUpdate({
        target: users.userId,
        set: {
          fullName: user.fullName,
          phoneNumber: user.phoneNumber,
          email: user.email,
          passwordHash: user.passwordHash,
          role: user.role,
          verificationLevel: user.verificationLevel,
          isBlocked: user.isBlocked,
          blockedUntil: user.blockedUntil,
        },
      })
      .returning();
    return saved;
  }
}
