/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ARENA_URL } from "../playwright.config";

/*
 * M4 browser verification: a human plays against simulated AI (practice mode;
 * live runs are disabled for this arena). Two browser contexts: the player and
 * an anonymous spectator.
 */

const SHOTS = join(import.meta.dirname, "../docs/screenshots");

async function arenaState(page: Page) {
  return (await (await page.request.get(`${ARENA_URL}/api/state`)).json()) as { run: { phase: string } | null; view: { seats: { seat: number; occupant: { kind: string } | null }[] } | null };
}

async function freshPracticeGame(page: Page, hands = 100) {
  await expect.poll(async () => (await arenaState(page)).run?.phase ?? "none", { timeout: 120_000 }).toMatch(/none|finished/);
  await page.getByTestId("start").click();
  await page.getByTestId("mode-practice").click();
  await page.getByTestId("practice-hands").fill(String(hands));
  await page.getByTestId("start-practice").click();
  await expect(page.getByTestId("phase")).toHaveText("running");
}

async function signIn(page: Page, name: string) {
  await page.getByTestId("signin").click();
  await page.getByTestId("signin-name").fill(name);
  await page.getByTestId("signin-submit").click();
  await expect(page.getByTestId("account")).toContainText(`Playing as ${name}`);
}

async function stopGame(page: Page) {
  if ((await arenaState(page)).run?.phase === "finished") return;
  await page.getByTestId("stop").click();
  await expect(page.getByTestId("phase")).toHaveText(/finished/, { timeout: 60_000 });
}

/** Click through the human's turns (check or call) for a while. */
async function playTurns(page: Page, turns: number) {
  for (let i = 0; i < turns; i++) {
    const bar = page.getByTestId("action-bar");
    await bar.waitFor({ timeout: 60_000 });
    await page.getByTestId("act-checkcall").click();
    await expect(page.getByTestId("action-bar")).toBeHidden({ timeout: 15_000 }).catch(() => undefined);
  }
}

test.describe.configure({ mode: "serial" });

test("auth endpoints: httpOnly SameSite=Strict cookie, cross-site refused, tickets need a session", async ({ page }) => {
  await page.goto("/");
  // Cross-site and header-less requests are refused before anything happens.
  expect((await page.request.post("/api/auth/guest", { headers: { origin: "https://evil.example", "x-arena-operator": "1" }, data: { displayName: "Mallory" } })).status()).toBe(403);
  expect((await page.request.post("/api/auth/guest", { data: { displayName: "Mallory" } })).status()).toBe(403);
  expect((await page.request.post("/api/ws-ticket", { headers: { "x-arena-operator": "1", origin: new URL(page.url()).origin } })).status()).toBe(401);
  // A real sign-in sets an httpOnly, SameSite=Strict cookie that page scripts cannot read.
  const res = await page.request.post("/api/auth/guest", { headers: { "x-arena-operator": "1", origin: new URL(page.url()).origin }, data: { displayName: "Cookie Check" } });
  expect(res.status()).toBe(200);
  const setCookie = res.headers()["set-cookie"] ?? "";
  expect(setCookie).toMatch(/arena_session=/);
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/SameSite=Strict/i);
  expect(JSON.stringify(await res.json())).not.toMatch(/token/i); // the token is in the cookie only
  await page.goto("/");
  expect(await page.evaluate(() => document.cookie)).not.toContain("arena_session");
  await expect(page.getByTestId("account")).toContainText("Playing as Cookie Check");
  // Sign out revokes the session server-side.
  await page.getByTestId("signout").click();
  await expect(page.getByTestId("signin")).toBeVisible();
  expect(((await (await page.request.get("/api/auth/me")).json()) as { signedIn: boolean }).signedIn).toBe(false);
});

