import { randomBytes } from "node:crypto";
import pg from "pg";
import { connect, runMigrations, type DbHandle } from "./client";

/** Create a throwaway, migrated database; `drop()` removes it. */
function adminUrlFromEnv(): string {
  const url = process.env.TEST_DATABASE_ADMIN_URL;
  if (!url) throw new Error("TEST_DATABASE_ADMIN_URL is not set (see .env.example)");
  return url;
}

export async function createTestDatabase(adminUrl = adminUrlFromEnv()): Promise<
  DbHandle & { url: string; drop(): Promise<void> }
> {
  const destination = new URL(adminUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(destination.hostname)) throw new Error("Test databases must use a disposable local PostgreSQL server");
  const name = `arena_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const handle = connect(url.toString());
  await runMigrations(handle.db);
  return {
    ...handle,
    url: url.toString(),
    async drop() {
      await handle.close();
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

/** True when TEST_DATABASE_ADMIN_URL is set and its server is reachable. */
export async function testDatabaseAvailable(adminUrl = process.env.TEST_DATABASE_ADMIN_URL): Promise<boolean> {
  if (!adminUrl) return false;
  const c = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 1500 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}
