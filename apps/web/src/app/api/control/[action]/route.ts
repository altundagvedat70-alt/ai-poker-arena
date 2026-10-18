import { forward, rejectCrossSite, requireOwner } from "@/lib/operator";

const ACTIONS = new Set(["start", "pause", "resume", "stop", "probe"]);

export async function POST(request: Request, context: { params: Promise<{ action: string }> }): Promise<Response> {
  const denied = rejectCrossSite(request) ?? (await requireOwner(request));
  if (denied) return denied;
  const { action } = await context.params;
  if (!ACTIONS.has(action)) return Response.json({ error: "unknown control" }, { status: 404 });
  const body = await request.text();
  if (body.length > 4_096) return Response.json({ error: "request too large" }, { status: 413 });
  return forward(`/api/control/${action}`, { method: "POST", body: body || "{}" });
}
