import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { isInstanceAdmin } from "@/lib/instance-admins";
import { readInstanceSettings } from "@/lib/instance-settings";
import { signupRefusalCounts } from "@/lib/signup-refusals";
import { SettingsSection } from "@/components/workspace/settings-section";
import { SignupAccessForm } from "@/components/admin/signup-access-form";
import { WorkspaceCreationForm } from "@/components/admin/workspace-creation-form";
import { AccountsSection } from "@/components/admin/accounts-section";
import { ConnectionTest } from "@/components/admin/connection-test";
import { buildLabel } from "@/lib/build-info";

export const metadata: Metadata = { title: "Instance settings" };

/**
 * Instance settings: what the people who run this install decide for all of
 * it. Whether calls reach this server from here, who may open an account, who
 * may create workspaces, and its accounts.
 * Anyone else gets a 404, so the page does not say it exists.
 */
export default async function InstanceSettingsPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login?redirect=/admin");
  if (!isInstanceAdmin(user)) notFound();

  // Read now, not from the page cache: the form starts from what is stored.
  const settings = readInstanceSettings(db);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
      <header
        data-settings-header
        className="flex shrink-0 items-center gap-3 border-b border-line px-4 py-3 sm:px-6"
      >
        <Link
          href="/"
          aria-label="Back to your workspaces"
          className="-m-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
        >
          <ArrowLeft aria-hidden className="h-5 w-5" />
        </Link>
        <div className="min-w-0">
          <p className="annot annot-caps truncate text-ink-3">This install</p>
          <h1 className="truncate text-lg font-semibold tracking-tight text-ink">Instance settings</h1>
        </div>
        {/* The build this server runs, where an admin looks first. It leads
            to what changed, with each release's upgrade notes. */}
        <Link
          data-build
          href="/changelog"
          title="What's new"
          className="annot ml-auto shrink-0 rounded-sm text-right text-ink-3 transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
        >
          <span className="block sm:inline">Version </span>{buildLabel()}
        </Link>
      </header>

      <div className="min-h-0 flex-1 overflow-auto">
        <div className="max-w-4xl space-y-12 p-4 sm:p-6 lg:p-8">
          {settings.recreatedAt ? (
            <p role="status" className="border-l-2 border-ask pl-3 text-sm text-ink-2">
              These settings were recreated closed when the app started. Save them to confirm them; the health
              check reports degraded until you do.
            </p>
          ) : null}

          <SettingsSection
            id="calls"
            title="Calls from your network"
            description="Checks that a browser on this network can reach this server's call service."
          >
            <ConnectionTest />
          </SettingsSection>

          <SettingsSection
            title="Sign-up access"
            description="Who may open an account here. An existing account always signs in; deactivate it to stop it."
          >
            <div className="max-w-2xl">
              <SignupAccessForm
                initial={{
                  signupPolicy: settings.signupPolicy,
                  allowedDomains: settings.allowedDomains,
                  allowedEmails: settings.allowedEmails,
                  blockedDomains: settings.blockedDomains,
                  signupContact: settings.signupContact,
                  waitlistUrl: settings.waitlistUrl,
                }}
              />
            </div>
          </SettingsSection>

          <SettingsSection
            title="Workspace creation"
            description="Instance admins can always create workspaces."
          >
            <div className="max-w-2xl">
              <WorkspaceCreationForm initial={settings.workspaceCreation} />
            </div>
          </SettingsSection>

          <SettingsSection
            title="Accounts"
            description="Everyone with an account here. Deactivating signs them out everywhere and ends their calls; their data stays."
          >
            <AccountsSection refusals={signupRefusalCounts()} />
          </SettingsSection>
        </div>
      </div>
    </div>
  );
}
