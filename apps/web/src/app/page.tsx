import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Arena } from "@/components/Arena";
import { SESSION_COOKIE, accessMode, internal } from "@/lib/operator";

// Read the public socket address at request time (it is not a secret).
export const dynamic = "force-dynamic";

export default async function Page() {
  const mode = accessMode();
  if (mode === "owner") {
    // Owner-only deployment: no page without a valid owner session.
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    if (!token || (await internal("me", { token })).status !== 200) redirect("/login");
  }
  const wsUrl = process.env.ARENA_PUBLIC_WS_URL ?? "ws://127.0.0.1:4100/live";
  return <Arena wsUrl={wsUrl} accessMode={mode} />;
}
