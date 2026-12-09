import { cookies } from "next/headers";

// One cookie holds the browser's guest tokens for every event it has joined
// (newest first), so a guest stays signed in after the organizer replaces the
// event link. httpOnly: page scripts can't read the tokens. The database
// stores only their hashes (supabase/migrations/20261209010000_event_guests.sql).
const COOKIE = "ep_guest";
const MAX_TOKENS = 20; // get_guest_session accepts at most 20
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export async function readGuestTokens(): Promise<string[]> {
  const value = (await cookies()).get(COOKIE)?.value ?? "";
  return value
    .split(".")
    .filter((t) => TOKEN_PATTERN.test(t))
    .slice(0, MAX_TOKENS);
}

export async function addGuestToken(token: string): Promise<void> {
  const tokens = [token, ...(await readGuestTokens()).filter((t) => t !== token)].slice(0, MAX_TOKENS);
  (await cookies()).set(COOKIE, tokens.join("."), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/e",
    maxAge: 60 * 60 * 24 * 180, // 180 days: long enough to come back after the event
  });
}
