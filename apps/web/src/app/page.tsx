import { Arena } from "@/components/Arena";

// Read the public socket address at request time (it is not a secret).
export const dynamic = "force-dynamic";

export default function Page() {
  const wsUrl = process.env.ARENA_PUBLIC_WS_URL ?? "ws://127.0.0.1:4100/live";
  return <Arena wsUrl={wsUrl} />;
}
