import pg from "pg";

/*
 * Browser tests record to their own database, recreated empty each run:
 * `arena_e2e` on the server named by E2E_ADMIN_URL (the local test admin URL).
 * The arena server migrates it on start. Never touches the main database.
 */
const admin = process.env.E2E_ADMIN_URL;
if (!admin) {
  console.log("e2e-db: no E2E_ADMIN_URL; browser tests run without persistence");
  process.exit(0);
}
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(admin).hostname)) throw new Error("E2E databases must be local and disposable");
const c = new pg.Client({ connectionString: admin });
await c.connect();
await c.query("DROP DATABASE IF EXISTS arena_e2e WITH (FORCE)");
await c.query("CREATE DATABASE arena_e2e");
await c.end();
console.log("e2e-db: arena_e2e recreated");
