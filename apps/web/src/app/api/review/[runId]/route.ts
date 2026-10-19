import { forward, rejectCrossSite, requireOwner } from "@/lib/operator";

/** One finished game: every hole card, every action with the model's reasoning, and statistics. Owner-only. */
export async function GET(request: Request, context: { params: Promise<{ runId: string }> }): Promise<Response> {
  const denied = rejectCrossSite(request) ?? (await requireOwner(request));
  if (denied) return denied;
  const { runId } = await context.params;
  if (!/^[a-z]+-\d{6,20}$/.test(runId)) return Response.json({ error: "invalid game id" }, { status: 400 });
  return forward(`/api/review/${runId}`, { method: "GET" });
}
