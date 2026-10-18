import { forward, rejectCrossSite, requireOwner } from "@/lib/operator";

/** Estimate and check unsaved lineup settings (nothing is saved). Owner-only. */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request) ?? (await requireOwner(request));
  if (denied) return denied;
  const body = await request.text();
  if (body.length > 4_096) return Response.json({ error: "request too large" }, { status: 413 });
  return forward("/api/lineup/evaluate", { method: "POST", body: body || "{}" });
}
