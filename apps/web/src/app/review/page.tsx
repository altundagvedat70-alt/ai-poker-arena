import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ReviewList } from "@/components/Review";
import { SESSION_COOKIE, accessMode, internal } from "@/lib/operator";

export const dynamic = "force-dynamic";

export default async function ReviewPage() {
  if (accessMode() === "owner") {
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    if (!token || (await internal("me", { token })).status !== 200) redirect("/login");
  }
  return <ReviewList />;
}
