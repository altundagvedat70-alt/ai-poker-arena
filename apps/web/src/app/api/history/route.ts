import { forwardPublic } from "@/lib/arena-public";
import { requireOwner } from "@/lib/operator";

export async function GET(request: Request): Promise<Response> {
  const denied = await requireOwner(request);
  if (denied) return denied;
  const url = new URL(request.url);
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20));
  const before = url.searchParams.get("before");
  const qs = new URLSearchParams({ limit: String(limit), ...(before && !Number.isNaN(Date.parse(before)) ? { before } : {}) });
  return forwardPublic(`/api/hands?${qs}`);
}
