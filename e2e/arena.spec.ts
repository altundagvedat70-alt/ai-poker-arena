/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type WebSocket as PWWebSocket } from "@playwright/test";
import { ARENA_URL } from "../playwright.config";

/*
 * M3 browser verification. A real arena server (TableActor, engine adapter,
 * projector, AgentManager, practice agents) and a production build of the
 * web app, driven through the UI in Chrome. Live runs are disabled for this
 * arena (ARENA_DISABLE_LIVE=1).
 */

const ROOT = join(import.meta.dirname, "..");
const SHOTS = join(ROOT, "docs/screenshots");

type Msg = { type: string; seq?: number; event?: { type: string; handNo?: number }; view?: { handId: string | null; seats: { seat: number; shownCards: unknown }[] } | null; result?: { handNo: number } };

/** Record every frame the page receives on the spectator socket. */
function captureFrames(page: Page): { frames: Msg[]; raw: string[] } {
  const out = { frames: [] as Msg[], raw: [] as string[] };
  page.on("websocket", (ws: PWWebSocket) => {
    if (!ws.url().endsWith("/live")) return;
    ws.on("framereceived", (f) => {
      const text = String(f.payload);
      out.raw.push(text);
      try {
        out.frames.push(JSON.parse(text) as Msg);
      } catch {
        // not JSON
      }
    });
  });
  return out;
}

/** Record which animation cues the table actually played. */
async function recordCues(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { __cues: string[] }).__cues = [];
    new MutationObserver((records) => {
      for (const r of records)
        for (const n of r.addedNodes)
          if (n instanceof HTMLElement) {
            const layer = n.matches?.("[data-testid=flight-layer]") ? n : n.querySelector?.("[data-testid=flight-layer]");
            if (layer instanceof HTMLElement && layer.dataset.cue) (window as unknown as { __cues: string[] }).__cues.push(layer.dataset.cue);
          }
    }).observe(document, { childList: true, subtree: true });
  });
}

async function arenaState(page: Page) {
  const res = await page.request.get(`${ARENA_URL}/api/state`);
  return (await res.json()) as {
    run: { runId: string; phase: string; finishReason: string | null } | null;
    view: { handNo: number; stateVersion: number; seats: { seat: number; stack: number; streetBet: number; shownCards: string[] | null }[]; pots: { amount: number }[] } | null;
    status: { completedHands: number; chips: { allBalanced: boolean } } | null;
  };
}

async function waitForNoRun(page: Page) {
  await expect.poll(async () => (await arenaState(page)).run?.phase ?? "none", { timeout: 120_000 }).toMatch(/none|finished/);
}

async function startPractice(page: Page, hands: number) {
  await waitForNoRun(page);
  await page.getByTestId("start").click();
  await expect(page.getByTestId("start-dialog")).toBeVisible();
  await page.getByTestId("mode-practice").click();
  await page.getByTestId("practice-hands").fill(String(hands));
  await page.getByTestId("start-practice").click();
  await expect(page.getByTestId("mode-pill")).toHaveText(/PRACTICE/);
}

/** Wait until the page has committed the server's latest view (animation queue drained). */
async function waitForDisplaySettled(page: Page) {
  await expect
    .poll(
      async () => {
        const server = (await arenaState(page)).view as { stateVersion?: number } | null;
        const q = await page.evaluate(() => (window as unknown as { __arena?: { queue: { backlog: number; displayedVersion: number | null } } }).__arena?.queue);
        return q !== undefined && q.backlog === 0 && q.displayedVersion === (server?.stateVersion ?? null);
      },
      { timeout: 20_000 },
    )
    .toBe(true);
}

