import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { createAdminClient } from "@/lib/supabase/admin";

// Fixed-window limits kept in Supabase (hit_rate_limit, migration
// 20261210000000). Guests at one venue can share an IP address (venue Wi-Fi,
// mobile carriers), so the per-network limits are generous: they stop floods,
// not individual people.
export const LIMITS = {
  join: { limit: 60, windowSeconds: 600 },
  reserve: { limit: 300, windowSeconds: 600 },
  complete: { limit: 300, windowSeconds: 600 },
  galleryApi: { limit: 600, windowSeconds: 600 },
} as const;

/** The client's address as Vercel reports it ("local" in development). */
export function clientIp(source: Headers): string {
  const forwarded = source.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || source.get("x-real-ip") || "local";
}

/**
 * Counts one hit for [name] from this network; false once over the limit.
 * Addresses are hashed before they're stored. If the limiter itself fails
 * (e.g. the database is unreachable) the request is allowed and logged.
 */
export async function withinLimit(name: keyof typeof LIMITS, source?: Headers): Promise<boolean> {
  const ip = clientIp(source ?? (await headers()));
  const bucket = `${name}:${createHash("sha256").update(ip).digest("hex").slice(0, 32)}`;
  const { limit, windowSeconds } = LIMITS[name];
  try {
    const { data, error } = await createAdminClient().rpc("hit_rate_limit", {
      p_bucket: bucket,
      p_limit: limit,
      p_window_seconds: windowSeconds,
    });
    if (error) throw error;
    if (data === false) console.warn("Rate limited", name);
    return data !== false;
  } catch (e) {
    console.error("Rate limiter unavailable; allowing request", e);
    return true;
  }
}

export const TOO_MANY = "Too many attempts from your network. Wait a few minutes and try again.";
