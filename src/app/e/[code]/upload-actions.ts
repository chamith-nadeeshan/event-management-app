"use server";

import { sha256Hex, slimOriginal } from "@/lib/image-slim";
import { ACCEPTED_TYPES, MAX_UPLOAD_BYTES, makeDerivatives, type AcceptedType } from "@/lib/media";
import { readGuestTokens } from "@/lib/guest-session";
import { deleteObjects, getObjectBytes, objectSize, putObject, signUpload } from "@/lib/r2";
import { createAdminClient } from "@/lib/supabase/admin";

// Guest upload steps (supabase/migrations/20261209020000_media_assets.sql).
// The browser asks for a slot, PUTs the file to R2 with the signed URL, then
// asks the server to finish. Every check happens here or in the database;
// nothing the browser says about the file is trusted.

type Failure = { ok: false; error: string; final?: boolean; sessionInvalid?: boolean };

export type ReserveResult = { ok: true; mediaId: string; uploadUrl: string; remaining: number } | Failure;

export type CompleteResult = { ok: true } | Failure;

// The database raises these codes as the error message. `final` errors won't
// go away on retry.
const ERRORS: Record<string, { error: string; final?: boolean }> = {
  GUEST_SESSION_INVALID: { error: "Your guest session has ended. Reload the page to join again.", final: true },
  EVENT_PAUSED: { error: "The organizer has paused photo sharing.", final: true },
  EVENT_CLOSED: { error: "This event is closed to new photos.", final: true },
  EVENT_UNAVAILABLE: { error: "This event is no longer accepting photos.", final: true },
  UNSUPPORTED_TYPE: { error: "Only JPEG and PNG photos are supported.", final: true },
  FILE_TOO_LARGE: { error: "This photo is over 20 MB.", final: true },
  EMPTY_FILE: { error: "This file is empty.", final: true },
  ALLOWANCE_USED: { error: "You've used all your photos for this event.", final: true },
  UPLOAD_EXPIRED: { error: "This upload took too long. Try again." },
  DUPLICATE_PHOTO: { error: "This photo is already in the event.", final: true },
};

const CODE_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function mapError(error: { code?: string; message: string } | null, context: string): Failure {
  const known = error ? ERRORS[error.message] : undefined;
  if (!known) console.error(`${context} failed`, error?.code, error?.message);
  return {
    ok: false,
    ...(known ?? { error: "Something went wrong. Try again." }),
    sessionInvalid: error?.message === "GUEST_SESSION_INVALID" || undefined,
  };
}

/**
 * Runs [fn] with each of the browser's guest tokens (it may have joined
 * several events) until one belongs to [code]'s event.
 */
async function withGuestToken<T extends { ok: true } | Failure>(
  code: string,
  fn: (token: string) => Promise<T | Failure>,
): Promise<T | Failure> {
  if (!CODE_PATTERN.test(code)) return mapError({ message: "EVENT_UNAVAILABLE" }, "upload");
  let last: T | Failure = mapError({ message: "GUEST_SESSION_INVALID" }, "upload");
  for (const token of await readGuestTokens()) {
    last = await fn(token);
    if (last.ok || !last.sessionInvalid) return last;
  }
  return last;
}

/** events/E/originals/M.jpg -> events/E/<kind>/M.webp */
function derivedKey(originalKey: string, kind: "thumbnails" | "optimized") {
  return originalKey.replace("/originals/", `/${kind}/`).replace(/\.[a-z]+$/, ".webp");
}

