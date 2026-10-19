/*
 * Thin OpenRouter chat-completions client: one HTTP request, a hard deadline
 * through AbortSignal, and error classification. No retries here; the agent
 * decides whether a retry fits its time and money budget.
 *
 * The API key is held privately and only ever placed in the Authorization
 * header. It is never included in errors, results or telemetry.
 */

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  response_format?: unknown;
  plugins?: { id: string }[];
  provider?: Record<string, unknown>;
  reasoning?: Record<string, unknown>;
  max_tokens: number;
  temperature?: number;
  user?: string;
}

export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
}

export interface ChatSuccess {
  ok: true;
  latencyMs: number;
  id: string | null;
  servedModel: string | null;
  provider: string | null;
  content: string | null;
  /** The model's reasoning text, when the provider returns it (`message.reasoning` or `reasoning_details`). */
  reasoning: string | null;
  finishReason: string | null;
  usage: ChatUsage | null;
}

export type ErrorClass =
  | "timeout"
  | "network"
  | "rate_limited"
  | "provider_unavailable"
  | "bad_gateway"
  | "insufficient_credits"
  | "forbidden"
  | "bad_request"
  | "unauthorized"
  | "moderation"
  | "server_error"
  | "malformed_response";

export interface ChatFailure {
  ok: false;
  latencyMs: number;
  errorClass: ErrorClass;
  status: number | null;
  /** Seconds, from the Retry-After header, when the server sent one. */
  retryAfterSec: number | null;
  /** Safe summary: status and OpenRouter's error message, nothing from the request. */
  message: string;
  usage: ChatUsage | null;
}

export type ChatResult = ChatSuccess | ChatFailure;

/** Transient failures worth one retry if time and budget allow. */
export function isTransient(errorClass: ErrorClass): boolean {
  return errorClass === "rate_limited" || errorClass === "provider_unavailable" || errorClass === "bad_gateway" || errorClass === "network" || errorClass === "server_error";
}

export interface OpenRouterClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  appTitle?: string;
  appUrl?: string;
  now?: () => number;
}

export class OpenRouterClient {
  readonly #apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Record<string, string>;
  private readonly now: () => number;

  constructor(options: OpenRouterClientOptions) {
    if (!options.apiKey) throw new Error("OpenRouter API key is missing");
    this.#apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? OPENROUTER_BASE_URL).replace(/\/$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => performance.now());
    this.headers = {
      "Content-Type": "application/json",
      ...(options.appTitle ? { "X-Title": options.appTitle } : {}),
      ...(options.appUrl ? { "HTTP-Referer": options.appUrl } : {}),
    };
  }

  /** Keep the key out of console.log, util.inspect and JSON.stringify. */
  toJSON(): unknown {
    return { baseUrl: this.baseUrl };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `OpenRouterClient(${this.baseUrl})`;
  }

  async chat(request: ChatRequest, signal: AbortSignal): Promise<ChatResult> {
    const started = this.now();
    const elapsed = () => Math.round(this.now() - started);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { ...this.headers, Authorization: `Bearer ${this.#apiKey}` },
        body: JSON.stringify(request),
        signal,
      });
    } catch (error) {
      const aborted = signal.aborted || (error as Error).name === "AbortError" || (error as Error).name === "TimeoutError";
      return failure(aborted ? "timeout" : "network", null, aborted ? "Request aborted at the decision deadline" : "Network error", elapsed());
    }

    let body: Record<string, unknown> | null = null;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch (error) {
      if (signal.aborted) return failure("timeout", response.status, "Response aborted at the decision deadline", elapsed());
      body = null;
    }
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    const usage = (body?.usage as ChatUsage | undefined) ?? null;

    const errorObject = body?.error as { code?: number; message?: string; metadata?: Record<string, unknown> } | undefined;
    if (!response.ok || errorObject) {
      const status = response.ok ? (typeof errorObject?.code === "number" ? errorObject.code : null) : response.status;
      const errorClass = classifyStatus(status, errorObject);
      const message = `HTTP ${response.status}${errorObject?.message ? `: ${String(errorObject.message).slice(0, 200)}` : ""}`;
      return { ...failure(errorClass, status, message, elapsed(), retryAfter), usage };
    }
    if (!body) return failure("malformed_response", response.status, "Response body is not JSON", elapsed());

    const choice = (body.choices as { message?: { content?: unknown; reasoning?: unknown; reasoning_details?: unknown }; finish_reason?: unknown }[] | undefined)?.[0];
    const content = choice?.message?.content;
    return {
      ok: true,
      latencyMs: elapsed(),
      id: typeof body.id === "string" ? body.id : null,
      servedModel: typeof body.model === "string" ? body.model : null,
      provider: typeof body.provider === "string" ? body.provider : null,
      content: typeof content === "string" ? content : null,
      reasoning: reasoningText(choice?.message),
      finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : null,
      usage,
    };
  }
}

/** Reasoning text from a reply: plain `reasoning`, else the text or summary of `reasoning_details` (encrypted parts are skipped). */
export function reasoningText(message: { reasoning?: unknown; reasoning_details?: unknown } | undefined): string | null {
  const MAX = 8_000;
  if (typeof message?.reasoning === "string" && message.reasoning.trim()) return message.reasoning.trim().slice(0, MAX);
  if (Array.isArray(message?.reasoning_details)) {
    const parts = message.reasoning_details.flatMap((d) => {
      const x = d as { text?: unknown; summary?: unknown };
      return typeof x.text === "string" ? [x.text] : typeof x.summary === "string" ? [x.summary] : [];
    });
    const text = parts.join("\n").trim();
    if (text) return text.slice(0, MAX);
  }
  return null;
}

function failure(errorClass: ErrorClass, status: number | null, message: string, latencyMs: number, retryAfterSec: number | null = null): ChatFailure {
  return { ok: false, errorClass, status, message, latencyMs, retryAfterSec, usage: null };
}

function classifyStatus(status: number | null, error?: { metadata?: Record<string, unknown> }): ErrorClass {
  if (error?.metadata && ("reasons" in error.metadata || "flagged_input" in error.metadata)) return "moderation";
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthorized";
    case 402:
      return "insufficient_credits";
    case 403:
      return "forbidden";
    case 408:
      return "timeout";
    case 429:
      return "rate_limited";
    case 502:
      return "bad_gateway";
    case 503:
      return "provider_unavailable";
    default:
      return status !== null && status >= 500 ? "server_error" : "bad_request";
  }
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, (date - Date.now()) / 1000);
}
