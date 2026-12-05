import { readAuthMetadata } from "@/lib/auth-metadata.mjs";
import { cn } from "@/lib/utils";
import { sourceCodeUrl } from "@/lib/source-code";

/**
 * "Source code", for the pages people see before they reach Your settings
 * (sign-in and the home with no workspace yet). AGPL section 13
 * asks a modified copy run over a network to offer every user its source;
 * the address comes from SOURCE_CODE_URL (lib/source-code.ts), read on the
 * server, so this stays a server component.
 */
export function SourceCodeLink({ className = "" }: { className?: string }) {
  return (
    <a
      href={sourceCodeUrl()}
      target="_blank"
      rel="noopener noreferrer"
      className={cn("text-xs text-ink-3 underline-offset-2 hover:text-ink-2 hover:underline visited:text-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text", className)}
    >
      Source code
    </a>
  );
}

/**
 * The same link in normal document flow at the foot of a page, for layouts whose page is a
 * client component or has no natural place for it (sign-in, joining by
 * invite, following a magic link).
 */
export function SourceCodeFooter({ contact = readAuthMetadata().contact }: { contact?: string | null }) {
  return (
    <footer className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] text-base [overflow-wrap:anywhere]">
      <SourceCodeLink className="inline-flex min-h-11 items-center text-base" />
      {contact && <span className="text-ink-2">{contact}</span>}
    </footer>
  );
}
