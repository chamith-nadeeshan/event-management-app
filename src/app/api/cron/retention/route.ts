import { timingSafeEqual } from "node:crypto";
import { serverSecret } from "@/lib/env";
import { deleteObjects, deletePrefix } from "@/lib/r2";
import { createAdminClient } from "@/lib/supabase/admin";

// Free-plan media deletion and abandoned-upload clean-up
// (supabase/migrations/20261209030000_storage_retention.sql).
// Called on a schedule (vercel.json) with "Authorization: Bearer $CRON_SECRET";
// safe to run repeatedly or concurrently.

export const maxDuration = 60;

function authorized(request: Request): boolean {
  const expected = Buffer.from(`Bearer ${serverSecret("CRON_SECRET")}`);
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function GET(request: Request) {
  if (!authorized(request)) return new Response("Unauthorized", { status: 401 });

  const db = createAdminClient();
  const report = { eventsDeleted: 0, objectsDeleted: 0, abandonedUploads: 0, errors: [] as string[] };

  // 1. Free events past their deletion date.
  const claimed = await db.rpc("claim_expired_events", { p_limit: 20 });
  if (claimed.error) return Response.json({ error: claimed.error.message }, { status: 500 });
  for (const { event_id: eventId } of (claimed.data ?? []) as { event_id: string }[]) {
    try {
      report.objectsDeleted += await deletePrefix(`events/${eventId}/`);
      const done = await db.rpc("finish_event_media_deletion", { p_event_id: eventId });
      if (done.error) throw new Error(done.error.message);
      report.eventsDeleted++;
    } catch (error) {
      // Left claimed; claim_expired_events retries it after an hour.
      report.errors.push(`${eventId}: ${error instanceof Error ? error.message : error}`);
    }
  }

  // 2. Reservations abandoned for over an hour: remove any bytes that arrived.
  const abandoned = await db.rpc("list_abandoned_uploads", { p_limit: 200 });
  const rows = (abandoned.data ?? []) as { media_id: string; original_key: string }[];
  if (rows.length > 0) {
    await deleteObjects(rows.map((r) => r.original_key));
    for (const r of rows) await db.rpc("mark_media_failed", { p_media_id: r.media_id });
    report.abandonedUploads = rows.length;
  }

  if (report.errors.length > 0) console.error("Retention run errors", report.errors);
  return Response.json(report, { status: report.errors.length > 0 ? 500 : 200 });
}
