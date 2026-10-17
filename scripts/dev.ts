import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

/*
 * Local launcher: `pnpm arena:dev` (Next dev server) or `pnpm arena:dev --prod`
 * (production build, then `next start`).
 *
 * - The arena server reads ai-poker-arena/.env itself (OpenRouter key, if any).
 * - The web server gets an allow-listed environment only: no OpenRouter key,
 *   no database settings. It receives the arena's address and a per-launch
 *   random operator token for its server-side control proxy.
 * - Nothing starts a game: open the page and use Start AI Game.
 */

const ROOT = resolve(import.meta.dirname, "..");
const prod = process.argv.includes("--prod");
const arenaPort = process.env.ARENA_PORT ?? "4100";
const webPort = process.env.WEB_PORT ?? "3000";
const token = randomBytes(24).toString("base64url");
const children: ChildProcess[] = [];

const webOrigins = [`http://127.0.0.1:${webPort}`, `http://localhost:${webPort}`].join(",");

function run(name: string, command: string, args: string[], env: NodeJS.ProcessEnv, cwd = ROOT): ChildProcess {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = (line: string) => `[${name}] ${line}`;
  child.stdout?.on("data", (d: Buffer) => process.stdout.write(d.toString().split("\n").filter(Boolean).map(prefix).join("\n") + "\n"));
  child.stderr?.on("data", (d: Buffer) => process.stderr.write(d.toString().split("\n").filter(Boolean).map(prefix).join("\n") + "\n"));
  child.on("exit", (code) => {
    console.log(prefix(`exited (${code ?? "signal"})`));
    shutdown(code ?? 0);
  });
  children.push(child);
  return child;
}

let stopping = false;
function shutdown(code: number): void {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill("SIGTERM");
  setTimeout(() => process.exit(code), 500);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

// The arena: full environment (it loads .env itself).
run("arena", process.execPath, ["--import", "tsx", "apps/arena/src/server/main.ts"], {
  ...process.env,
  ARENA_PORT: arenaPort,
  ARENA_WEB_ORIGINS: webOrigins,
  ARENA_OPERATOR_TOKEN: token,
});

// The web app: allow-listed environment only.
const webEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: process.env.LANG ?? "en_US.UTF-8",
  NODE_ENV: prod ? "production" : "development",
  NEXT_TELEMETRY_DISABLED: "1",
  ARENA_HTTP_URL: `http://127.0.0.1:${arenaPort}`,
  ARENA_PUBLIC_WS_URL: process.env.ARENA_PUBLIC_WS_URL ?? `ws://127.0.0.1:${arenaPort}/live`,
  ARENA_OPERATOR_TOKEN: token,
};
const next = resolve(ROOT, "apps/web/node_modules/.bin/next");
if (prod) {
  const build = spawn(next, ["build"], { cwd: resolve(ROOT, "apps/web"), env: webEnv, stdio: "inherit" });
  build.on("exit", (code) => {
    if (code !== 0) return shutdown(code ?? 1);
    run("web", next, ["start", "--hostname", "127.0.0.1", "--port", webPort], webEnv, resolve(ROOT, "apps/web"));
    console.log(`\n  AI Poker Arena: http://127.0.0.1:${webPort}\n`);
  });
} else {
  run("web", next, ["dev", "--hostname", "127.0.0.1", "--port", webPort], webEnv, resolve(ROOT, "apps/web"));
  console.log(`\n  AI Poker Arena: http://127.0.0.1:${webPort}  (arena server on :${arenaPort})\n`);
}
