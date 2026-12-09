"use server";

import { refresh } from "next/cache";
import { z } from "zod";
import { addGuestToken } from "@/lib/guest-session";
import { TOO_MANY, withinLimit } from "@/lib/rate-limit";
import { createAdminClient } from "@/lib/supabase/admin";

export type JoinFormState = {
  error?: string;
  fieldErrors?: Partial<Record<"displayName" | "privacy", string>>;
  values?: { displayName?: string };
};

const joinSchema = z.object({
  displayName: z
    .string()
    .trim()
    .min(1, "Enter your name.")
    .max(60, "Use 60 characters or fewer."),
  privacy: z.literal("on", { error: "Please accept to continue." }),
});

// join_event raises these codes as the error message.
const JOIN_ERRORS: Record<string, string> = {
  EVENT_FULL:
    "This event has reached its guest limit. Ask the organizer if they can make room for you.",
  EVENT_PAUSED: "The organizer has paused photo sharing for now. Try again later.",
  EVENT_CLOSED: "This event is closed to new guests.",
  EVENT_UNAVAILABLE: "This link no longer works. Ask the organizer for the current one.",
  INVALID_NAME: "Enter your name (up to 60 characters).",
  PRIVACY_NOT_ACCEPTED: "Please accept to continue.",
};

export async function joinEvent(
  code: string,
  _prev: JoinFormState,
  formData: FormData,
): Promise<JoinFormState> {
  const displayName = String(formData.get("displayName") ?? "");
  const parsed = joinSchema.safeParse({ displayName, privacy: formData.get("privacy") });
  if (!parsed.success) {
    const fieldErrors: JoinFormState["fieldErrors"] = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path[0] as "displayName" | "privacy";
      fieldErrors[key] ??= issue.message;
    }
    return { fieldErrors, values: { displayName } };
  }

  if (!(await withinLimit("join"))) return { error: TOO_MANY, values: { displayName } };

  // Server key: join_event is server-only (migration 20261210010000), so the
  // limit above can't be skipped by calling the database directly.
  const { data, error } = await createAdminClient().rpc("join_event", {
    p_code: code,
    p_display_name: parsed.data.displayName,
    p_privacy_accepted: true,
  });
  const row = (data as { session_token: string }[] | null)?.[0];
  if (error || !row) {
    const message = error ? JOIN_ERRORS[error.message] : undefined;
    if (!message) console.error("join_event failed", error?.code, error?.message);
    return {
      error: message ?? "Something went wrong. Please try again.",
      values: { displayName },
    };
  }

  await addGuestToken(row.session_token);
  refresh();
  return {};
}
