/// <reference lib="dom" />
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

/*
 * Mobile Safari (WebKit) against the owner-only production stack: login, take a
 * seat, betting controls, private cards, reconnection, leaving. Practice only.
 */

const PASS = process.env.DEPLOY_OWNER_PASSPHRASE ?? "";
const SHOTS = join(import.meta.dirname, "../docs/screenshots");

async function login(page: Page) {
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await page.getByTestId("owner-passphrase").fill(PASS);
  await page.getByTestId("owner-submit").click();
  await expect(page.getByTestId("account")).toContainText("Playing as", { timeout: 30_000 });
}

test.describe.configure({ mode: "serial" });

test("owner-only: everything redirects to login; a wrong passphrase is refused; the cookie is httpOnly", async ({ page, context }) => {
  expect(PASS.length).toBeGreaterThan(15);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await page.screenshot({ path: join(SHOTS, "deploy-safari-login.png") });
  await page.getByTestId("owner-passphrase").fill("not the passphrase");
  await page.getByTestId("owner-submit").click();
  // A wrong passphrase says how many tries are left before the 15-minute pause.
  await expect(page.getByTestId("owner-error")).toContainText(/Wrong passphrase\. \d attempts? left before a 15-minute pause\./);
  await login(page);
  const cookie = (await context.cookies()).find((c) => c.name === "arena_session");
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Strict" });
  expect(await page.evaluate(() => document.cookie)).not.toContain("arena_session");
  // Guest sign-up is closed in owner mode.
  const guest = await page.request.post("/api/auth/guest", { headers: { "x-arena-operator": "1", origin: new URL(page.url()).origin }, data: { displayName: "Intruder" } });
  expect(guest.status()).toBe(403);
});

test("play on an iPhone: start practice, take a seat, private cards, bet sizing, reconnect, leave", async ({ page }) => {
  const sockets: { close: () => Promise<void> }[] = [];
  await page.routeWebSocket(/\/live$/, (ws) => {
    ws.connectToServer();
    sockets.push({ close: () => ws.close({ code: 1006, reason: "network drop" }).catch(() => undefined) });
  });
  await login(page);
  await expect(page.getByTestId("connection")).toHaveText("Connected");

  // Start a free practice game (operator controls need the owner session).
  if (!(await page.getByTestId("start").isDisabled())) {
    await page.getByTestId("start").click();
    await page.getByTestId("mode-practice").click();
    await page.getByTestId("practice-hands").fill("60");
    await page.getByTestId("start-practice").click();
  }
  await expect(page.getByTestId("phase")).toHaveText("running");

  // Take a Seat.
  await page.getByTestId("take-seat").click();
  await page.getByTestId("pick-seat-0").click();
  await page.getByTestId("seat-confirm").click();
  await expect(page.getByTestId("player-status")).toContainText(/seat 1/);

  // My turn: private cards and the betting controls.
  await page.getByTestId("action-bar").waitFor({ timeout: 90_000 });
  await expect(page.locator("[data-testid=seat-cards-0] [data-card]")).toHaveCount(2);
  await expect(page.getByTestId("countdown")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByTestId("stage").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS, "deploy-safari-my-turn.png") });
  // The phone bar is compact: your seat and cards stay visible above it.
  const bar = (await page.getByTestId("action-bar").boundingBox())!;
  expect(bar.height).toBeLessThan(120);
  if (await page.getByTestId("act-size").isVisible()) {
    // Raise opens the sizing sheet; type an exact amount; the button shows the clamped legal size.
    await page.getByTestId("act-size").tap();
    await page.getByTestId("act-amount").fill("300");
    await expect(page.getByTestId("act-bet-mobile")).toContainText(/300|All-in/);
    await page.screenshot({ path: join(SHOTS, "deploy-safari-raise-sheet.png") });
    await page.getByTestId("act-size").tap();
  }
  await page.getByTestId("act-checkcall").tap();

  // A dropped connection (what Safari does when the screen sleeps): reconnect, seat restored.
  await sockets.at(-1)!.close();
  await expect(page.getByTestId("connection")).toHaveText(/Reconnecting|Connecting/, { timeout: 10_000 });
  await expect(page.getByTestId("connection")).toHaveText("Connected", { timeout: 30_000 });
  await expect(page.getByTestId("player-status")).toContainText("Playing seat 1");
  expect(sockets.length).toBeGreaterThanOrEqual(2);

  // Leave the table: confirm, auto check/fold until the hand settles, the AI returns.
  await page.getByTestId("leave-now").tap();
  await page.getByTestId("leave-confirm").tap();
  await expect(page.getByTestId("player-panel")).toBeHidden({ timeout: 90_000 });
  await page.getByTestId("stop").tap();
  await expect(page.getByTestId("phase")).toHaveText(/finished/, { timeout: 90_000 });
});

test("Models on an iPhone: choose the Frontier preset, see estimates, save, and restore Budget", async ({ page }) => {
  await login(page);
  await page.getByTestId("models").click();
  await expect(page.getByTestId("models-dialog")).toBeVisible();
  // Start from Budget (the lineup is stored server-side and may be left from an earlier run).
  await expect(page.getByTestId("seat-model-0")).toBeVisible();
  await page.getByTestId("preset-budget").click();
  if (await page.getByTestId("models-save").isEnabled()) await page.getByTestId("models-save").click();
  await expect(page.getByTestId("models-save")).toBeDisabled();
  await page.getByTestId("preset-frontier").click();
  await expect(page.getByTestId("seat-model-1")).toHaveValue("anthropic/claude-fable-5.1");
  await expect(page.getByTestId("lineup-estimate")).toContainText("per hand");
  const fits = await page.evaluate(() => {
    const d = document.querySelector<HTMLElement>("[data-testid=models-dialog]")!;
    return d.scrollWidth <= d.clientWidth && d.getBoundingClientRect().right <= window.innerWidth;
  });
  expect(fits).toBe(true);
  await page.screenshot({ path: join(SHOTS, "deploy-safari-models.png") });
  await page.getByTestId("models-save").click();
  await expect(page.getByText(/AI lineup saved/)).toBeVisible();
  // The dialog stays open after saving (seat checks need a saved lineup).
  await expect(page.getByTestId("models-save")).toBeDisabled();
  await page.getByTestId("preset-budget").click();
  await page.getByTestId("models-save").click();
  await expect(page.getByTestId("seat-model-0")).toHaveValue("openai/gpt-6-luna");
});

