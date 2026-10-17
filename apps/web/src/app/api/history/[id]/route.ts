import { forwardPublic } from "@/lib/arena-public";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  if (!/^[\w:.-]{1,120}$/.test(id)) return Response.json({ error: "bad hand id" }, { status: 400 });
  return forwardPublic(`/api/hands/${encodeURIComponent(id)}`);
}
