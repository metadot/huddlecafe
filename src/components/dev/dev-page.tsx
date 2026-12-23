import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/utils";

/** The frame every development tool stands in: a header with a way back, and one column (`wide` for a table). */
export function DevPage({ title, back, wide = false, children }: {
  title: string;
  back: { href: string; label: string };
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
      <header className="flex shrink-0 items-center gap-3 border-b border-line px-4 py-3 sm:px-6">
        <Link
          href={back.href}
          aria-label={back.label}
          className="-m-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
        >
          <ArrowLeft aria-hidden className="h-5 w-5" />
        </Link>
        <div className="min-w-0">
          <p className="annot annot-caps truncate text-ink-3">Development</p>
          <h1 className="truncate text-lg font-semibold tracking-tight text-ink">{title}</h1>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-auto">
        <div className={cn("space-y-8 p-4 sm:p-6 lg:p-8", wide ? "max-w-7xl" : "max-w-3xl")}>{children}</div>
      </div>
    </div>
  );
}
