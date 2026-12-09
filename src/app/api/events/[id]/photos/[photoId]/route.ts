import { deleteObjects } from "@/lib/r2";
import { TOO_MANY, withinLimit } from "@/lib/rate-limit";
import { apiError, clientForBearer, UUID_PATTERN } from "@/lib/supabase/bearer";

// Organizer deletes one photo: the database row first (as the organizer, so
// ownership is checked), then the original and both copies in R2.
export async function DELETE(request: Request, ctx: RouteContext<"/api/events/[id]/photos/[photoId]">) {
  const db = clientForBearer(request);
  if (!db) return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
  if (!(await withinLimit("galleryApi", request.headers))) {
    return Response.json({ error: "RATE_LIMITED", message: TOO_MANY }, { status: 429, headers: { "Retry-After": "60" } });
  }

  const { photoId } = await ctx.params;
  if (!UUID_PATTERN.test(photoId)) return Response.json({ error: "BAD_REQUEST" }, { status: 400 });

  const { data, error } = await db.rpc("delete_event_media", { p_media_id: photoId });
  if (error) return apiError(error);

  const keys = ((data ?? []) as { original_key: string; thumbnail_key: string | null; optimized_key: string | null }[])
    .flatMap((r) => [r.original_key, r.thumbnail_key, r.optimized_key])
    .filter((k): k is string => Boolean(k));
  try {
    await deleteObjects(keys);
  } catch (e) {
    // The photo is already gone for everyone; log the leftover objects.
    console.error("R2 delete failed after photo deletion", keys, e);
  }
  return new Response(null, { status: 204 });
}
