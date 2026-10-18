import { forwardPublic } from "@/lib/arena-public";
import { requireOwner } from "@/lib/operator";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = await requireOwner(request);
  if (denied) return denied;
  const { id } = await context.params;
  if (!/^[\w:.-]{1,120}$/.test(id)) return Response.json({ error: "bad hand id" }, { status: 400 });
  return forwardPublic(`/api/hands/${encodeURIComponent(id)}`);
}
