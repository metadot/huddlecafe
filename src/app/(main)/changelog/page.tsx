import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import packageJson from "../../../../package.json";
import { getCurrentUser } from "@/lib/auth";
import { buildLabel } from "@/lib/build-info";
import { isInstanceAdmin } from "@/lib/instance-admins";
import { readChangelog } from "@/lib/changelog";
import { ChangelogView } from "@/components/changelog/changelog-view";

export const metadata: Metadata = { title: "What's new" };

/**
 * What's new: the releases in CHANGELOG.md, where the version at the foot of
 * Your settings and on Instance settings leads. The release this server runs
 * is marked, so people see what they have and what came before it. Each
 * entry's "Upgrading" notes are for the people who run the install, so only
 * instance admins see them. The (main) layout sends anyone signed out to the
 * login page.
 */
export default async function ChangelogPage() {
  const user = await getCurrentUser();
  const releases = readChangelog({ upgradeNotes: !!user && isInstanceAdmin(user) });

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
      <header className="flex shrink-0 items-center gap-3 border-b border-line px-4 py-3 sm:px-6">
        <Link
          href="/"
          aria-label="Back to your workspaces"
          className="-m-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
        >
          <ArrowLeft aria-hidden className="h-5 w-5" />
        </Link>
        <div className="min-w-0">
          <p className="annot annot-caps truncate text-ink-3">Huddle Cafe</p>
          <h1 className="truncate text-lg font-semibold tracking-tight text-ink">What&apos;s new</h1>
        </div>
        <p data-build className="annot ml-auto shrink-0 text-right text-ink-3">
          <span className="block sm:inline">Version </span>{buildLabel()}
        </p>
      </header>

      <div className="min-h-0 flex-1 overflow-auto">
        <div className="max-w-3xl p-4 sm:p-6 lg:p-8">
          <ChangelogView releases={releases} current={packageJson.version} />
        </div>
      </div>
    </div>
  );
}
