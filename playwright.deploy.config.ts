import { defineConfig, devices } from "@playwright/test";

/*
 * Verifies a running production-mode stack (owner access) in the Safari engine
 * (WebKit: iPhone and desktop Safari profiles). Point DEPLOY_BASE_URL at the stack; the owner
 * passphrase comes from DEPLOY_OWNER_PASSPHRASE. Practice games only.
 */
export default defineConfig({
  testDir: "e2e-deploy",
  timeout: 240_000,
  expect: { timeout: 30_000 },
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: process.env.DEPLOY_BASE_URL ?? "http://127.0.0.1:8090" },
  projects: [
    { name: "iphone-safari", testMatch: /\/safari\.spec\.ts$/, use: { ...devices["iPhone 15 Pro"] } },
    { name: "desktop-safari", testMatch: /desktop-safari\.spec\.ts$/, use: { ...devices["Desktop Safari"] } },
  ],
});
