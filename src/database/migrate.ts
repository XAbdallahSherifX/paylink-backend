import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

export async function runMigrations(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    try {
      process.loadEnvFile?.();
    } catch {
      // Optional local .env file
    }
  }

  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is required to run migrations');
  }

  const migrationsFolder = path.resolve(import.meta.dirname, '../../drizzle');
  const pool = new pg.Pool({ connectionString });

  try {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder });
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  runMigrations()
    .then(() => {
      console.log('[PayLink Migrate] Database migrations are up to date.');
    })
    .catch((error) => {
      console.error('[PayLink Migrate] Migration failed:', error);
      process.exitCode = 1;
    });
}
