import type { Metadata } from "next";
import Link from "next/link";
import { ChevronRight, Volume2 } from "lucide-react";
import { CreatePeople } from "@/components/dev/create-people";
import { DevPage } from "@/components/dev/dev-page";
import { SettingsSection } from "@/components/workspace/settings-section";

export const metadata: Metadata = { title: "Dev tools" };

/** A page per tool. Name it `page.dev.tsx`, so that it stays out of a build. */
const TOOLS = [
  { href: "/dev/sounds", icon: Volume2, name: "UI sounds", about: "Every sound the app plays, where it is used, and which are used twice." },
];

/** Development only: where the wrench at the foot of the rail leads. */
export default function DevToolsPage() {
  return (
    <DevPage title="Dev tools" back={{ href: "/", label: "Back to your workspaces" }}>
      <ul className="divide-y divide-line border-y border-line">
        {TOOLS.map(({ href, icon: Icon, name, about }) => (
          <li key={href}>
            <Link href={href} className="flex items-center gap-3 px-2 py-3 transition-colors hover:bg-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-text">
              <Icon aria-hidden className="h-5 w-5 shrink-0 text-ink-2" />
              <span className="min-w-0 flex-1">
                <span className="block text-base font-medium text-ink">{name}</span>
                <span className="block text-sm text-ink-2">{about}</span>
              </span>
              <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-ink-3" />
            </Link>
          </li>
        ))}
      </ul>

      <SettingsSection
        title="Test data"
        description="Adds 50 invented people to the development workspace, each with an office, random chat in the shared rooms, and private messages to you. Every press adds 50 more. make db-reload-dev starts over."
      >
        <CreatePeople />
      </SettingsSection>
    </DevPage>
  );
}
