import { internal, sessionToken } from "@/lib/operator";

/** Who is signed in (display name only). */
export async function GET(request: Request): Promise<Response> {
  const token = sessionToken(request);
  if (!token) return Response.json({ signedIn: false }, { headers: { "cache-control": "no-store" } });
  const r = await internal("me", { token });
  if (r.status !== 200) return Response.json({ signedIn: false }, { headers: { "cache-control": "no-store" } });
  return Response.json({ signedIn: true, displayName: r.body.displayName, expiresAt: r.body.expiresAt }, { headers: { "cache-control": "no-store" } });
}
