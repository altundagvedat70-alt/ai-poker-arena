import { forward, rejectCrossSite, requireOwner } from "@/lib/operator";

/** Re-check OpenRouter's public model catalog now (free; no key involved). Owner-only. */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectCrossSite(request) ?? (await requireOwner(request));
  if (denied) return denied;
  return forward("/api/lineup/catalog", { method: "POST", body: "{}" });
}