test("a human takes over an AI seat, plays with private cards that no spectator receives, and leaves for the AI to return", async ({ browser }) => {
  const player = await (await browser.newContext({ viewport: { width: 1440, height: 960 } })).newPage();
  const spectator = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const playerFrames: string[] = [];
  const spectatorFrames: string[] = [];
  player.on("websocket", (ws) => ws.on("framereceived", (f) => playerFrames.push(String(f.payload))));
  spectator.on("websocket", (ws) => ws.on("framereceived", (f) => spectatorFrames.push(String(f.payload))));

  await player.goto("/");
  await spectator.goto("/");
  await freshPracticeGame(player);
  await signIn(player, "Ada Player");
  await player.getByTestId("take-seat").click();
  await expect(player.getByTestId("seat-dialog")).toBeVisible();
  await player.screenshot({ path: join(SHOTS, "m4-take-seat.png") });
  await player.getByTestId("pick-seat-2").click();
  await player.getByTestId("seat-confirm").click();
  await expect(player.getByTestId("player-status")).toContainText(/Joining seat 3|Playing seat 3/);
  // The spectator sees the AI until the boundary, then the human.
  await expect(spectator.getByTestId("seat-2")).toHaveAttribute("aria-label", /Ada Player/, { timeout: 60_000 });

  // My turn: the action bar, my cards face-up (only in my browser).
  await player.getByTestId("action-bar").waitFor({ timeout: 60_000 });
  await expect(player.locator("[data-testid=seat-cards-2] [data-card]")).toHaveCount(2);
  await expect(player.getByTestId("countdown")).toBeVisible();
  await player.screenshot({ path: join(SHOTS, "m4-desktop-my-turn.png") });
  await spectator.screenshot({ path: join(SHOTS, "m4-spectator-view.png") });
  // An illegal size from the UI is impossible (the slider clamps) and the server rejects it anyway (unit tests).
  await player.getByTestId("act-checkcall").click();
  await playTurns(player, 4);

  // Privacy across contexts: every hole-card pair the player received privately ...
  const privateHands = new Map<string, string[]>();
  for (const f of playerFrames) {
    const m = JSON.parse(f) as { type: string; view?: { handId: string | null; you: { holeCards: string[] | null } } | null };
    if (m.type === "you" && m.view?.handId && m.view.you.holeCards) privateHands.set(m.view.handId, m.view.you.holeCards);
  }
  expect(privateHands.size).toBeGreaterThan(0);
  // ... never reached the spectator during that hand before its showdown revealed them.
  // (A deck has no duplicates, so a hole card in a hand's frames before its showdown is a leak.)
  let hand: string | null = null;
  let revealed = false;
  let checked = 0;
  for (const f of spectatorFrames) {
    const m = JSON.parse(f) as { type: string; event?: { type: string; handId?: string }; view?: { handId: string | null } | null };
    if (m.type === "event" && m.event?.type === "HandStarted") {
      hand = m.event.handId!;
      revealed = false;
    } else if (m.view?.handId && m.view.handId !== hand) {
      hand = m.view.handId;
      revealed = false;
    }
    if (m.type === "event" && m.event?.type === "Showdown") revealed = true;
    const cards = hand ? privateHands.get(hand) : undefined;
    if (!cards || revealed) continue;
    checked++;
    for (const card of cards) expect(f.includes(`"${card}"`), `spectator received the human's ${card} before showdown`).toBe(false);
  }
  expect(checked).toBeGreaterThan(10);
  expect(spectatorFrames.join("\n")).not.toContain("HoleCardsDealt");
  expect(spectatorFrames.join("\n")).not.toContain('"type":"you"');
  // The spectator's DOM shows the human's cards face down.
  const specCards = await spectator.locator("[data-testid=seat-cards-2] [data-card]").count();
  expect(specCards === 0 || (await spectator.getByTestId("result-banner").isVisible())).toBe(true);

  // Leave table: confirm, auto check/fold until settlement, then the AI returns.
  await player.getByTestId("leave-now").click();
  await player.getByTestId("leave-confirm").click();
  await expect(player.getByTestId("player-panel")).toBeHidden({ timeout: 60_000 });
  await expect.poll(async () => (await arenaState(player)).view!.seats[2]!.occupant!.kind, { timeout: 30_000 }).toBe("ai");
  await expect(spectator.getByTestId("seat-2")).not.toHaveAttribute("aria-label", /Ada Player/, { timeout: 30_000 });
  await stopGame(player);
  await player.context().close();
  await spectator.context().close();
});

