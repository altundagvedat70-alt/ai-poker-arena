import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { OwnerLogin } from "@/components/OwnerLogin";
import { SESSION_COOKIE, accessMode, internal } from "@/lib/operator";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  if (accessMode() !== "owner") redirect("/");
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token && (await internal("me", { token })).status === 200) redirect("/");
  return <OwnerLogin />;
}
