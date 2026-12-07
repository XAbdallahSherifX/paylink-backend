import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { eq, or, sql } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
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