/** DOM stacks and pot equal the server's view (call when the table is idle). */
async function expectDomMatchesServer(page: Page) {
  await waitForDisplaySettled(page);
  await expect
    .poll(
      async () => {
        const state = await arenaState(page);
        const dom = await page.evaluate(() => ({
          stacks: [...document.querySelectorAll<HTMLElement>("[data-testid^=seat-]")].filter((e) => /^seat-\d$/.test(e.dataset.testid ?? "")).map((e) => Number(e.dataset.stack)),
          total: Number(document.querySelector<HTMLElement>("[data-testid=pot-value]")?.dataset.total),
        }));
        const server = state.view!;
        return JSON.stringify(dom) === JSON.stringify({ stacks: server.seats.map((s) => s.stack), total: server.pots.reduce((a, p) => a + p.amount, 0) + server.seats.reduce((a, s) => a + s.streetBet, 0) });
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

function checkStream(frames: Msg[]) {
  // Sequence numbers consecutive from the first snapshot; duplicates (resume overlap) removed by seq.
  const seen = new Set<number>();
  const ordered = frames.filter((m) => m.type !== "hello" && m.type !== "snapshot" && typeof m.seq === "number" && !seen.has(m.seq) && seen.add(m.seq));
  for (let i = 1; i < ordered.length; i++) expect(ordered[i]!.seq, "sequence gap").toBe(ordered[i - 1]!.seq! + 1);
  const started = ordered.filter((m) => m.type === "event" && m.event?.type === "HandStarted").map((m) => m.event!.handNo!);
  for (let i = 1; i < started.length; i++) expect(started[i], "hand numbers must not repeat or skip").toBe(started[i - 1]! + 1);
  const results = ordered.filter((m) => m.type === "hand_result").map((m) => m.result!.handNo);
  for (let i = 1; i < results.length; i++) expect(results[i]).toBe(results[i - 1]! + 1);
  // Shown cards only after that hand's showdown. (A view travels on the last event of its transition.)
  let showdownIn: string | null = null;
  let showdownPending = false;
  for (const m of ordered) {
    if (m.type !== "event") continue;
    if (m.event!.type === "Showdown") showdownPending = true;
    if (!m.view) continue;
    if (showdownPending) {
      showdownIn = m.view.handId;
      showdownPending = false;
    }
    for (const s of m.view.seats) if (s.shownCards) expect(showdownIn, `seat ${s.seat} cards shown before showdown`).toBe(m.view.handId);
  }
  return { ordered, started, results };
}

test.describe.configure({ mode: "serial" });

test("loading or watching never starts a game, and the UI cannot start paid inference without the full confirmation", async ({ page }) => {
  const controlCalls: string[] = [];
  page.on("request", (r) => {
    if (/\/api\/(control|quote)/.test(r.url())) controlCalls.push(`${r.method()} ${new URL(r.url()).pathname}`);
  });
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await page.getByTestId("watch").click();
  await page.waitForTimeout(1_500);
  expect(controlCalls).toEqual([]);
  expect((await arenaState(page)).run).toBeNull();

  // Take a Seat exists but opens only while a game runs.
  await expect(page.getByTestId("take-seat")).toBeDisabled();
  await expect(page.getByText("Seats open while a game runs")).toBeVisible();

  // Live: no start without an estimate, the typed phrase and a configured key.
  await page.getByTestId("start").click();
  await page.getByTestId("mode-live").click();
  await expect(page.getByTestId("start-live")).toBeDisabled();
  await page.getByTestId("get-quote").click();
  await expect(page.getByTestId("quote")).toBeVisible();
  await expect(page.getByText("no OpenRouter key configured")).toBeVisible(); // this arena runs with live disabled
  await page.getByTestId("confirm-input").fill("START LIVE SESSION");
  await expect(page.getByTestId("start-live")).toBeDisabled();
  await page.getByTestId("confirm-input").fill("start live session");
  await expect(page.getByTestId("start-live")).toBeDisabled();
  expect(controlCalls).toEqual(["GET /api/quote"]);
  expect((await arenaState(page)).run).toBeNull();

  // The operator proxy refuses cross-site requests outright.
  const crossSite = await page.request.post("/api/control/start", { headers: { origin: "https://evil.example", "x-arena-operator": "1", "content-type": "application/json" }, data: { mode: "practice", hands: 1 } });
  expect(crossSite.status()).toBe(403);
  const noHeader = await page.request.post("/api/control/start", { headers: { "content-type": "application/json" }, data: { mode: "practice", hands: 1 } });
  expect(noHeader.status()).toBe(403);
  // And the arena itself refuses anything without the operator token.
  const direct = await page.request.post(`${ARENA_URL}/api/control/start`, { data: { mode: "practice", hands: 1 } });
  expect(direct.status()).toBe(403);
  expect((await arenaState(page)).run).toBeNull();
});

test("a practice game streams to the page: hands in order, no hidden cards, animations from real events, values equal to the server", async ({ page }) => {
  await recordCues(page);
  const cap = captureFrames(page);
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await startPractice(page, 6);

  // Desktop screenshot mid-hand, with community cards on the table.
  await page.waitForFunction(() => document.querySelectorAll("[data-testid=board] [data-card]").length >= 3, null, { timeout: 60_000 });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(SHOTS, "m3-desktop.png") });

  // A completed hand's result banner: shown only when the displayed hand is over (nobody acting, pot readout hidden).
  await expect(page.getByTestId("result-banner")).toBeVisible({ timeout: 60_000 });
  expect(await page.locator(".seat--acting").count()).toBe(0);
  await page.screenshot({ path: join(SHOTS, "m3-desktop-result.png") });

  await expect(page.getByTestId("phase")).toHaveText(/finished · hand limit reached/, { timeout: 120_000 });
  await page.waitForTimeout(1_500); // let the last animations land

  // Privacy: nothing private ever reached the browser.
  const all = cap.raw.join("\n");
  expect(all).not.toContain("HoleCardsDealt");
  expect(all).not.toContain("holeCards");
  expect(all).not.toMatch(/sk-or-|OPENROUTER|authorization|rationale|rawContent|"messages"/i);
  const { started, results } = checkStream(cap.frames);
  expect(started).toEqual([1, 2, 3, 4, 5, 6]);
  expect(results).toEqual([1, 2, 3, 4, 5, 6]);

  // Face-up cards at a seat only where the server's view shows them.
  await waitForDisplaySettled(page);
  const state = await arenaState(page);
  const shownDom = await page.evaluate(() =>
    Object.fromEntries([0, 1, 2, 3, 4, 5].map((seat) => [seat, [...document.querySelectorAll<HTMLElement>(`[data-testid=seat-cards-${seat}] [data-card]`)].map((e) => e.dataset.card)])),
  );
  for (const s of state.view!.seats) expect(shownDom[s.seat]).toEqual(s.shownCards ?? []);

  // Chips and pot equal the server; the chip audit held for every hand.
  await expectDomMatchesServer(page);
  expect(state.status).toMatchObject({ completedHands: 6, chips: { allBalanced: true } });

  // Every animation that played was a real event, in the order received.
  const cues = await page.evaluate(() => (window as unknown as { __cues: string[] }).__cues);
  const events = cap.frames.filter((m) => m.type === "event").map((m) => m.event!.type);
  expect(cues.length).toBeGreaterThan(20);
  let j = 0;
  for (const c of cues) {
    while (j < events.length && events[j] !== c) j++;
    expect(j, `cue ${c} has no matching event`).toBeLessThan(events.length);
    j++;
  }
  for (const kind of ["HandStarted", "ActionTaken", "HandEnded"]) expect(cues).toContain(kind);

  // The Hands tab lists the completed hands.
  await page.getByRole("tab", { name: /Hands/ }).click();
  await expect(page.getByTestId("hands").locator("li")).toHaveCount(6);
  // Saved history from the database: completed hands, public data only.
  const historyBodies: string[] = [];
  page.on("response", async (r) => {
    if (r.url().includes("/api/history")) historyBodies.push(await r.text().catch(() => ""));
  });
  await page.getByRole("tab", { name: /Models/ }).click();
  await page.getByRole("tab", { name: /Hands/ }).click();
  const health = (await (await page.request.get(`${ARENA_URL}/api/health`)).json()) as { persistence: { enabled: boolean } };
  if (health.persistence.enabled) {
    await expect(page.getByTestId("history-item").first()).toBeVisible();
    expect(await page.getByTestId("history-item").count()).toBeGreaterThanOrEqual(6);
    await page.getByTestId("history-item").first().click();
    await expect(page.getByTestId("history-detail")).toContainText(/ms|s/);
    await page.screenshot({ path: join(SHOTS, "m35-desktop-history.png") });
    const all = historyBodies.join("\n");
    expect(all.length).toBeGreaterThan(100);
    for (const word of ["holeCards", "hole_cards", "HoleCardsDealt", "rawContent", "promptHash", "rationale"]) expect(all).not.toContain(word);
    expect(all).toContain('"chipsConserved":true');
    expect(all).not.toContain('"chipsConserved":false');
  }

  await page.getByRole("tab", { name: /Models/ }).click();
  await expect(page.getByTestId("profiles").locator("li")).toHaveCount(6);
  await expect(page.getByTestId("profiles")).toContainText("VPIP");
  await page.screenshot({ path: join(SHOTS, "m3-desktop-models.png") });
});

test("polish: action badges follow the animation, the motion toggle stops flights, icons and skip link exist", async ({ page }) => {
  await recordCues(page);
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  // Icons and accessibility basics.
  expect(await page.locator('link[rel="icon"]').count()).toBeGreaterThan(0);
  expect(await page.locator('link[rel="apple-touch-icon"]').count()).toBe(1);
  expect((await page.request.get(await page.locator('link[rel="apple-touch-icon"]').getAttribute("href") ?? "/apple-icon.png")).status()).toBe(200);
  await page.keyboard.press("Tab");
  await expect(page.locator(".skip-link")).toBeFocused();

  await startPractice(page, 30);
  await expect(page.locator("[data-testid^=action-]").first()).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: join(SHOTS, "m35-desktop-actions.png") });

  // Motion off: no flights are played, the table still updates.
  await page.getByTestId("motion").click();
  await expect(page.locator("html")).toHaveAttribute("data-motion", "reduced");
  const before = await page.evaluate(() => (window as unknown as { __cues: string[] }).__cues.length);
  const hand = await page.getByTestId("stat-hand").textContent();
  await expect(page.getByTestId("stat-hand")).not.toHaveText(hand ?? "", { timeout: 30_000 });
  expect(await page.evaluate(() => (window as unknown as { __cues: string[] }).__cues.length)).toBe(before);
  await page.getByTestId("motion").click();
  await expect(page.locator("html")).toHaveAttribute("data-motion", "full");
  await page.getByTestId("stop").click();
  await expect(page.getByTestId("phase")).toHaveText(/finished/, { timeout: 60_000 });
});

