import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Logo } from "@/components/logo";
import { formatWallClock, getGuestEvent, getGuestSession, type GuestEvent } from "@/lib/guest-event";
import { readGuestTokens } from "@/lib/guest-session";
import { listGuestPhotos, missingUploadConfig } from "@/lib/guest-media";
import { JoinForm } from "./join-form";
import { Uploader } from "./uploader";

// Uploads are checked and processed in a Server Action on this page (up to 20 MB).
export const maxDuration = 60;

// Private events: keep guest pages out of search engines and link previews' caches.
export async function generateMetadata({ params }: PageProps<"/e/[code]">): Promise<Metadata> {
  const { code } = await params;
  const event = await getGuestEvent(code);
  return {
    title: event ? event.name : "Event not found",
    robots: { index: false, follow: false },
  };
}

// Guests can join while the event is scheduled or open (20261209010000_event_guests.sql).
const JOINABLE: GuestEvent["status"][] = ["scheduled", "open"];

const STATUS_NOTE: Record<"paused" | "closed", { title: string; body: string }> = {
  paused: {
    title: "Uploads are paused",
    body: "The organizer has paused photo sharing for now. Try again later.",
  },
  closed: {
    title: "This event is closed",
    body: "The organizer is no longer collecting photos for this event.",
  },
};

export default async function GuestEventPage({ params }: PageProps<"/e/[code]">) {
  const { code } = await params;
  const event = await getGuestEvent(code);
  if (!event) notFound();

  const sameDay = event.starts_local.slice(0, 10) === event.ends_local.slice(0, 10);
  const date = formatWallClock(event.starts_local, { dateStyle: "full" });
  const startTime = formatWallClock(event.starts_local, { timeStyle: "short" });
  const end = sameDay
    ? formatWallClock(event.ends_local, { timeStyle: "short" })
    : formatWallClock(event.ends_local, { dateStyle: "medium", timeStyle: "short" });
  const session = await getGuestSession(code, await readGuestTokens());

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="px-4 py-5 sm:px-8">
        <Logo />
      </header>
      <main className="flex flex-1 justify-center px-4 pb-16 pt-4">
        <article className="w-full max-w-md space-y-6">
          <div className="rounded-2xl border border-border bg-surface p-6 shadow-sm">
            <p className="text-sm font-medium text-brand">You&apos;re invited to share photos</p>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight break-words">{event.name}</h1>
            <dl className="mt-4 space-y-2 text-sm">
              <div>
                <dt className="sr-only">When</dt>
                <dd>
                  {date}
                  <br />
                  <span className="text-muted">
                    {startTime} – {end} ({event.timezone.replaceAll("_", " ")})
                  </span>
                </dd>
              </div>
              {event.location_text ? (
                <div>
                  <dt className="sr-only">Where</dt>
                  <dd className="break-words">{event.location_text}</dd>
                </div>
              ) : null}
            </dl>
            {event.description ? (
              <p className="mt-4 whitespace-pre-line break-words text-sm text-muted">{event.description}</p>
            ) : null}
          </div>

          <GuestPanel code={code} status={event.status} session={session} />
        </article>
      </main>
    </div>
  );
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div role="status" className="rounded-2xl border border-dashed border-border bg-surface p-6 text-center">
      <p className="font-medium">{title}</p>
      <p className="mx-auto mt-1 max-w-sm text-sm text-muted">{body}</p>
    </div>
  );
}

function GuestPanel({
  code,
  status,
  session,
}: {
  code: string;
  status: GuestEvent["status"];
  session: Awaited<ReturnType<typeof getGuestSession>>;
}) {
  if (session?.status === "removed") {
    return (
      <Notice
        title="You've been removed from this event"
        body="The organizer removed you from the guest list. Contact them if you think this is a mistake."
      />
    );
  }
  if (status === "paused" || status === "closed") {
    return <Notice {...STATUS_NOTE[status]} />;
  }
  if (session) {
    return <GuestUploads code={code} name={session.display_name} allowance={session.photos_per_guest} />;
  }
  if (JOINABLE.includes(status)) {
    return (
      <section aria-labelledby="join-heading" className="rounded-2xl border border-border bg-surface p-6">
        <h2 id="join-heading" className="font-semibold">
          Join to share your photos
        </h2>
        <p className="mt-1 mb-5 text-sm text-muted">No app or account needed.</p>
        <JoinForm code={code} />
      </section>
    );
  }
  return null;
}

async function GuestUploads({ code, name, allowance }: { code: string; name: string; allowance: number }) {
  const missing = missingUploadConfig();
  if (missing.length > 0) {
    console.error(`Photo upload disabled; missing ${missing.join(", ")} (see .env.example)`);
    return (
      <Notice
        title={`Welcome, ${name}`}
        body="Photo upload isn't available yet. Keep this link and try again later."
      />
    );
  }
  const mine = await listGuestPhotos(code);
  const remaining = mine?.remaining ?? 0;
  const photos = mine?.photos ?? [];

  return (
    <section aria-labelledby="photos-heading" className="space-y-5 rounded-2xl border border-border bg-surface p-6">
      <div>
        <p className="text-sm font-medium text-brand">Welcome, {name}</p>
        <h2 id="photos-heading" className="mt-1 text-lg font-semibold">
          Share your photos
        </h2>
        <p className="mt-1 text-sm text-muted" aria-live="polite">
          {remaining} of {allowance} {allowance === 1 ? "photo" : "photos"} left
        </p>
      </div>
      <Uploader code={code} remaining={remaining} />
      {photos.length > 0 ? (
        <div>
          <h3 className="mb-2 text-sm font-medium">Your photos</h3>
          <ul className="grid grid-cols-3 gap-2">
            {photos.map((photo) => (
              <li key={photo.id}>
                {/* eslint-disable-next-line @next/next/no-img-element -- short-lived signed R2 URL */}
                <img
                  src={photo.url}
                  alt="One of your uploaded photos"
                  className="aspect-square w-full rounded-lg object-cover"
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="text-xs text-muted">You won&apos;t need to join again on this browser. Keep this link to add more later.</p>
    </section>
  );
}
