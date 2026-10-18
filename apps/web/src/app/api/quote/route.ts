import { forward, rejectCrossSite, requireOwner } from "@/lib/operator";

export async function GET(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request) ?? (await requireOwner(request));
  if (denied) return denied;
  const url = new URL(request.url);
  const hands = Number(url.searchParams.get("hands"));
  const maxUsd = Number(url.searchParams.get("maxUsd"));
  if (!Number.isFinite(hands) || !Number.isFinite(maxUsd)) return Response.json({ error: "hands and maxUsd are required" }, { status: 400 });
  return forward(`/api/quote?hands=${encodeURIComponent(hands)}&maxUsd=${encodeURIComponent(maxUsd)}`, { method: "GET" });
}
