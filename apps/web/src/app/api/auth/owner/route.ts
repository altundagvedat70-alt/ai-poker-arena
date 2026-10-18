import { clientAddress, internal, rejectCrossSite, sessionCookie } from "@/lib/operator";

/** Owner sign-in (deployment): the passphrase is checked by the arena (scrypt, rate limited). */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request);
  if (denied) return denied;
  const body = (await request.json().catch(() => null)) as { passphrase?: unknown } | null;
  const r = await internal("owner-login", { passphrase: body?.passphrase, client: clientAddress(request) });
  if (r.status !== 200) return Response.json({ error: r.body.error ?? "sign-in failed" }, { status: r.status, headers: { "cache-control": "no-store" } });
  const maxAge = Math.max(60, Math.floor((Number(r.body.expiresAt) - Date.now()) / 1000));
  return Response.json(
    { displayName: r.body.displayName },
    { headers: { "set-cookie": sessionCookie(request, String(r.body.token), maxAge), "cache-control": "no-store" } },
  );
}