test("pause after hand, resume, and stop after hand, with the table matching the server while paused", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await startPractice(page, 60);
  await expect.poll(async () => (await arenaState(page)).status?.completedHands ?? 0, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);

  await page.getByTestId("pause").click();
  await expect(page.getByTestId("phase")).toHaveText("paused", { timeout: 60_000 });
  const pausedAt = (await arenaState(page)).status!.completedHands;
  await page.waitForTimeout(2_000);
  expect((await arenaState(page)).status!.completedHands).toBe(pausedAt); // no hand dealt while paused
  await expectDomMatchesServer(page);
  await expect(page.getByTestId("resume")).toBeEnabled();

  await page.getByTestId("resume").click();
  await expect(page.getByTestId("phase")).toHaveText("running");
  await expect.poll(async () => (await arenaState(page)).status?.completedHands ?? 0, { timeout: 60_000 }).toBeGreaterThan(pausedAt);

  await page.getByTestId("stop").click();
  await expect(page.getByTestId("phase")).toHaveText(/finished · stopped by operator/, { timeout: 60_000 });
  const final = await arenaState(page);
  expect(final.status!.chips.allBalanced).toBe(true);
  await page.waitForTimeout(1_500);
  await expectDomMatchesServer(page);
});

test("after a dropped connection the page reconnects, resumes without gaps or duplicate hands, and resynchronizes", async ({ page }) => {
  const sockets: { close: () => Promise<void> }[] = [];
  await page.routeWebSocket(/\/live$/, (ws) => {
    ws.connectToServer();
    sockets.push({ close: () => ws.close({ code: 1006, reason: "test drop" }).catch(() => undefined) });
  });
  const cap = captureFrames(page);
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await startPractice(page, 8);
  await expect.poll(async () => (await arenaState(page)).status?.completedHands ?? 0, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);

  await sockets.at(-1)!.close();
  await expect(page.getByTestId("connection")).toHaveText(/Reconnecting|Connecting/, { timeout: 10_000 });
  await expect(page.getByTestId("connection")).toHaveText("Connected", { timeout: 20_000 });
  expect(sockets.length).toBeGreaterThanOrEqual(2);

  await expect(page.getByTestId("phase")).toHaveText(/finished · hand limit reached/, { timeout: 120_000 });
  await page.waitForTimeout(1_500);
  const { started } = checkStream(cap.frames);
  expect(started.at(-1)).toBe(8);
  await expectDomMatchesServer(page);
});

