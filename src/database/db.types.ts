import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from './schema/index.js';

export type DatabaseSchema = typeof schema;
export type DrizzleDb = NodePgDatabase<DatabaseSchema>;
export type DrizzleTx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
export type DbExecutor = DrizzleDb | DrizzleTx;
