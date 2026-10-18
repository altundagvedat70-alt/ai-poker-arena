import "server-only";

/*
 * Server-side proxy to the arena's operator routes. The operator token lives
 * only in this server process (given by the dev launcher) and is added here;
 * the browser never receives it.
 *
 * Requests must come from this app's own pages: same Origin and a custom
 * header, which a cross-site page cannot send without a CORS preflight that
 * this app never approves.
 */

const ARENA = process.env.ARENA_HTTP_URL ?? "http://127.0.0.1:4100";

export function rejectCrossSite(request: Request): Response | null {
  const origin = request.headers.get("origin");
  const own = new URL(request.url).origin;
  const host = request.headers.get("host");
  const sameOrigin = origin === null ? request.method === "GET" : origin === own || (host !== null && origin.endsWith(`//${host}`));
  if (!sameOrigin || request.headers.get("x-arena-operator") !== "1") {
    return Response.json({ error: "operator requests must come from the arena page" }, { status: 403 });
  }
  return null;
}

export async function forward(path: string, init: { method: "GET" | "POST"; body?: string }): Promise<Response> {
  const token = process.env.ARENA_OPERATOR_TOKEN;
  if (!token) return Response.json({ error: "Operator controls are disabled: the web server has no ARENA_OPERATOR_TOKEN (start with pnpm arena:dev)." }, { status: 503 });
  try {
    const res = await fetch(`${ARENA}${path}`, {
      method: init.method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(init.body !== undefined ? { body: init.body } : {}),
      cache: "no-store",
    });
    const body = await res.text();
    return new Response(body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "The arena server is not reachable." }, { status: 502 });
  }
}

/** Call an arena identity route (server to server, with the token). Returns status and JSON. */
export async function internal(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const token = process.env.ARENA_OPERATOR_TOKEN;
  if (!token) return { status: 503, body: { error: "Player sign-in is disabled: the web server has no ARENA_OPERATOR_TOKEN (start with pnpm arena:dev)." } };
  try {
    const res = await fetch(`${ARENA}/api/internal/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  } catch {
    return { status: 502, body: { error: "The arena server is not reachable." } };
  }
}

export const SESSION_COOKIE = "arena_session";

/** The player session token from the httpOnly cookie (never readable by page scripts). */
export function sessionToken(request: Request): string | null {
  const cookie = request.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return decodeURIComponent(v.join("=")) || null;
  }
  return null;
}

export function sessionCookie(request: Request, token: string | null, maxAgeSeconds: number): string {
  const secure = process.env.ARENA_COOKIE_SECURE === "1" || new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
  const value = token ? encodeURIComponent(token) : "";
  return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${token ? maxAgeSeconds : 0}${secure ? "; Secure" : ""}`;
}

/** "owner" in deployment: every page and route needs the owner's session. */
export function accessMode(): "owner" | "open" {
  return process.env.ARENA_ACCESS_MODE === "owner" ? "owner" : "open";
}

/** In owner mode: refuse unless the request carries a valid owner session (checked with the arena). */
export async function requireOwner(request: Request): Promise<Response | null> {
  if (accessMode() !== "owner") return null;
  const token = sessionToken(request);
  if (!token) return Response.json({ error: "sign in required" }, { status: 401 });
  const r = await internal("me", { token });
  return r.status === 200 ? null : Response.json({ error: "sign in required" }, { status: 401 });
}

/** The client address as seen by the reverse proxy (for login rate limiting only). */
export function clientAddress(request: Request): string {
  return (request.headers.get("x-real-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0] ?? "unknown").trim().slice(0, 64);
}
