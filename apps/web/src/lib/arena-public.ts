import "server-only";

/*
 * Read-only proxy to the arena's public endpoints (saved hand history).
 * No operator token is attached: these routes serve only completed hands'
 * public events and decision timing and cost.
 */

const ARENA = process.env.ARENA_HTTP_URL ?? "http://127.0.0.1:4100";

export async function forwardPublic(path: string): Promise<Response> {
  try {
    const res = await fetch(`${ARENA}${path}`, { cache: "no-store" });
    return new Response(await res.text(), { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "The arena server is not reachable." }, { status: 502 });
  }
}
