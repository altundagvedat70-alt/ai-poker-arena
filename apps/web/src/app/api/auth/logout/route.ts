import { internal, rejectCrossSite, sessionCookie, sessionToken } from "@/lib/operator";

/** Sign out: revoke the session server-side (closing its live connections) and clear the cookie. */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request);
  if (denied) return denied;
  const token = sessionToken(request);
  if (token) await internal("revoke", { token });
  return Response.json({ signedIn: false }, { headers: { "set-cookie": sessionCookie(request, null, 0), "cache-control": "no-store" } });
}
