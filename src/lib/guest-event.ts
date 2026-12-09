import { cache } from "react";
import { createClient } from "@/lib/supabase/server";

/** What a guest link may reveal (public.get_guest_event, PRD 5.4). */
export type GuestEvent = {
  name: string;
  event_type: string;
  description: string | null;
  location_text: string | null;
  timezone: string;
  starts_local: string; // wall-clock in `timezone`, no offset
  ends_local: string;
  status: "scheduled" | "open" | "paused" | "closed";
};

// Codes are 22 base64url characters (supabase/migrations/20261209000000_event_access_codes.sql).
const CODE_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/**
 * The event behind a guest code, or null for an unknown, replaced or
 * unavailable link. Cached per request so metadata and page share one call.
 */
export const getGuestEvent = cache(async (code: string): Promise<GuestEvent | null> => {
  if (!CODE_PATTERN.test(code)) return null;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("get_guest_event", { p_code: code });
  if (error) {
    // Unknown codes return no row, not an error: this is an outage or a missing migration.
    throw new Error(`get_guest_event failed: ${error.code} ${error.message}`);
  }
  const rows = (data ?? []) as GuestEvent[];
  return rows[0] ?? null;
});

/** Formats a zone-less wall-clock timestamp exactly as written (no conversion). */
export function formatWallClock(value: string, options: Intl.DateTimeFormatOptions): string {
  const date = new Date(`${value.replace(" ", "T")}Z`);
  return new Intl.DateTimeFormat("en", { ...options, timeZone: "UTC" }).format(date);
}

export type GuestSession = {
  guest_id: string;
  display_name: string;
  status: "active" | "removed";
  photos_per_guest: number;
};

/** This browser's guest record for the event behind [code], if it joined. */
export const getGuestSession = cache(
  async (code: string, tokens: string[]): Promise<GuestSession | null> => {
    if (!CODE_PATTERN.test(code) || tokens.length === 0) return null;
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("get_guest_session", {
      p_code: code,
      p_tokens: tokens,
    });
    if (error) throw new Error(`get_guest_session failed: ${error.code} ${error.message}`);
    return ((data ?? []) as GuestSession[])[0] ?? null;
  },
);
