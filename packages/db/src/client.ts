import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import * as schema from "./schema";

export type ArenaDb = NodePgDatabase<typeof schema>;

export interface DbHandle {
  db: ArenaDb;
  pool: pg.Pool;
  close(): Promise<void>;
}

export function connect(url: string): DbHandle {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
}

export const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../migrations");

export async function runMigrations(db: ArenaDb): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
}
