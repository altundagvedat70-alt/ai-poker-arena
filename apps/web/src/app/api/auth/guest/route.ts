import { accessMode, internal, rejectCrossSite, sessionCookie } from "@/lib/operator";

/** Guest sign-in (local development authentication): a display name, then a session cookie. */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request);
  if (denied) return denied;
  if (accessMode() === "owner") return Response.json({ error: "This arena is owner-only." }, { status: 403 });
  const body = (await request.json().catch(() => null)) as { displayName?: unknown } | null;
  const r = await internal("players", { displayName: body?.displayName });
  if (r.status !== 200) return Response.json({ error: r.body.error ?? "sign-in failed" }, { status: r.status });
  const maxAge = Math.max(60, Math.floor((Number(r.body.expiresAt) - Date.now()) / 1000));
  // The token goes into an httpOnly cookie only; the response body never contains it.
  return Response.json(
    { displayName: r.body.displayName, expiresAt: r.body.expiresAt },
    { headers: { "set-cookie": sessionCookie(request, String(r.body.token), maxAge), "cache-control": "no-store" } },
  );
}
