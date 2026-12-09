import { createClient } from "@supabase/supabase-js";
import { serverSecret, supabaseEnv } from "@/lib/env";

/**
 * Supabase client with the project's secret key (service_role). Server only:
 * used for the guest upload functions, which browsers must not call directly
 * (supabase/migrations/20261209020000_media_assets.sql). Never import this
 * from a client component.
 */
export function createAdminClient() {
  return createClient(supabaseEnv().url, serverSecret("SUPABASE_SECRET_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
