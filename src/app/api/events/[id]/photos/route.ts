import { signDownload } from "@/lib/r2";
import { TOO_MANY, withinLimit } from "@/lib/rate-limit";
import { apiError, clientForBearer, UUID_PATTERN } from "@/lib/supabase/bearer";

// Organizer gallery for the mobile app: the event's ready photos, newest
// first, with 1-hour signed R2 URLs. Auth: "Authorization: Bearer <Supabase
// access token>"; list_event_media checks the caller owns the event.
// Query: guest=<guest id>, limit (1-200, default 60), and for the next page
// the beforeAt/beforeId from the previous response's `next`.

const URL_TTL_SECONDS = 3600;

type Row = {
  id: string;
  guest_id: string | null;
  guest_name: string | null;
  completed_at: string;
  width: number | null;
  height: number | null;
  mime_type: string;
  stored_bytes: number;
  original_key: string;
  thumbnail_key: string;
  optimized_key: string;
};

export async function GET(request: Request, ctx: RouteContext<"/api/events/[id]/photos">) {
  const db = clientForBearer(request);
  if (!db) return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
  if (!(await withinLimit("galleryApi", request.headers))) {
    return Response.json({ error: "RATE_LIMITED", message: TOO_MANY }, { status: 429, headers: { "Retry-After": "60" } });
  }

  const { id } = await ctx.params;
  const query = new URL(request.url).searchParams;
  const guest = query.get("guest");
  const beforeAt = query.get("beforeAt");
  const beforeId = query.get("beforeId");
  const limit = Math.min(200, Math.max(1, Number(query.get("limit")) || 60));
  if (
    !UUID_PATTERN.test(id) ||
    (guest && !UUID_PATTERN.test(guest)) ||
    (beforeId && !UUID_PATTERN.test(beforeId)) ||
    (beforeAt && Number.isNaN(Date.parse(beforeAt)))
  ) {
    return Response.json({ error: "BAD_REQUEST" }, { status: 400 });
  }

  const { data, error } = await db.rpc("list_event_media", {
    p_event_id: id,
    p_guest_id: guest,
    p_before_at: beforeAt,
    p_before_id: beforeId,
    p_limit: limit,
  });
  if (error) return apiError(error);

  const rows = (data ?? []) as Row[];
  const photos = await Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      guestId: r.guest_id,
      guestName: r.guest_name,
      uploadedAt: r.completed_at,
      width: r.width,
      height: r.height,
      mimeType: r.mime_type,
      bytes: r.stored_bytes,
      thumbnailUrl: await signDownload(r.thumbnail_key, URL_TTL_SECONDS),
      previewUrl: await signDownload(r.optimized_key, URL_TTL_SECONDS),
      originalUrl: await signDownload(r.original_key, URL_TTL_SECONDS),
    })),
  );
  const last = rows.at(-1);
  return Response.json(
    {
      photos,
      next: rows.length === limit && last ? { beforeAt: last.completed_at, beforeId: last.id } : null,
      expiresInSeconds: URL_TTL_SECONDS,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
