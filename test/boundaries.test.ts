import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/*
 * Architecture boundaries (ARCHITECTURE.md §4). Checked by scanning imports
 * so a violation fails CI rather than review.
 */

const root = join(import.meta.dirname, "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".venv" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

function importsIn(dir: string): { file: string; spec: string }[] {
  return sourceFiles(join(root, dir)).flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => ({
      file: relative(root, file),
      spec: m[1]!,
    })),
  );
}

const forbidden = (dir: string, pattern: RegExp) =>
  importsIn(dir)
    .filter((i) => pattern.test(i.spec))
    .map((i) => `${i.file} imports ${i.spec}`);

describe("architecture boundaries", () => {
  it("keeps the poker engine behind the adapter", () => {
    const outside = ["packages/protocol", "packages/projector", "packages/stats", "packages/db", "packages/ai", "apps/arena/src", "tools/sim/src", "tools/mock-openrouter/src"];
    expect(outside.flatMap((d) => forbidden(d, /^@pokertools\//))).toEqual([]);
  });

  it("keeps raw engine state out of application code", () => {
    const uses = ["apps/arena/src", "packages/projector/src", "packages/stats/src", "packages/db/src", "tools/sim/src"].flatMap((dir) =>
      sourceFiles(join(root, dir))
        .filter((file) => /rawStateForTests|playerForTests/.test(readFileSync(file, "utf8")))
        .map((file) => relative(root, file)),
    );
    expect(uses).toEqual([]);
  });

  it("keeps the AI layer away from the engine, the adapter and the database", () => {
    // Agents see only AgentView (protocol); they cannot reach game state or storage.
    expect(forbidden("packages/ai/src", /^(@pokertools\/|@arena\/(engine-adapter|db|projector|arena)$)/)).toEqual([]);
  });

  it("keeps projectors pure over protocol types", () => {
    expect(forbidden("packages/projector/src", /^@arena\/(?!protocol$)/)).toEqual([]);
  });

  it("keeps the web app on the protocol package only (no engine, AI, database or server code)", () => {
    // The browser bundle can only ever see what the live protocol allows.
    expect(forbidden("apps/web/src", /^(@pokertools\/|@arena\/(?!protocol$)|ws$|pg$|drizzle-orm|node:)/)).toEqual([]);
  });

  it("keeps the protocol package free of server code", () => {
    expect(forbidden("packages/protocol/src", /^@arena\//)).toEqual([]);
    expect(forbidden("packages/protocol/src", /^node:/)).toEqual([]);
  });
});
