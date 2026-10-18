import { readFileSync, statSync } from "node:fs";

/*
 * Where the arena finds the OpenRouter key, looked up each time a live run or
 * model check is requested (never at startup, never logged):
 *
 * - OPENROUTER_API_KEY_FILE (deployment): a file the owner writes with
 *   deploy/scripts/set-openrouter-key.sh, mounted read-only into the
 *   container. Re-read whenever it changes, so adding, rotating or removing
 *   the key needs no restart.
 * - otherwise OPENROUTER_API_KEY (local development, from .env).
 *
 * ARENA_DISABLE_LIVE=1 makes live play impossible regardless.
 */

const KEY_FORMAT = /^sk-or-[A-Za-z0-9_-]{20,200}$/;

export interface KeySource {
  (): string | undefined;
  /** "file", "env" or "none", for status lines (never the key). */
  describe(): string;
}

export function openRouterKeySource(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = console.warn): KeySource {
  const file = env.OPENROUTER_API_KEY_FILE?.trim() || null;
  let cache: { stamp: string; key: string | undefined } | null = null;
  let warned: string | null = null;
  const warnOnce = (message: string) => {
    if (warned !== message) warn(message);
    warned = message;
  };

  const fromFile = (path: string): string | undefined => {
    let stamp: string;
    try {
      const st = statSync(path);
      stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") warnOnce(`OpenRouter key file: unreadable (${code ?? "error"})`);
      cache = null;
      return undefined;
    }
    if (cache?.stamp === stamp) return cache.key;
    let key: string | undefined;
    try {
      const value = readFileSync(path, "utf8").trim();
      key = KEY_FORMAT.test(value) ? value : undefined;
      if (value && !key) warnOnce("OpenRouter key file: present but not an OpenRouter key (sk-or-…); live play stays off");
    } catch (error) {
      warnOnce(`OpenRouter key file: unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})`);
      key = undefined;
    }
    cache = { stamp, key };
    return key;
  };

  const source = (() => {
    if (env.ARENA_DISABLE_LIVE === "1") return undefined;
    if (file) return fromFile(file);
    return env.OPENROUTER_API_KEY?.trim() || undefined;
  }) as KeySource;
  source.describe = () => {
    if (env.ARENA_DISABLE_LIVE === "1") return "disabled (ARENA_DISABLE_LIVE=1)";
    if (file) return source() ? "configured (key file)" : "not configured (no key in the key file)";
    return env.OPENROUTER_API_KEY?.trim() ? "configured (environment)" : "not configured";
  };
  return source;
}
