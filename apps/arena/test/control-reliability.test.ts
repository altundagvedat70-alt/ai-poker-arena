import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRegistry } from "@arena/ai";
import type { ArenaDb } from "@arena/db";
import { ArenaServer } from "../src/server/ArenaServer";
import { ArenaSession } from "../src/server/ArenaSession";
import { TableLease } from "../src/server/ownership";
import * as probes from "../src/server/probe";

const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(join(import.meta.dirname, "../../../config/models.json"), "utf8")));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.useRealTimers(); for (const c of cleanups.splice(0)) await c(); });

async function harness() {
  const server = new ArenaServer({ registry, ledgerPath: join(mkdtempSync(join(tmpdir(), "phase1-control-")), "ledger.json"), apiKey: () => undefined, operatorToken: "test", allowedOrigins: [], pacing: { minThinkDisplayMs: 0, interHandMs: 1, practiceLatencyMs: 1 } });
  const { port } = await server.listen(0); cleanups.push(() => server.close());
  return { server, call: async (action: string, body: unknown) => fetch(`http://127.0.0.1:${port}/api/control/${action}`, { method: "POST", headers: { authorization: "Bearer test" }, body: JSON.stringify(body) }) };
}

describe("serialized start/probe control", () => {
  it("overlapping HTTP starts create exactly one session; probes cannot compete with initialization", async () => {
    const h = await harness(); const original = ArenaSession.create.bind(ArenaSession);
    let release!: () => void; let entered!: () => void;
    const ready = new Promise<void>(r => entered = r); const gate = new Promise<void>(r => release = r);
    const create = vi.spyOn(ArenaSession, "create").mockImplementation(async (...args) => { entered(); await gate; return original(...args); });
    const first = h.call("start", { mode: "practice", hands: 1 }); await ready;
    expect((await h.call("start", { mode: "practice", hands: 1 })).status).toBe(409);
    expect((await h.call("probe", { mode: "practice", seat: 0 })).status).toBe(409);
    release(); expect((await first).status).toBe(200); expect(create).toHaveBeenCalledTimes(1);
    await h.server.currentSession!.done;
    expect(h.server.started.practice).toBe(1);
  });
  it("releases the initialization gate after a failure", async () => {
    const h = await harness(); vi.spyOn(ArenaSession, "create").mockRejectedValueOnce(new Error("injected initialization failure"));
    expect((await h.call("start", { mode: "practice", hands: 1 })).status).toBe(500);
    expect((await h.call("start", { mode: "practice", hands: 1 })).status).toBe(200);
    await h.server.currentSession!.done;
  });
  it("an in-flight model check excludes another probe and a start", async () => {
    const h = await harness(), original = probes.probeModel;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(r => release = r), ready = new Promise<void>(r => entered = r);
    vi.spyOn(probes, "probeModel").mockImplementation(async options => { entered(); await gate; return original(options); });
    const first = h.call("probe", { mode: "practice", seat: 0 }); await ready;
    expect((await h.call("probe", { mode: "practice", seat: 1 })).status).toBe(409);
    expect((await h.call("start", { mode: "practice", hands: 1 })).status).toBe(409);
    release(); expect((await first).status).toBe(200);
    expect((await h.call("start", { mode: "practice", hands: 1 })).status).toBe(200);
    await h.server.currentSession!.done;
  });
});

describe("conservative ownership", () => {
  it("a thrown heartbeat stops ownership and invokes the loss handler", async () => {
    let failed = false;
    const db = { execute: async () => { if (failed) throw new Error("database unavailable"); return { rows: [{ epoch: 1 }] }; } } as unknown as ArenaDb;
    const lease = new TableLease(db, "fake", 600); const lost = vi.fn();
    await lease.start({ onAcquired() {}, onLost: lost }); expect(lease.isOwner).toBe(true);
    failed = true; await new Promise(r => setTimeout(r, 250));
    expect(lease.isOwner).toBe(false); expect(lost).toHaveBeenCalledTimes(1); lease.halt();
  });
  it("expires even when a database request hangs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
    let hanging = false;
    const db = { execute: () => hanging ? new Promise(() => {}) : Promise.resolve({ rows: [{ epoch: 1 }] }) } as unknown as ArenaDb;
    const lease = new TableLease(db, "hung", 600); const lost = vi.fn();
    await lease.start({ onAcquired() {}, onLost: lost }); hanging = true;
    await vi.advanceTimersByTimeAsync(650);
    expect(lease.isOwner).toBe(false); expect(lost).toHaveBeenCalledTimes(1); lease.halt();
  });
});