export async function reserveUpload(
  code: string,
  file: { type: string; size: number; retryId?: string },
): Promise<ReserveResult> {
  if (!ACCEPTED_TYPES.includes(file.type as AcceptedType)) return mapError({ message: "UNSUPPORTED_TYPE" }, "reserve");
  if (!Number.isInteger(file.size) || file.size < 1) return mapError({ message: "EMPTY_FILE" }, "reserve");
  if (file.size > MAX_UPLOAD_BYTES) return mapError({ message: "FILE_TOO_LARGE" }, "reserve");
  const retryId = file.retryId && UUID_PATTERN.test(file.retryId) ? file.retryId : null;

  return withGuestToken(code, async (token): Promise<ReserveResult> => {
    const { data, error } = await createAdminClient().rpc("reserve_guest_upload", {
      p_code: code,
      p_token: token,
      p_mime_type: file.type,
      p_byte_size: file.size,
      p_retry_id: retryId,
    });
    const row = (data as { media_id: string; original_key: string; remaining: number }[] | null)?.[0];
    if (error || !row) return mapError(error, "reserve_guest_upload");
    return {
      ok: true,
      mediaId: row.media_id,
      uploadUrl: await signUpload(row.original_key, file.type, file.size),
      remaining: row.remaining,
    };
  });
}

export async function completeUpload(code: string, mediaId: string): Promise<CompleteResult> {
  if (!UUID_PATTERN.test(mediaId)) return mapError({ message: "UPLOAD_EXPIRED" }, "complete");

  return withGuestToken(code, async (token): Promise<CompleteResult> => {
    const db = createAdminClient();
    const { data, error } = await db.rpc("get_pending_guest_upload", {
      p_code: code,
      p_token: token,
      p_media_id: mediaId,
    });
    const pending = (data as { mime_type: AcceptedType; byte_size: number; original_key: string }[] | null)?.[0];
    if (error || !pending) return mapError(error, "get_pending_guest_upload");

    // Not there (yet): the transfer failed. Keep the reservation for a retry.
    const size = await objectSize(pending.original_key);
    if (size === null) return { ok: false, error: "The upload didn't finish. Try again." };

    const fail = async (reason: string) => {
      console.warn("Rejected upload", mediaId, reason);
      await deleteObjects([pending.original_key]);
      await db.rpc("mark_media_failed", { p_media_id: mediaId });
      return { ok: false as const, error: "This file isn't a photo we can use.", final: true };
    };
    // The signed URL fixes the size, so a mismatch means something is wrong.
    if (size !== pending.byte_size) return fail(`size ${size} != ${pending.byte_size}`);

    const uploaded = await getObjectBytes(pending.original_key);
    let derivatives;
    try {
      derivatives = await makeDerivatives(uploaded, pending.mime_type);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    // Lossless savings (same pixels; see lib/image-slim.ts). The checksum of
    // what we store detects the same photo uploaded twice to this event.
    const original = await slimOriginal(uploaded, pending.mime_type);
    const checksum = sha256Hex(original.bytes);
    if (original.changed) await putObject(pending.original_key, original.bytes, pending.mime_type);

    // Write the copies first, so a photo is never marked ready without them.
    // Same layout the database uses (media_key()); checked below.
    const thumbnailKey = derivedKey(pending.original_key, "thumbnails");
    const optimizedKey = derivedKey(pending.original_key, "optimized");
    await Promise.all([
      putObject(thumbnailKey, derivatives.thumbnail, "image/webp"),
      putObject(optimizedKey, derivatives.optimized, "image/webp"),
    ]);

    const ready = await db.rpc("mark_media_ready", {
      p_media_id: mediaId,
      p_width: derivatives.width,
      p_height: derivatives.height,
      p_checksum: checksum,
      p_stored_bytes: original.bytes.length,
    });
    const keys = (ready.data as { thumbnail_key: string; optimized_key: string }[] | null)?.[0];
    if (ready.error || !keys) {
      const message = ready.error?.message;
      // Duplicate or event deleted meanwhile: nothing of this upload is kept.
      if (message === "DUPLICATE_PHOTO" || message === "EVENT_UNAVAILABLE") {
        await deleteObjects([pending.original_key, thumbnailKey, optimizedKey]);
        await db.rpc("mark_media_failed", { p_media_id: mediaId });
      } else {
        await deleteObjects([thumbnailKey, optimizedKey]);
      }
      return mapError(ready.error, "mark_media_ready");
    }
    if (keys.thumbnail_key !== thumbnailKey || keys.optimized_key !== optimizedKey) {
      console.error("Derived key mismatch", keys, thumbnailKey, optimizedKey);
    }
    return { ok: true };
  });
}
