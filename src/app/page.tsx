import Link from "next/link";
import { Logo } from "@/components/logo";
import { createClient } from "@/lib/supabase/server";
import { APP_NAME } from "@/lib/site";

const STEPS = [
  {
    title: "Create your event",
    body: "Add the event name, date and timezone. It takes less than five minutes.",
  },
  {
    title: "Guests scan and upload",
    body: "Print or share one QR code. Guests upload from their phone browser. No app, no account.",
  },
  {
    title: "Turn it into an album",
    body: "Pick the best shots, choose a template and download a polished PDF album.",
  },
];

const PRINCIPLES = [
  { title: "Private by default", body: "Only you can see the full gallery. Guests only see their own uploads." },
  { title: "You stay in control", body: "Review, hide or delete any photo before it goes into an album." },
  { title: "Your photos stay yours", body: "We don't use your event photos for marketing or AI training without your permission." },
];

export default async function HomePage() {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const isSignedIn = Boolean(data?.claims);

  return (
    <div className="min-h-dvh">
      <header className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-5 sm:px-8">
        <Logo />
        <nav className="flex items-center gap-2 text-sm font-medium">
          {isSignedIn ? (
            <Link href="/dashboard" className="rounded-lg bg-brand px-4 py-2 text-white hover:bg-brand-hover dark:text-background">
              Dashboard
            </Link>
          ) : (
            <>
              <Link href="/login" className="rounded-lg px-3 py-2 hover:bg-surface">
                Sign in
              </Link>
              <Link href="/signup" className="rounded-lg bg-brand px-4 py-2 text-white hover:bg-brand-hover dark:text-background">
                Get started
              </Link>
            </>
          )}
        </nav>
      </header>

      <main>
        <section className="mx-auto max-w-6xl px-4 pb-16 pt-10 sm:px-8 sm:pt-20">
          <div className="max-w-3xl">
            <p className="inline-block rounded-full bg-brand-soft px-3 py-1 text-sm font-medium text-brand">
              For weddings, birthdays, graduations and more
            </p>
            <h1 className="mt-5 text-4xl font-semibold tracking-tight text-balance sm:text-6xl">
              Every guest has a different angle.
            </h1>
            <p className="mt-5 max-w-2xl text-lg text-muted text-pretty">
              Collect everyone&apos;s photos with one QR code, then turn them into an album worth keeping.
            </p>
            <div className="mt-8 flex flex-col gap-3 sm:flex-row">
              <Link
                href={isSignedIn ? "/dashboard" : "/signup"}
                className="rounded-lg bg-brand px-5 py-3 text-center font-semibold text-white hover:bg-brand-hover dark:text-background"
              >
                {isSignedIn ? "Go to dashboard" : "Create your first event"}
              </Link>
              <a
                href="#how-it-works"
                className="rounded-lg border border-border bg-surface px-5 py-3 text-center font-semibold hover:bg-background"
              >
                See how it works
              </a>
            </div>
          </div>
        </section>

        <section id="how-it-works" className="border-y border-border bg-surface">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-8">
            <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">How it works</h2>
            <ol className="mt-8 grid grid-cols-1 gap-6 md:grid-cols-3">
              {STEPS.map((step, i) => (
                <li key={step.title}>
                  <span className="grid size-9 place-items-center rounded-full bg-brand-soft font-semibold text-brand">
                    {i + 1}
                  </span>
                  <h3 className="mt-4 text-lg font-medium">{step.title}</h3>
                  <p className="mt-1 text-muted">{step.body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="mx-auto max-w-6xl px-4 py-16 sm:px-8">
          <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">Built around privacy</h2>
          <div className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-3">
            {PRINCIPLES.map((item) => (
              <div key={item.title} className="rounded-xl border border-border bg-surface p-6">
                <h3 className="font-medium">{item.title}</h3>
                <p className="mt-1 text-sm text-muted">{item.body}</p>
              </div>
            ))}
          </div>
        </section>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto max-w-6xl px-4 py-6 text-sm text-muted sm:px-8">
          © {new Date().getFullYear()} {APP_NAME}
        </div>
      </footer>
    </div>
  );
}
