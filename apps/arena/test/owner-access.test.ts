import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ModelRegistry } from "@arena/ai";
import { ServerMessageSchema, type ServerMessage } from "@arena/protocol";
import { ArenaServer } from "../src/server/ArenaServer";
import { maskClient } from "../src/server/ArenaServer";
import { PlayerAuth, hashPassphrase, verifyPassphrase } from "../src/server/players";

/*
 * Deployment access control: owner-only mode. Nothing (not even spectating)
 * without the owner's session; brute force limited; guests refused.
 */

const ROOT = join(import.meta.dirname, "../../..");
const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(join(ROOT, "config/models.json"), "utf8")));
const TOKEN = "owner-test-token-0123456789abcdef";
const ORIGIN = "https://poker.example.test";
const PASS = "correct horse battery staple, twice";
const HASH = hashPassphrase(PASS);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function ownerArena() {
  const server = new ArenaServer({
    registry,
    ledgerPath: join(mkdtempSync(join(tmpdir(), "arena-")), "ledger.json"),
    apiKey: () => undefined,
    operatorToken: TOKEN,
    allowedOrigins: [ORIGIN],
    pacing: { minThinkDisplayMs: 0, interHandMs: 30, practiceLatencyMs: 5 },
    humans: { maxHumans: 1, actionMs: 5_000, disconnectGraceMs: 60_000 },
    access: { mode: "owner", ownerPassphraseHash: HASH, ownerName: "Owner" },
  });
  const { port } = await server.listen(0);
  cleanups.push(() => server.close());
  const internal = async (path: string, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/internal/${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };
  return { server, port, internal };
}

function open(port: number) {
  const messages: ServerMessage[] = [];
  let closed: number | null = null;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { origin: ORIGIN } });
  ws.on("message", (d) => messages.push(ServerMessageSchema.parse(JSON.parse(String(d)))));
  ws.on("close", (code) => (closed = code));
  cleanups.push(() => ws.close());
  return {
    ws,
    messages,
    closed: () => closed,
    ready: new Promise<void>((r) => ws.once("open", () => r())),
  };
}

