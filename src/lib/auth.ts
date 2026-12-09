import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

export type CurrentUser = { id: string; email: string; displayName: string };

// Server-side guard for organizer pages. The proxy already redirects, this is defence in depth.
export async function requireUser(): Promise<CurrentUser> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const claims = data?.claims;
  if (!claims) redirect("/login");

  const email = typeof claims.email === "string" ? claims.email : "";
  const metaName = claims.user_metadata?.display_name;
  return {
    id: claims.sub,
    email,
    displayName: typeof metaName === "string" && metaName ? metaName : email.split("@")[0],
  };
}
