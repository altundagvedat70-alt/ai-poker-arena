import { readFileSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

/*
 * Browser verification of the M3 spectator app against a real arena server
 * and a production build of the web app. Uses the installed Google Chrome
 * (no browser download). Live (billable) runs are disabled for the arena
 * under test: ARENA_DISABLE_LIVE=1, so no test can start paid inference.
 */

const ARENA_PORT = 4110;

// Persistence for browser tests: a throwaway `arena_e2e` database on the local test server (from .env).
let adminUrl: string | undefined = process.env.TEST_DATABASE_ADMIN_URL;
try {
  adminUrl ??= /^TEST_DATABASE_ADMIN_URL=(.+)$/m.exec(readFileSync(".env", "utf8"))?.[1]?.trim();
} catch {
  // Keep an explicitly supplied disposable database URL.
}
if (adminUrl && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(adminUrl).hostname)) throw new Error("Browser tests require a local disposable PostgreSQL server");
const e2eDbUrl = adminUrl ? Object.assign(new URL(adminUrl), { pathname: "/arena_e2e" }).toString() : undefined;
const WEB_PORT = 3010;

export default defineConfig({
  testDir: "e2e",
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    channel: "chrome",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
  },
  projects: [{ name: "chrome", use: { ...devices["Desktop Chrome"], channel: "chrome", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 } }],
  webServer: {
    command: "node --import tsx packages/db/src/e2e-db-cli.ts && node --import tsx scripts/dev.ts --prod",
    url: `http://127.0.0.1:${WEB_PORT}`,
    timeout: 240_000,
    reuseExistingServer: false,
    env: {
      ARENA_PORT: String(ARENA_PORT),
      WEB_PORT: String(WEB_PORT),
      ARENA_DISABLE_LIVE: "1",
      ARENA_PACE_THINK_MS: "150",
      ARENA_PACE_INTERHAND_MS: "900",
      ARENA_PRACTICE_LATENCY_MS: "40",
      ARENA_HUMAN_ACTION_MS: "15000",
      ARENA_TABLE_KEY: "e2e",
      ARENA_CATALOG_CHECK: "off",
      ...(adminUrl && e2eDbUrl ? { E2E_ADMIN_URL: adminUrl, DATABASE_URL: e2eDbUrl } : { ARENA_PERSISTENCE: "off" }),
    },
  },
});

export const ARENA_URL = `http://127.0.0.1:${ARENA_PORT}`;