for (const phone of [
  { name: "iphone-se", width: 375, height: 667 },
  { name: "iphone-pro-max", width: 430, height: 932 },
]) {
  test(`mobile layout at ${phone.width}×${phone.height}: no horizontal scroll, six seats on screen without overlap`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: phone.width, height: phone.height }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: "dark" });
    const page = await context.newPage();
    await page.goto("/");
    await expect(page.getByTestId("connection")).toHaveText("Connected");
    await startPractice(page, 3);
    await page.waitForFunction(() => document.querySelectorAll("[data-testid=board] [data-card]").length >= 3, null, { timeout: 60_000 });
    const layout = await page.evaluate(() => {
      const vw = window.innerWidth;
      const seats = [...document.querySelectorAll<HTMLElement>("[data-testid^=seat-]")].filter((e) => /^seat-\d$/.test(e.dataset.testid ?? "")).map((e) => e.querySelector(".seat__plate")!.getBoundingClientRect());
      const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 2 && b.left < a.right - 2 && a.top < b.bottom - 2 && b.top < a.bottom - 2;
      const overlaps = seats.flatMap((a, i) => seats.slice(i + 1).filter((b) => hit(a, b))).length;
      const board = document.querySelector("[data-testid=board]")!.getBoundingClientRect();
      return { vw, docWidth: document.documentElement.scrollWidth, inside: seats.every((r) => r.left >= 0 && r.right <= vw), overlaps, onBoard: seats.filter((r) => hit(r, board)).length };
    });
    expect(layout.docWidth).toBeLessThanOrEqual(layout.vw);
    expect(layout).toMatchObject({ inside: true, overlaps: 0, onBoard: 0 });
    await page.getByTestId("stage").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `m35-mobile-${phone.name}.png`) });
    await page.getByTestId("stop").click();
    await expect(page.getByTestId("phase")).toHaveText(/finished/, { timeout: 60_000 });
    await context.close();
  });
}

