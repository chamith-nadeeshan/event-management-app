import { Logo } from "@/components/logo";

// Same message for unknown, replaced and unavailable links, so a guessed code
// learns nothing (PRD 6: "show an event unavailable page").
export default function GuestLinkNotFound() {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="px-4 py-5 sm:px-8">
        <Logo />
      </header>
      <main className="flex flex-1 items-start justify-center px-4 pt-10 sm:items-center sm:pt-0">
        <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-6 text-center shadow-sm">
          <h1 className="text-lg font-semibold">This link doesn&apos;t work</h1>
          <p className="mt-2 text-sm text-muted">
            The event may have ended, or the organizer may have replaced its QR code. Ask them for the
            current link.
          </p>
        </div>
      </main>
    </div>
  );
}
