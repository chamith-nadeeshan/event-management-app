import { createClient } from "@supabase/supabase-js";
import { supabaseEnv } from "@/lib/env";

/**
 * Supabase client acting as the user whose access token came in the request
 * (mobile app → web API). PostgREST verifies the token, so database
 * functions see that user as auth.uid(). Returns null without a token.
 */
export function clientForBearer(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer (\S+)$/.exec(header);
  if (!match) return null;
  const { url, key } = supabaseEnv();
  return createClient(url, key, {
    global: { headers: { Authorization: `Bearer ${match[1]}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** Maps a PostgREST error from a user-token call to an HTTP response. */
export function apiError(error: { code?: string; message: string }) {
  // Expired or invalid token.
  if (error.code === "PGRST301" || error.code === "PGRST303" || /jwt/i.test(error.message)) {
    return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }
  if (error.message === "NOT_AUTHENTICATED") return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
  if (error.message === "EVENT_NOT_FOUND" || error.message === "PHOTO_NOT_FOUND") {
    return Response.json({ error: error.message }, { status: 404 });
  }
  // Missing column/function/table: a migration in supabase/migrations wasn't run.
  if (error.code === "42703" || error.code === "42883" || error.code === "42P01" || error.code === "PGRST202") {
    console.error("Database not migrated:", error.code, error.message);
    return Response.json({ error: "MIGRATION_MISSING" }, { status: 503 });
  }
  console.error("API database error", error.code, error.message);
  return Response.json({ error: "SERVER_ERROR" }, { status: 500 });
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
