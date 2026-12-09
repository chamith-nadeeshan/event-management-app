"use server";

import { after } from "next/server";
import { ACCEPTED_TYPES, MAX_UPLOAD_BYTES, type AcceptedType } from "@/lib/media";
import { readGuestTokens } from "@/lib/guest-session";
import { claimAndProcess, MAX_ATTEMPTS } from "@/lib/process-upload";
import { deleteObjects, objectSize, signUpload } from "@/lib/r2";
import { TOO_MANY, withinLimit } from "@/lib/rate-limit";
import { createAdminClient } from "@/lib/supabase/admin";

// Guest upload steps (supabase/migrations/20261209020000_media_assets.sql and
// 20261210000000_background_processing_rate_limits.sql). The browser asks for
// a slot, PUTs the file to R2 with the signed URL, then asks the server to
// finish: the server checks the file arrived and answers at once; thumbnails,
// slimming and the duplicate check run after the response (lib/process-upload)
// and the browser follows along with getUploadStatus. Every check happens here
// or in the database; nothing the browser says about the file is trusted.

type Failure = { ok: false; error: string; final?: boolean; sessionInvalid?: boolean };

export type ReserveResult = { ok: true; mediaId: string; uploadUrl: string; remaining: number } | Failure;

export type CompleteResult = { ok: true } | Failure;

export type UploadStatus = { ok: true; state: "processing" | "ready" } | Failure;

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
  NOT_A_PHOTO: { error: "This file isn't a photo we can use.", final: true },
  PROCESSING_FAILED: { error: "We couldn't process this photo. Try adding it again.", final: true },
  RATE_LIMITED: { error: TOO_MANY },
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

export async function reserveUpload(
  code: string,
  file: { type: string; size: number; retryId?: string },
): Promise<ReserveResult> {
  if (!ACCEPTED_TYPES.includes(file.type as AcceptedType)) return mapError({ message: "UNSUPPORTED_TYPE" }, "reserve");
  if (!Number.isInteger(file.size) || file.size < 1) return mapError({ message: "EMPTY_FILE" }, "reserve");
  if (file.size > MAX_UPLOAD_BYTES) return mapError({ message: "FILE_TOO_LARGE" }, "reserve");
  const retryId = file.retryId && UUID_PATTERN.test(file.retryId) ? file.retryId : null;
  if (!(await withinLimit("reserve"))) return mapError({ message: "RATE_LIMITED" }, "reserve");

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
  if (!(await withinLimit("complete"))) return mapError({ message: "RATE_LIMITED" }, "complete");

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
    // The signed URL fixes the size, so a mismatch means something is wrong.
    if (size !== pending.byte_size) {
      console.warn("Rejected upload", mediaId, `size ${size} != ${pending.byte_size}`);
      await deleteObjects([pending.original_key]);
      await db.rpc("mark_media_failed", { p_media_id: mediaId, p_reason: "NOT_A_PHOTO" });
      return mapError({ message: "NOT_A_PHOTO" }, "complete");
    }

    // Answer now; process after the response. A second call while it runs
    // (retry, double click) claims nothing and changes nothing.
    after(() => processInBackground(mediaId));
    return { ok: true };
  });
}

async function processInBackground(mediaId: string) {
  try {
    await claimAndProcess(mediaId);
  } catch (e) {
    console.error("Background processing crashed", mediaId, e);
  }
}

/**
 * Where an upload stands. Restarts processing that stalled (the server
 * running it stopped), up to three attempts in all.
 */
export async function getUploadStatus(code: string, mediaId: string): Promise<UploadStatus> {
  if (!UUID_PATTERN.test(mediaId)) return mapError({ message: "UPLOAD_EXPIRED" }, "status");

  return withGuestToken(code, async (token): Promise<UploadStatus> => {
    const { data, error } = await createAdminClient().rpc("get_guest_upload_status", {
      p_code: code,
      p_token: token,
      p_media_id: mediaId,
    });
    type Row = {
      status: string;
      failure_reason: string | null;
      processing_started_at: string | null;
      processing_attempts: number;
    };
    const row = (data as Row[] | null)?.[0];
    if (error || !row) return mapError(error, "get_guest_upload_status");

    if (row.status === "ready") return { ok: true, state: "ready" };
    if (row.status === "failed") {
      return mapError({ message: row.failure_reason ?? "PROCESSING_FAILED" }, "status");
    }
    const started = row.processing_started_at ? Date.parse(row.processing_started_at) : null;
    if (started !== null && Date.now() - started > 120_000 && row.processing_attempts < MAX_ATTEMPTS) {
      after(() => processInBackground(mediaId));
    }
    return { ok: true, state: "processing" };
  });
}
