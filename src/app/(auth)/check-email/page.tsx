import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Check your email" };

export default async function CheckEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string }>;
}) {
  const { email } = await searchParams;

  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Check your email</h1>
      <p className="mt-2 text-sm text-muted">
        We sent a confirmation link to{" "}
        {email ? <span className="font-medium text-foreground">{email}</span> : "your email address"}.
        Open it to activate your account, then sign in.
      </p>
      <p className="mt-4 text-sm text-muted">
        Can&apos;t find it? Check your spam folder. The link expires after a while, so use it soon.
      </p>
      <Link
        href="/login"
        className="mt-6 block w-full rounded-lg border border-border px-4 py-2.5 text-center text-sm font-semibold transition hover:bg-background"
      >
        Back to sign in
      </Link>
    </>
  );
}
