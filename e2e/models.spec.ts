/// <reference lib="dom" />
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { ARENA_URL } from "../playwright.config";

/*
 * Configurable AI opponents in the browser: choose a preset or a model per
 * seat, see estimates, save (server-side), and play a practice game with the
 * frozen lineup. Live runs are disabled for the arena under test, and the
 * catalog check is off (no network dependence).
 */

const SHOTS = join(import.meta.dirname, "../docs/screenshots");

test.describe.configure({ mode: "serial" });

async function arenaRun(page: Page) {
  const res = await page.request.get(`${ARENA_URL}/api/state`);
  return ((await res.json()) as { run: { phase: string; roster: { modelId: string; label: string }[]; lineup?: { preset: string | null } } | null }).run;
}

async function waitForNoRun(page: Page) {
  await expect.poll(async () => (await arenaRun(page))?.phase ?? "none", { timeout: 90_000 }).toMatch(/none|finished/);
}

async function openModels(page: Page) {
  await page.getByTestId("models").click();
  await expect(page.getByTestId("models-dialog")).toBeVisible();
  await expect(page.getByTestId("lineup-seat-5")).toBeVisible();
}

test.afterAll(async ({ request }) => {
  // Leave the Budget preset for the other suites.
  await request.post("/api/lineup", { headers: { "x-arena-operator": "1", "content-type": "application/json", origin: "http://127.0.0.1:3010" }, data: { settings: (await (await request.get("/api/lineup", { headers: { "x-arena-operator": "1" } })).json()).presets[0].settings } });
});

test("choose a preset and a per-seat model; estimates update; the lineup is saved on the server", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await waitForNoRun(page);
  await openModels(page);
  await expect(page.getByTestId("preset-budget")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("seat-model-0")).toHaveValue("openai/gpt-6-luna");
  const budgetTypical = await page.getByTestId("lineup-estimate").textContent();

  await page.getByTestId("preset-frontier").click();
  await expect(page.getByTestId("seat-model-1")).toHaveValue("anthropic/claude-fable-5.1");
  await expect(page.getByTestId("seat-effort-1")).toHaveValue("low");
  await expect(page.getByTestId("lineup-estimate")).not.toHaveText(budgetTypical ?? "");
  await expect(page.getByTestId("lineup-estimate")).toContainText("Ready for live play");

  // Per seat: put GPT-6 Sol in seat 6 with medium effort and 1536 tokens.
  await page.getByTestId("seat-model-5").selectOption("openai/gpt-6-sol");
  await page.getByTestId("seat-effort-5").selectOption("medium");
  await page.getByTestId("seat-tokens-5").fill("1536");
  await expect(page.getByTestId("preset-frontier")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("seat-estimate-5")).toContainText("per decision");

  // Out-of-range settings are refused before saving.
  await page.getByTestId("lineup-timeout").fill("5");
  await expect(page.getByText("decision timeout must be 10 to 90 s")).toBeVisible();
  await expect(page.getByTestId("models-save")).toBeDisabled();
  await page.getByTestId("lineup-timeout").fill("60");
  await expect(page.getByTestId("models-save")).toBeEnabled();
  await page.screenshot({ path: join(SHOTS, "models-desktop.png") });
  await page.getByTestId("models-save").click();
  await expect(page.getByText("AI lineup saved.")).toBeVisible();

  // Stored server-side: a fresh page (and any browser) sees it.
  await page.reload();
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await openModels(page);
  await expect(page.getByTestId("seat-model-5")).toHaveValue("openai/gpt-6-sol");
  await expect(page.getByTestId("seat-effort-5")).toHaveValue("medium");
  await expect(page.getByTestId("seat-tokens-5")).toHaveValue("1536");
  await expect(page.getByTestId("lineup-timeout")).toHaveValue("60");

  // A free practice check of one seat: one mock decision through the real agent and validator.
  await page.getByTestId("seat-check-1").click();
  await expect(page.getByTestId("seat-check-result-1")).toContainText(/Legal action .* practice, no cost/);
  // The live check needs the typed phrase (and this arena has live disabled).
  await page.getByTestId("seat-livecheck-1").click();
  await expect(page.getByTestId("seat-livecheck-run-1")).toBeDisabled();
  await page.getByTestId("seat-livecheck-input-1").fill("RUN MODEL CHECK");
  await page.getByTestId("seat-livecheck-run-1").click();
  await expect(page.getByTestId("seat-check-result-1")).toContainText("OPENROUTER_API_KEY is not configured");
  await page.getByTestId("models-close").click();
});

