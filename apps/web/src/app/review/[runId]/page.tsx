import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ReviewGame } from "@/components/Review";
import { SESSION_COOKIE, accessMode, internal } from "@/lib/operator";

export const dynamic = "force-dynamic";

export default async function ReviewGamePage({ params }: { params: Promise<{ runId: string }> }) {
  if (accessMode() === "owner") {
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    if (!token || (await internal("me", { token })).status !== 200) redirect("/login");
  }
  const { runId } = await params;
  return <ReviewGame runId={runId} />;
}
