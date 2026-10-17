import { defineConfig } from "vitest/config";

// Local settings (database URLs) live in .env, which is never committed.
try {
  process.loadEnvFile(".env");
} catch {
  // No .env: database tests skip themselves.
}

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "apps/*/test/**/*.test.ts", "packages/*/test/**/*.test.ts", "tools/*/test/**/*.test.ts"],
    testTimeout: 60_000,
    setupFiles: ["apps/arena/test/setup.ts"],
  },
});
