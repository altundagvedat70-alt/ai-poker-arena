import { clientAddress, internal, rejectCrossSite, sessionCookie } from "@/lib/operator";

/** Owner sign-in (deployment): the passphrase is checked by the arena (scrypt, rate limited). */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request);
  if (denied) return denied;
  const body = (await request.json().catch(() => null)) as { passphrase?: unknown } | null;
  const r = await internal("owner-login", { passphrase: body?.passphrase, client: clientAddress(request) });
  if (r.status !== 200) {
    const { error, attemptsLeft, retryAfterSeconds } = r.body as { error?: string; attemptsLeft?: number; retryAfterSeconds?: number };
    const headers: Record<string, string> = { "cache-control": "no-store" };
    if (typeof retryAfterSeconds === "number") headers["retry-after"] = String(retryAfterSeconds);
    return Response.json(
      { error: error ?? "sign-in failed", ...(typeof attemptsLeft === "number" ? { attemptsLeft } : {}), ...(typeof retryAfterSeconds === "number" ? { retryAfterSeconds } : {}) },
      { status: r.status, headers },
    );
  }
  const maxAge = Math.max(60, Math.floor((Number(r.body.expiresAt) - Date.now()) / 1000));
  return Response.json(
    { displayName: r.body.displayName },
    { headers: { "set-cookie": sessionCookie(request, String(r.body.token), maxAge), "cache-control": "no-store" } },
  );
}
