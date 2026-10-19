import { forward, rejectCrossSite, requireOwner } from "@/lib/operator";

/** Finished games for the owner's review (owner-only; never the game in progress). */
export async function GET(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request) ?? (await requireOwner(request));
  if (denied) return denied;
  const limit = Math.min(100, Math.max(1, Number(new URL(request.url).searchParams.get("limit") ?? 30) || 30));
  return forward(`/api/review?limit=${limit}`, { method: "GET" });
}