test("the start dialog shows the lineup; the quote lists every seat's cost; a practice game plays the frozen lineup", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await waitForNoRun(page);
  await page.getByTestId("start").click();
  await expect(page.getByTestId("start-lineup")).toContainText("Custom");
  await expect(page.getByTestId("start-lineup")).toContainText("Claude Fable 5.1");
  await expect(page.getByTestId("start-lineup")).toContainText("GPT-6 Sol");
  await page.getByTestId("mode-live").click();
  await page.getByTestId("get-quote").click();
  await expect(page.getByTestId("quote-seats")).toContainText("Claude Opus 5.5");
  await expect(page.getByTestId("quote-seats").locator("tbody tr")).toHaveCount(6);
  await expect(page.getByTestId("quote")).toContainText("Per-decision cap: $0.15");
  const before = (await arenaRun(page)) as { runId?: string } | null;
  await page.getByTestId("mode-practice").click();
  await page.getByTestId("practice-hands").fill("2");
  await page.getByTestId("start-practice").click();
  // Wait for the new run (the pill may still show the previous, finished one).
  await expect.poll(async () => ((await arenaRun(page)) as { runId?: string } | null)?.runId ?? null).not.toBe(before?.runId ?? null);
  const run = await arenaRun(page);
  expect(run!.roster.map((r) => r.modelId)).toEqual([
    "anthropic/claude-opus-5.5",
    "anthropic/claude-fable-5.1",
    "openai/gpt-6-astra",
    "openai/gpt-6.1-sol",
    "google/gemini-4-argon",
    "openai/gpt-6-sol",
  ]);
  await expect(page.getByTestId("seat-1")).toContainText("Fable");
  // Saving during the game changes only the next game.
  await openModels(page);
  await page.getByTestId("preset-budget").click();
  await page.getByTestId("models-save").click();
  await expect(page.getByText("It applies from the next game")).toBeVisible();
  expect((await arenaRun(page))!.roster[1]!.modelId).toBe("anthropic/claude-fable-5.1");
  await expect(page.getByTestId("phase")).toHaveText(/finished/, { timeout: 90_000 });
});

test("mobile: the Models screen fits a phone, one seat card per row, no horizontal scrolling", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: "dark" });
  const page = await context.newPage();
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await openModels(page);
  const layout = await page.evaluate(() => {
    const d = document.querySelector<HTMLElement>("[data-testid=models-dialog]")!;
    const cards = [...document.querySelectorAll<HTMLElement>("[data-testid^=lineup-seat-]")].map((e) => e.getBoundingClientRect());
    const select = document.querySelector<HTMLElement>("[data-testid=seat-model-0]")!;
    return {
      vw: window.innerWidth,
      dialogRight: d.getBoundingClientRect().right,
      dialogScrollWidth: d.scrollWidth,
      dialogClientWidth: d.clientWidth,
      sameColumn: cards.every((c) => Math.abs(c.left - cards[0]!.left) < 1),
      selectFont: getComputedStyle(select).fontSize,
      selectHeight: select.getBoundingClientRect().height,
    };
  });
  expect(layout.dialogRight).toBeLessThanOrEqual(layout.vw);
  expect(layout.dialogScrollWidth).toBeLessThanOrEqual(layout.dialogClientWidth);
  expect(layout).toMatchObject({ sameColumn: true, selectFont: "16px" });
  expect(layout.selectHeight).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: join(SHOTS, "models-mobile.png") });
  // The save bar stays reachable at the bottom while scrolling.
  await page.getByTestId("lineup-cap").scrollIntoViewIfNeeded();
  await expect(page.getByTestId("models-save")).toBeVisible();
  await context.close();
});