test("mobile layout: tall table, no horizontal scrolling, every seat on screen", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: "dark" });
  const page = await context.newPage();
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await startPractice(page, 4);
  await page.waitForFunction(() => document.querySelectorAll("[data-testid=board] [data-card]").length >= 3, null, { timeout: 60_000 });
  await expect(page.getByTestId("stage")).toHaveAttribute("data-layout", "tall");
  const layout = await page.evaluate(() => {
    const vw = window.innerWidth;
    const seats = [...document.querySelectorAll<HTMLElement>("[data-testid^=seat-]")].filter((e) => /^seat-\d$/.test(e.dataset.testid ?? "")).map((e) => e.getBoundingClientRect());
    const overlaps = seats.flatMap((a, i) => seats.slice(i + 1).filter((b) => a.left < b.right - 2 && b.left < a.right - 2 && a.top < b.bottom - 2 && b.top < a.bottom - 2)).length;
    return { vw, docWidth: document.documentElement.scrollWidth, seatsInside: seats.every((r) => r.left >= 0 && r.right <= vw), count: seats.length, overlaps };
  });
  expect(layout.docWidth).toBeLessThanOrEqual(layout.vw);
  expect(layout).toMatchObject({ seatsInside: true, count: 6, overlaps: 0 });
  await page.getByTestId("stage").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS, "m3-mobile.png") });
  await page.screenshot({ path: join(SHOTS, "m3-mobile-full.png"), fullPage: true });
  await page.getByTestId("stop").click();
  await expect(page.getByTestId("phase")).toHaveText(/finished/, { timeout: 60_000 });
  await context.close();
});

test("desktop layout: six seats inside the stage without overlap; the client bundle holds no secrets", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
  await expect(page.getByTestId("stage")).toHaveAttribute("data-layout", "wide");
  const layout = await page.evaluate(() => {
    const stage = document.querySelector("[data-testid=stage]")!.getBoundingClientRect();
    const seats = [...document.querySelectorAll<HTMLElement>("[data-testid^=seat-]")].filter((e) => /^seat-\d$/.test(e.dataset.testid ?? "")).map((e) => e.getBoundingClientRect());
    const overlaps = seats.flatMap((a, i) => seats.slice(i + 1).filter((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)).length;
    return { count: seats.length, docWidth: document.documentElement.scrollWidth, vw: window.innerWidth, overlaps, insideX: seats.every((r) => r.left >= stage.left - 40 && r.right <= stage.right + 40) };
  });
  expect(layout.docWidth).toBeLessThanOrEqual(layout.vw);
  expect(layout).toMatchObject({ overlaps: 0, insideX: true });

  // Scan every file the browser can download.
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(join(ROOT, "apps/web/.next/static"));
  expect(files.length).toBeGreaterThan(5);
  const bundle = files.map((f) => readFileSync(f, "utf8")).join("\n");
  for (const secret of [/sk-or-v1-/, /OPENROUTER_API_KEY/, /ARENA_OPERATOR_TOKEN/, /DATABASE_URL/, /postgres(ql)?:\/\//, /ARENA_DB_PASSWORD/]) expect(bundle).not.toMatch(secret);
  // The real key value, if configured locally, must not appear (compared in memory, never printed).
  let key: string | undefined;
  try {
    key = /^OPENROUTER_API_KEY=(.+)$/m.exec(readFileSync(join(ROOT, ".env"), "utf8"))?.[1]?.trim();
  } catch {
    key = undefined;
  }
  if (key) expect(bundle.includes(key), "OpenRouter key found in the client bundle").toBe(false);
});
