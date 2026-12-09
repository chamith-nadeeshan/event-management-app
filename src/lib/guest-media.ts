import { readGuestTokens } from "@/lib/guest-session";
import { signDownload } from "@/lib/r2";
import { createAdminClient } from "@/lib/supabase/admin";

const UPLOAD_ENV = [
  "SUPABASE_SECRET_KEY",
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
] as const;

/** Upload needs the server secrets (see .env.example); missing ones are listed. */
export function missingUploadConfig(): string[] {
  return UPLOAD_ENV.filter((name) => !process.env[name]);
}

export type GuestPhotos = {
  remaining: number;
  photos: { id: string; url: string }[];
};

/** This browser's photos for [code]'s event, with 10-minute thumbnail URLs. */
export async function listGuestPhotos(code: string): Promise<GuestPhotos | null> {
  const db = createAdminClient();
  for (const token of await readGuestTokens()) {
    const { data, error } = await db.rpc("list_guest_media", { p_code: code, p_token: token });
    if (error?.message === "GUEST_SESSION_INVALID") continue;
    if (error) throw new Error(`list_guest_media failed: ${error.code} ${error.message}`);
    const rows = (data ?? []) as { media_id: string | null; thumbnail_key: string | null; remaining: number }[];
    const photos = await Promise.all(
      rows
        .filter((r) => r.media_id && r.thumbnail_key)
        .map(async (r) => ({ id: r.media_id!, url: await signDownload(r.thumbnail_key!) })),
    );
    return { remaining: Math.max(0, rows[0]?.remaining ?? 0), photos };
  }
  return null;
}
