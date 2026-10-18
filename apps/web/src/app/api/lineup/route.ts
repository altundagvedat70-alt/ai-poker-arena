import { forward, rejectCrossSite, requireOwner } from "@/lib/operator";

/** The owner's AI lineup (models per seat, effort, budgets). Owner-only; the arena validates and stores it. */
export async function GET(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request) ?? (await requireOwner(request));
  if (denied) return denied;
  return forward("/api/lineup", { method: "GET" });
}

export async function POST(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request) ?? (await requireOwner(request));
  if (denied) return denied;
  const body = await request.text();
  if (body.length > 4_096) return Response.json({ error: "request too large" }, { status: 413 });
  return forward("/api/lineup", { method: "POST", body: body || "{}" });
}
