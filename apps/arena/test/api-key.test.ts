import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openRouterKeySource } from "../src/server/apiKey";

/* The OpenRouter key file (deployment): read on use, rotated without a restart, never logged. */

const KEY_A = `sk-or-v1-${"a".repeat(64)}`;
const KEY_B = `sk-or-v1-${"b".repeat(64)}`;

describe("OpenRouter key source", () => {
  it("reads the key file on use and follows additions, rotations and removals", () => {
    const dir = mkdtempSync(join(tmpdir(), "keys-"));
    const file = join(dir, "openrouter_api_key");
    const warnings: string[] = [];
    const key = openRouterKeySource({ OPENROUTER_API_KEY_FILE: file, OPENROUTER_API_KEY: KEY_B }, (m) => warnings.push(m));
    // The file wins over the environment: no file yet, no key.
    expect(key()).toBeUndefined();
    expect(key.describe()).toBe("not configured (no key in the key file)");
    writeFileSync(file, `${KEY_A}\n`);
    expect(key()).toBe(KEY_A);
    expect(key.describe()).toBe("configured (key file)");
    // Rotation as the script does it: a new file renamed over the old one.
    writeFileSync(join(dir, ".tmp"), KEY_B);
    renameSync(join(dir, ".tmp"), file);
    expect(key()).toBe(KEY_B);
    rmSync(file);
    expect(key()).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it("ignores a file that is not an OpenRouter key, and never puts the content in a warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "keys-"));
    const file = join(dir, "openrouter_api_key");
    writeFileSync(file, "my-secret-but-wrong-value-123456789");
    const warnings: string[] = [];
    const key = openRouterKeySource({ OPENROUTER_API_KEY_FILE: file }, (m) => warnings.push(m));
    expect(key()).toBeUndefined();
    expect(key()).toBeUndefined();
    expect(warnings).toEqual(["OpenRouter key file: present but not an OpenRouter key (sk-or-…); live play stays off"]);
    expect(warnings.join(" ")).not.toContain("my-secret");
  });

  it("uses OPENROUTER_API_KEY without a key file (development); ARENA_DISABLE_LIVE=1 always wins", () => {
    expect(openRouterKeySource({ OPENROUTER_API_KEY: ` ${KEY_A} ` })()).toBe(KEY_A);
    expect(openRouterKeySource({})()).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), "keys-"));
    writeFileSync(join(dir, "k"), KEY_A);
    const off = openRouterKeySource({ OPENROUTER_API_KEY_FILE: join(dir, "k"), ARENA_DISABLE_LIVE: "1" });
    expect(off()).toBeUndefined();
    expect(off.describe()).toBe("disabled (ARENA_DISABLE_LIVE=1)");
  });
});
