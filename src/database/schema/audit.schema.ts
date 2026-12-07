import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './accounts-wallet.schema.js';
import type { AuditActionType } from './enums.js';

export const auditLogs = pgTable(
  'audit_logs',
  {
    auditId: uuid('audit_id').defaultRandom().primaryKey(),
    actorId: uuid('actor_id').references(() => users.userId, {
      onDelete: 'set null',
    }),
    actorRole: varchar('actor_role', { length: 50 }).notNull(),
    actionType: varchar('action_type', { length: 100 })
      .$type<AuditActionType>()
      .notNull(),
    targetEntity: varchar('target_entity', { length: 100 }).notNull(),
    targetId: uuid('target_id'),
    reason: text('reason'),
    oldValue: jsonb('old_value').$type<Record<string, unknown> | null>(),
    newValue: jsonb('new_value').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('audit_logs_target_created_idx').on(
      t.targetEntity,
      t.targetId,
      t.createdAt,
    ),
    index('audit_logs_actor_created_idx').on(t.actorId, t.createdAt),
  ],
);

export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;
