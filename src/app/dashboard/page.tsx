import type { Metadata } from "next";
import { requireUser } from "@/lib/auth";

export const metadata: Metadata = { title: "Dashboard" };

// Events are not persisted yet; this becomes a query once the events table exists.
const events: never[] = [];

const STEPS = [
  { title: "Create an event", body: "Add the name, date and timezone, then choose a package." },
  { title: "Share one QR code", body: "Guests scan it and upload from their phone browser. No app, no account." },
  { title: "Build your album", body: "Pick the best photos, choose a template and export a PDF." },
];

export default async function DashboardPage() {
  const user = await requireUser();

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Hi, {user.displayName}</h1>
          <p className="mt-1 text-muted">Your events and albums live here.</p>
        </div>
        <button
          type="button"
          disabled
          title="Event creation is the next feature to build"
          className="rounded-lg bg-brand px-4 py-2.5 text-sm font-semibold text-white opacity-60 dark:text-background"
        >
          + Create event
        </button>
      </div>

      <section aria-labelledby="events-heading" className="space-y-4">
        <h2 id="events-heading" className="text-lg font-semibold">
          Your events
        </h2>
        {events.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-surface px-6 py-12 text-center">
            <p className="font-medium">No events yet</p>
            <p className="mx-auto mt-1 max-w-md text-sm text-muted">
              Create your first event to get a QR code you can share with guests.
            </p>
          </div>
        ) : null}
      </section>

      <section aria-labelledby="how-heading" className="space-y-4">
        <h2 id="how-heading" className="text-lg font-semibold">
          How it works
        </h2>
        <ol className="grid grid-cols-1 gap-4 md:grid-cols-3">
          {STEPS.map((step, i) => (
            <li key={step.title} className="rounded-xl border border-border bg-surface p-5">
              <span className="grid size-8 place-items-center rounded-full bg-brand-soft text-sm font-semibold text-brand">
                {i + 1}
              </span>
              <p className="mt-3 font-medium">{step.title}</p>
              <p className="mt-1 text-sm text-muted">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