describe("owner-only access", () => {
  it("hashes passphrases with scrypt and verifies only the right one", () => {
    expect(HASH).toMatch(/^scrypt:32768:8:1:[\w-]+:[\w-]+$/);
    expect(verifyPassphrase(PASS, HASH)).toBe(true);
    expect(verifyPassphrase(`${PASS} `, HASH)).toBe(false);
    expect(verifyPassphrase(PASS, "plain")).toBe(false);
    expect(hashPassphrase(PASS)).not.toBe(HASH); // salted
  });

  it("sends nothing to an unauthenticated socket and closes it; guests are refused", async () => {
    const a = await ownerArena();
    const c = open(a.port);
    await c.ready;
    c.ws.send(JSON.stringify({ type: "resume", epoch: null, lastSeq: null }));
    await new Promise((r) => setTimeout(r, 5_600));
    expect(c.messages).toEqual([]); // not even the public table
    expect(c.closed()).toBe(4401);
    expect((await a.internal("players", { displayName: "Guest" })).status).toBe(403);
  }, 20_000);

  it("locks out a client after 5 failures (even with the right passphrase) and everyone after 20", async () => {
    const a = await ownerArena();
    for (let i = 0; i < 5; i++) {
      const r = await a.internal("owner-login", { passphrase: "wrong", client: "203.0.113.9" });
      expect(r.status).toBe(401);
      expect(r.body.attemptsLeft).toBe(4 - i);
    }
    const locked = await a.internal("owner-login", { passphrase: PASS, client: "203.0.113.9" });
    expect(locked.status).toBe(429);
    // The lockout says when it ends: 15 minutes after the oldest counted failure.
    expect(Number(locked.body.retryAfterSeconds)).toBeGreaterThan(14 * 60);
    expect(Number(locked.body.retryAfterSeconds)).toBeLessThanOrEqual(15 * 60);
    expect(locked.body).not.toHaveProperty("token");
    // Another client still gets in.
    expect((await a.internal("owner-login", { passphrase: PASS, client: "198.51.100.1" })).status).toBe(200);
    // Spread failures over many addresses: the global limit stops them.
    for (let i = 0; i < 15; i++) await a.internal("owner-login", { passphrase: "wrong", client: `192.0.2.${i}` });
    expect((await a.internal("owner-login", { passphrase: PASS, client: "198.51.100.2" })).status).toBe(429);
  });

  it("a signed-in owner's socket authenticates and then receives the table, honouring a resume sent first", async () => {
    const a = await ownerArena();
    const login = await a.internal("owner-login", { passphrase: PASS, client: "198.51.100.7" });
    expect(login.status).toBe(200);
    expect(login.body.displayName).toBe("Owner");
    const ticket = (await a.internal("ticket", { token: login.body.token })).body.ticket!;
    const c = open(a.port);
    await c.ready;
    c.ws.send(JSON.stringify({ type: "resume", epoch: null, lastSeq: null })); // before auth: held
    c.ws.send(JSON.stringify({ type: "auth", ticket }));
    const deadline = Date.now() + 5_000;
    while (!c.messages.some((m) => m.type === "snapshot") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(c.messages.map((m) => m.type)).toEqual(expect.arrayContaining(["command_result", "hello", "snapshot", "you"]));
    expect(c.messages.find((m) => m.type === "you")).toMatchObject({ displayName: "Owner" });
    expect(c.closed()).toBeNull();
  });

  it("a lockout ends when the oldest counted failure leaves the window; success clears the client's count", async () => {
    const auth = new PlayerAuth(undefined);
    const t0 = 1_000_000_000_000;
    for (let i = 0; i < 5; i++) expect(await auth.ownerLogin("wrong", "a", HASH, "Owner", t0 + i * 60_000)).toMatchObject({ ok: false, reason: "wrong", failures: i + 1 });
    // Locked: even the right passphrase is not checked.
    expect(await auth.ownerLogin(PASS, "a", HASH, "Owner", t0 + 5 * 60_000)).toEqual({ ok: false, reason: "locked", retryAfterMs: 10 * 60_000 });
    // 15 minutes after the first failure, one slot frees and the right passphrase works.
    expect(await auth.ownerLogin(PASS, "a", HASH, "Owner", t0 + 15 * 60_000)).toMatchObject({ ok: true });
    expect(await auth.ownerLogin("wrong", "a", HASH, "Owner", t0 + 15 * 60_000 + 1)).toMatchObject({ reason: "wrong", failures: 1 });
  });

  it("logs sign-in outcomes without the passphrase and with the client address masked", async () => {
    expect(maskClient("203.0.113.9")).toBe("203.0.113.x");
    expect(maskClient("2001:db8:1234:5678::1")).toBe("2001:db8:12…");
    expect(maskClient("unknown")).toBe("unknown");
    const lines: string[] = [];
    const spy = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    const [log, warn] = [console.log, console.warn];
    console.log = spy;
    console.warn = spy;
    try {
      const a = await ownerArena();
      await a.internal("owner-login", { passphrase: "a wrong passphrase", client: "198.51.100.23" });
      await a.internal("owner-login", { passphrase: PASS, client: "198.51.100.23" });
    } finally {
      console.log = log;
      console.warn = warn;
    }
    const auth = lines.filter((l) => l.startsWith("owner login:"));
    expect(auth).toEqual(["owner login: wrong passphrase (198.51.100.x, 1/5 in 15 min)", "owner login: signed in (198.51.100.x)"]);
    expect(lines.join("\n")).not.toContain(PASS);
    expect(lines.join("\n")).not.toContain("a wrong passphrase");
    expect(lines.join("\n")).not.toContain("198.51.100.23");
  });
});
