import { sha256Hex, slimOriginal } from "@/lib/image-slim";
import { makeDerivatives, type AcceptedType } from "@/lib/media";
import { deleteObjects, getObjectBytes, putObject } from "@/lib/r2";
import { createAdminClient } from "@/lib/supabase/admin";

// Turns an uploaded original into a ready photo: thumbnails, lossless
// slimming, duplicate check. Runs after the guest's request has been answered
// (completeUpload → after()) and from the daily job for stalled uploads.
// Progress is recorded by claim_media_processing (migration 20261210000000),
// so a run that dies is retried; after 3 attempts the upload fails.

export const MAX_ATTEMPTS = 3;

type Claimed = { media_id: string; mime_type: AcceptedType; byte_size: number; original_key: string; attempt: number };

/** events/E/originals/M.jpg -> events/E/<kind>/M.webp (the database's media_key()). */
export function derivedKey(originalKey: string, kind: "thumbnails" | "optimized") {
  return originalKey.replace("/originals/", `/${kind}/`).replace(/\.[a-z]+$/, ".webp");
}

/**
 * Claims [mediaId] for processing (first run, or a retry once the last run
 * is [staleSeconds] old) and processes it. Returns false if it wasn't claimed
 * (someone else is on it, it's finished, or out of attempts).
 */
export async function claimAndProcess(mediaId: string, staleSeconds = 120): Promise<boolean> {
  const db = createAdminClient();
  const { data, error } = await db.rpc("claim_media_processing", {
    p_media_id: mediaId,
    p_stale_seconds: staleSeconds,
  });
  const claimed = (data as Claimed[] | null)?.[0];
  if (error) console.error("claim_media_processing failed", error.code, error.message);
  if (!claimed) return false;
  await processClaimed(claimed);
  return true;
}

async function processClaimed(upload: Claimed) {
  const db = createAdminClient();
  const id = upload.media_id;
  const thumbnailKey = derivedKey(upload.original_key, "thumbnails");
  const optimizedKey = derivedKey(upload.original_key, "optimized");

  const fail = async (reason: string, keys: string[]) => {
    try {
      await deleteObjects(keys);
    } catch (e) {
      console.error("R2 delete failed for rejected upload", id, e);
    }
    const { error } = await db.rpc("mark_media_failed", { p_media_id: id, p_reason: reason });
    if (error) console.error("mark_media_failed failed", id, error.message);
  };

  try {
    const uploaded = await getObjectBytes(upload.original_key);
    let derivatives;
    try {
      derivatives = await makeDerivatives(uploaded, upload.mime_type);
    } catch (e) {
      console.warn("Rejected upload", id, e instanceof Error ? e.message : e);
      return fail("NOT_A_PHOTO", [upload.original_key]);
    }

    // Lossless savings (same pixels; lib/image-slim.ts). The checksum of what
    // is stored detects the same photo uploaded twice to this event.
    const original = await slimOriginal(uploaded, upload.mime_type);
    const checksum = sha256Hex(original.bytes);
    if (original.changed) await putObject(upload.original_key, original.bytes, upload.mime_type);

    // Copies first, so a photo is never marked ready without them.
    await Promise.all([
      putObject(thumbnailKey, derivatives.thumbnail, "image/webp"),
      putObject(optimizedKey, derivatives.optimized, "image/webp"),
    ]);

    const ready = await db.rpc("mark_media_ready", {
      p_media_id: id,
      p_width: derivatives.width,
      p_height: derivatives.height,
      p_checksum: checksum,
      p_stored_bytes: original.bytes.length,
    });
    if (ready.error) {
      const reason = ready.error.message;
      if (reason === "DUPLICATE_PHOTO" || reason === "EVENT_UNAVAILABLE") {
        return fail(reason, [upload.original_key, thumbnailKey, optimizedKey]);
      }
      throw ready.error;
    }
  } catch (e) {
    // Transient (storage or database hiccup): left claimed, so it's retried
    // once stale, unless this was the last attempt.
    console.error(`Processing ${id} failed (attempt ${upload.attempt}/${MAX_ATTEMPTS})`, e);
    if (upload.attempt >= MAX_ATTEMPTS) {
      await fail("PROCESSING_FAILED", [upload.original_key, thumbnailKey, optimizedKey]);
    }
  }
}
