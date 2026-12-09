import Link from "next/link";
import { APP_NAME } from "@/lib/site";

export function Logo({ href = "/" }: { href?: string }) {
  return (
    <Link href={href} className="inline-flex items-center gap-2 font-semibold tracking-tight">
      <span
        aria-hidden
        className="grid size-8 place-items-center rounded-lg bg-brand text-sm font-bold text-white dark:text-background"
      >
        EP
      </span>
      <span>{APP_NAME}</span>
    </Link>
  );
}
