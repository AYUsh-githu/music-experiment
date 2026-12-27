import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Page Not Found",
};

export default function NotFound() {
  return (
    <section
      data-sonic-not-found=""
      className="mx-auto flex min-h-[60vh] max-w-lg flex-col items-center justify-center px-4 text-center"
    >
      <p className="text-xs font-semibold uppercase tracking-[0.2em] text-accent-2">
        404
      </p>
      <h1 className="mt-2 text-3xl font-bold tracking-tight text-text">
        Page not found
      </h1>
      <p className="mt-3 text-sm leading-relaxed text-muted">
        That page does not exist or may have been moved. Head back home or search
        for something to listen to.
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
        <Link
          href="/"
          className="inline-flex h-11 items-center rounded-full bg-accent px-5 text-sm font-semibold text-on-accent transition-opacity hover:opacity-90"
        >
          Back home
        </Link>
        <Link
          href="/search"
          className="inline-flex h-11 items-center rounded-full border border-border bg-surface px-5 text-sm font-semibold text-text transition-colors hover:bg-surface-2"
        >
          Search music
        </Link>
      </div>
    </section>
  );
}
