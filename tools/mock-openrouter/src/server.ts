import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/*
 * Local stand-in for OpenRouter's chat-completions endpoint, for tests and
 * dry runs. It speaks the same request/response shapes (including `usage.cost`
 * and Retry-After), plays legal poker from the prompt's LEGAL line, and can
 * be scripted per request to misbehave. Every request is recorded so tests
 * can inspect exactly what each model was sent.
 */

export type Behavior =
  | { kind: "legal"; style?: "passive" | "aggressive" | "random" }
  | { kind: "content"; content: string }
  | { kind: "fenced" }
  | { kind: "invalid_json" }
  | { kind: "illegal" }
  | { kind: "out_of_range" }
  | { kind: "slow"; delayMs: number; then?: Behavior }
  | { kind: "status"; status: number; retryAfterSec?: number; message?: string }
  | { kind: "truncated" }
  | { kind: "mismatch"; servedModel: string }
  | { kind: "no_cost" }
  | { kind: "error_in_body"; code: number };

export interface RecordedRequest {
  n: number;
  model: string;
  authorized: boolean;
  body: { model: string; messages: { role: string; content: string }[]; [k: string]: unknown };
}

export interface MockOpenRouter {
  url: string;
  requests: RecordedRequest[];
  setBehavior(fn: (req: RecordedRequest) => Behavior): void;
  close(): Promise<void>;
}

export interface MockOptions {
  apiKey: string;
  behavior?: (req: RecordedRequest) => Behavior;
  /** USD charged per request in `usage.cost`. */
  costPerRequest?: number;
  seed?: number;
}

export async function startMockOpenRouter(options: MockOptions): Promise<MockOpenRouter> {
  let behavior = options.behavior ?? (() => ({ kind: "legal" }) as Behavior);
  const requests: RecordedRequest[] = [];
  let rng = (options.seed ?? 1) >>> 0;
  const rand = () => ((rng = (rng * 1664525 + 1013904223) >>> 0) / 2 ** 32);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) return send(res, 404, { error: { code: 404, message: "not found" } });
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const record: RecordedRequest = {
      n: requests.length + 1,
      model: body.model,
      authorized: req.headers.authorization === `Bearer ${options.apiKey}`,
      body,
    };
    requests.push(record);
    if (!record.authorized) return send(res, 401, { error: { code: 401, message: "No auth credentials found" } });
    await respond(res, record, behavior(record));
  });

  async function respond(res: ServerResponse, r: RecordedRequest, b: Behavior): Promise<void> {
    const user = [...r.body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const legalText = r.body.messages.find((m) => m.role === "user")?.content ?? "";
    const ok = (content: string | null, extra: { finish?: string; model?: string; cost?: boolean } = {}) =>
      send(res, 200, {
        id: `gen-mock-${r.n}`,
        model: extra.model ?? r.model,
        provider: "MockProvider",
        choices: [
          {
            message: {
              role: "assistant",
              content,
              // Like a reasoning model: reasoning text when the request does not exclude it.
              ...((r.body as { reasoning?: { exclude?: boolean } }).reasoning && !(r.body as { reasoning?: { exclude?: boolean } }).reasoning!.exclude
                ? { reasoning: "Practice stand-in: no model was called. A legal action was picked at random from the options in the prompt." }
                : {}),
            },
            finish_reason: extra.finish ?? "stop",
          },
        ],
        usage: {
          prompt_tokens: Math.ceil(JSON.stringify(r.body.messages).length / 4),
          completion_tokens: 40,
          total_tokens: Math.ceil(JSON.stringify(r.body.messages).length / 4) + 40,
          completion_tokens_details: { reasoning_tokens: 0 },
          prompt_tokens_details: { cached_tokens: 0 },
          ...(extra.cost === false ? {} : { cost: options.costPerRequest ?? 0.0001 }),
        },
      });
    switch (b.kind) {
      case "legal":
        return ok(JSON.stringify(playLegal(legalText.includes("LEGAL:") ? legalText : user, b.style ?? "random", rand)));
      case "content":
        return ok(b.content);
      case "fenced":
        return ok("Here is my move:\n```json\n" + JSON.stringify(playLegal(legalText, "passive", rand)) + "\n```");
      case "invalid_json":
        return ok("{ action: call, amount: null");
      case "illegal": {
        // Check when facing a bet, or raise when no raise is legal.
        const action = /LEGAL:[^\n]*\bcheck\b/.test(legalText) ? "raise" : "check";
        return ok(JSON.stringify({ action, amount: action === "raise" ? 1 : null, public_rationale: "x" }));
      }
      case "out_of_range": {
        const m = /(?:raise to|bet) \[([\d,]+) … ([\d,]+)\]/.exec(legalText);
        if (!m) return ok(JSON.stringify(playLegal(legalText, "passive", rand)));
        const kind = legalText.includes("raise to [") ? "raise" : "bet";
        return ok(JSON.stringify({ action: kind, amount: Math.max(1, num(m[1]!) - 1), public_rationale: "too small" }));
      }
      case "slow":
        await new Promise((resolve) => setTimeout(resolve, b.delayMs));
        if (res.destroyed || res.writableEnded) return;
        return respond(res, r, b.then ?? { kind: "legal" });
      case "status":
        return send(res, b.status, { error: { code: b.status, message: b.message ?? `mock ${b.status}` } }, b.retryAfterSec);
      case "truncated":
        return ok("", { finish: "length" });
      case "mismatch":
        return ok(JSON.stringify(playLegal(legalText, "passive", rand)), { model: b.servedModel });
      case "no_cost":
        return ok(JSON.stringify(playLegal(legalText, "passive", rand)), { cost: false });
      case "error_in_body":
        return send(res, 200, { error: { code: b.code, message: `mock upstream ${b.code}` } });
    }
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/api/v1`,
    requests,
    setBehavior(fn) {
      behavior = fn;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function send(res: ServerResponse, status: number, body: unknown, retryAfterSec?: number): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json", ...(retryAfterSec !== undefined ? { "Retry-After": String(retryAfterSec) } : {}) });
  res.end(JSON.stringify(body));
}

const num = (s: string) => Number(s.replace(/,/g, ""));

/** Choose a legal action from the prompt's LEGAL line. */
export function playLegal(prompt: string, style: "passive" | "aggressive" | "random", rand: () => number) {
  const line = /LEGAL: ([^\n]*)/.exec(prompt)?.[1] ?? "";
  const opts = line.split(" | ");
  const has = (p: string) => opts.find((o) => o.startsWith(p));
  const range = /(raise to|bet) \[([\d,]+) … ([\d,]+)\]/.exec(line);
  const choice = (action: string, amount: number | null = null) => ({ action, amount, public_rationale: `Practice stand-in (${style}): ${action}${amount !== null ? ` ${amount}` : ""}.` });
  const r = style === "passive" ? 0.5 : style === "aggressive" ? 0.95 : rand();
  if (r > 0.9 && range) return choice(range[1] === "bet" ? "bet" : "raise", num(range[2]!));
  if (r > 0.97 && has("all_in")) return choice("all_in");
  if (has("check")) return choice("check");
  if (has("call") && r > 0.2) return choice("call");
  if (has("fold")) return choice("fold");
  return choice(has("call") ? "call" : "all_in");
}