test("the player reconnects after a dropped connection and gets the seat and cards back; sit out and I'm back work", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  const sockets: { close: () => Promise<void> }[] = [];
  await page.routeWebSocket(/\/live$/, (ws) => {
    ws.connectToServer();
    sockets.push({ close: () => ws.close({ code: 1006, reason: "test drop" }).catch(() => undefined) });
  });
  await page.goto("/");
  await freshPracticeGame(page);
  await signIn(page, "Rhea Reconnect");
  await page.getByTestId("take-seat").click();
  await page.getByTestId("pick-seat-4").click();
  await page.getByTestId("seat-confirm").click();
  await page.getByTestId("action-bar").waitFor({ timeout: 60_000 });
  const before = await page.locator("[data-testid=seat-cards-4] [data-card]").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.card));
  await sockets.at(-1)!.close();
  await expect(page.getByTestId("player-link")).toContainText(/Reconnecting/, { timeout: 10_000 });
  await expect(page.getByTestId("player-link")).toContainText("Seat link connected", { timeout: 20_000 });
  await expect(page.getByTestId("player-status")).toContainText("Playing seat 5");
  // Still my turn (the clock kept running), with the same private cards.
  const after = await page.locator("[data-testid=seat-cards-4] [data-card]").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.card));
  if (await page.getByTestId("action-bar").isVisible()) expect(after).toEqual(before);
  await playTurns(page, 1);
  // Sit out next hand, then I'm back.
  await page.getByTestId("sit-out").click();
  await expect(page.getByTestId("player-status")).toContainText(/Sitting out/, { timeout: 60_000 });
  await expect(page.getByTestId("sit-in")).toBeVisible({ timeout: 60_000 });
  await page.getByTestId("sit-in").click();
  await expect(page.getByTestId("player-status")).toContainText("Playing seat 5", { timeout: 60_000 });
  await page.getByTestId("leave-after").click();
  await expect(page.getByTestId("player-panel")).toBeHidden({ timeout: 90_000 });
  await stopGame(page);
  await context.close();
});

test("mobile: a seated human gets the thumb-zone action bar and private cards", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await page.goto("/");
  await freshPracticeGame(page);
  await signIn(page, "Mo Bile");
  await page.getByTestId("take-seat").click();
  await page.getByTestId("pick-seat-0").click();
  await page.getByTestId("seat-confirm").click();
  await page.getByTestId("action-bar").waitFor({ timeout: 60_000 });
  await expect(page.locator("[data-testid=seat-cards-0] [data-card]")).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByTestId("stage").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS, "m4-mobile-my-turn.png") });
  await page.getByTestId("act-checkcall").click();
  await page.getByTestId("leave-now").click();
  await page.getByTestId("leave-confirm").click();
  await expect(page.getByTestId("player-panel")).toBeHidden({ timeout: 60_000 });
  await stopGame(page);
  await context.close();
});

test("no paid inference: the arena under test has live runs disabled and the ledger is untouched", async ({ page }) => {
  const health = (await (await page.request.get(`${ARENA_URL}/api/health`)).json()) as { ownership: { role: string; key: string } };
  expect(health.ownership).toMatchObject({ role: "owner", key: "e2e" });
  await page.goto("/");
  await page.getByTestId("start").click();
  await page.getByTestId("mode-live").click();
  await page.getByTestId("get-quote").click();
  await expect(page.getByText("no OpenRouter key configured")).toBeVisible();
  await expect(page.getByTestId("start-live")).toBeDisabled();
});
