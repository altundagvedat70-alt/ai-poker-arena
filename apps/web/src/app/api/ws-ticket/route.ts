import { internal, rejectCrossSite, sessionToken } from "@/lib/operator";

/** A single-use, 60-second ticket that binds one WebSocket connection to the signed-in player. */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request);
  if (denied) return denied;
  const token = sessionToken(request);
  if (!token) return Response.json({ error: "not signed in" }, { status: 401 });
  const r = await internal("ticket", { token });
  if (r.status !== 200) return Response.json({ error: "not signed in" }, { status: 401 });
  return Response.json({ ticket: r.body.ticket }, { headers: { "cache-control": "no-store" } });
}
