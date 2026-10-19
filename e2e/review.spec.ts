/// <reference lib="dom" />
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ARENA_URL } from "../playwright.config";

/*
 * Owner review in the browser (dev stack: open mode, practice only). After a game
 * ends it is listed; its page shows every hole card, each decision's rationale and
 * reasoning, and per-player statistics. The game in progress is not reviewable.
 */

const SHOTS = join(import.meta.dirname, "../docs/screenshots");
test.describe.configure({ mode: "serial" });

async function run(page: import("@playwright/test").Page) {
  return ((await (await page.request.get(`${ARENA_URL}/api/state`)).json()) as { run: { runId: string; phase: string } | null }).run;
}

test("a finished practice game can be reviewed: all cards, every decision's reasoning, stats", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await expect.poll(async () => (await run(page))?.phase ?? "none", { timeout: 90_000 }).toMatch(/none|finished/);
  const before = (await run(page))?.runId ?? null;
  await page.getByTestId("start").click();
  await page.getByTestId("mode-practice").click();
  await page.getByTestId("practice-hands").fill("2");
  await page.getByTestId("start-practice").click();
  await expect.poll(async () => (await run(page))?.runId ?? null).not.toBe(before);
  const runId = (await run(page))!.runId;
  // In progress: refused.
  const live = await page.request.get(`/api/review/${runId}`, { headers: { "x-arena-operator": "1" } });
  expect(live.status()).toBe(409);
  await expect(page.getByTestId("phase")).toHaveText(/finished/, { timeout: 90_000 });

  await page.getByTestId("review-link").click();
  await expect(page).toHaveURL(/\/review$/);
  await page.getByTestId(`review-run-${runId}`).click();
  await expect(page).toHaveURL(new RegExp(`/review/${runId}$`));
  await expect(page.getByTestId("review-summary")).toContainText("2");
  await expect(page.getByTestId("review-stats").locator("tbody tr")).toHaveCount(6);
  // Every seat's two hole cards, whether shown down or not.
  for (let s = 0; s < 6; s++) await expect(page.getByTestId(`review-seat-1-${s}`).locator("[data-card]")).toHaveCount(2);
  const actions = page.getByTestId("review-hand-1").getByTestId("review-action");
  expect(await actions.count()).toBeGreaterThan(2);
  await expect(page.getByTestId("review-hand-1")).toContainText("Practice stand-in");
  await page.getByTestId("review-hand-1").getByText("Full reasoning").first().click();
  await expect(page.getByTestId("review-hand-1")).toContainText("no model was called");
  await page.screenshot({ path: join(SHOTS, "review-desktop.png"), fullPage: true });
});

test("mobile: the review page fits a phone without horizontal page scrolling", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: "dark" });
  const page = await context.newPage();
  await page.goto("/review");
  const first = page.locator("[data-testid^=review-run-]").first();
  await first.click();
  await expect(page.getByTestId("review-stats")).toBeVisible();
  // Measure the elements themselves (the page root clips overflow, so scrollWidth alone would not catch it).
  const layout = await page.evaluate(() => {
    const vw = window.innerWidth;
    const right = (sel: string) => Math.max(...[...document.querySelectorAll<HTMLElement>(sel)].map((e) => e.getBoundingClientRect().right));
    return { vw, doc: document.documentElement.scrollWidth, summary: right("[data-testid=review-summary]"), hands: right(".review-hand"), wrap: right(".review-table-wrap"), seats: right(".review-seat") };
  });
  expect(layout.doc).toBeLessThanOrEqual(layout.vw);
  for (const k of ["summary", "hands", "wrap", "seats"] as const) expect(layout[k], k).toBeLessThanOrEqual(layout.vw);
  await page.screenshot({ path: join(SHOTS, "review-mobile.png") });
  await context.close();
});
