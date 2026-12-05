"use client";

import { useEffect, useRef, useState } from "react";
import { useAppOrigin } from "@/components/app-origin";
import { getWorkspaceInviteSettings, type WorkspaceTenancy } from "@/actions/workspaces";
import { replaceWorkspaceInviteLink as regenerateInviteCode, saveNewMemberTenancy as updateDefaultTenancy } from "@/actions/entry-feedback";
import { feedbackReference } from "@/lib/stage5-feedback";
import { SettingsSection } from "./settings-section";
import { CopyField, InvitePeople } from "./invite-people";
import { WorkspaceSettingsButton } from "./workspace-settings-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { invalidateOnboarding } from "./onboarding-provider";

type Settings = NonNullable<Awaited<ReturnType<typeof getWorkspaceInviteSettings>>["data"]>;
interface AccessSettingsFormProps { workspaceId: string; initial: Settings; canManage: boolean; settingsLinkLabel: string | null }
type Command = "replace" | "tenancy";
type Feedback = { pending: boolean; unknown: boolean; message: string | null };
const idle: Feedback = { pending: false, unknown: false, message: null };

export function AccessSettingsForm({ workspaceId, initial, canManage, settingsLinkLabel }: AccessSettingsFormProps) {
  const [current, setCurrent] = useState(initial);
  const [feedback, setFeedback] = useState({ replace: idle, tenancy: idle });
  const [confirm, setConfirm] = useState(false);
  const guards = useRef({ replace: { busy: false, unknown: false, reference: "", revision: 0 }, tenancy: { busy: false, unknown: false, reference: "", revision: 0 } });
  const previousInitial = useRef(initial);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  useEffect(() => {
    if (previousInitial.current === initial) return;
    previousInitial.current = initial;
    if (!canManage || !initial.canManage) return;
    let cancelled = false;
    const revisions = { replace: guards.current.replace.revision, tenancy: guards.current.tenancy.revision };
    const idleAtStart = { replace: !guards.current.replace.busy && !guards.current.replace.unknown, tenancy: !guards.current.tenancy.busy && !guards.current.tenancy.unknown };
    // Re-read after props arrive: an RSC response can predate a local commit.
    void getWorkspaceInviteSettings(workspaceId).then((result) => {
      if (cancelled) return;
      if (!result.success) {
        if (result.code === "WORKSPACE_UNAVAILABLE") setCurrent((value) => ({ ...value, canManage: false, inviteCode: "" }));
        else setRefreshError("Couldn’t refresh invitation settings. Check the current link before sharing it.");
        return;
      }
      const snapshot = result.data;
      setCurrent((value) => ({ ...value, memberCount: snapshot.memberCount, memberLimit: snapshot.memberLimit, isOwner: snapshot.isOwner, slug: snapshot.slug,
        canManage: value.canManage && snapshot.canManage,
        ...(idleAtStart.replace && !guards.current.replace.busy && !guards.current.replace.unknown && guards.current.replace.revision === revisions.replace ? { inviteCode: snapshot.inviteCode } : {}),
        ...(idleAtStart.tenancy && !guards.current.tenancy.busy && !guards.current.tenancy.unknown && guards.current.tenancy.revision === revisions.tenancy ? { defaultTenancy: snapshot.defaultTenancy } : {}),
      }));
      setRefreshError(null);
    }).catch(() => { if (!cancelled) setRefreshError("Couldn’t refresh invitation settings. Check the current link before sharing it."); });
    return () => { cancelled = true; };
  }, [initial, workspaceId, canManage]);
  const origin = useAppOrigin();
  if (!canManage || !initial.canManage || !current.canManage) return <div className="p-4 text-base text-ink-2">Only the workspace owner and admins can access these settings.</div>;

  function report(kind: Command, patch: Partial<Feedback>) {
    setFeedback((previous) => ({ ...previous, [kind]: { ...previous[kind], ...patch } }));
  }
  async function reconcile(kind: Command) {
    const guard = guards.current[kind];
    if (guard.busy) return;
    guard.busy = true;
    guard.revision++;
    report(kind, { pending: true, message: "Checking current setting…" });
    try {
      const result = await getWorkspaceInviteSettings(workspaceId);
      if (!result.success) {
        if (result.code === "WORKSPACE_UNAVAILABLE" || (!result.code && result.error === "Workspace not found")) setCurrent((previous) => ({ ...previous, canManage: false, inviteCode: "" }));
        report(kind, { message: `${result.error || "These settings are no longer available."} ${result.fix ?? "Check the current setting before trying again."}${result.reference ? ` Reference: ${result.reference}.` : ""}` }); return;
      }
      if (!result.data) { report(kind, { message: "Couldn’t confirm the current setting. Check again before changing it." }); return; }
      const snapshot = result.data;
      // A read for one command can predate a successful write by the other.
      setCurrent((previous) => ({ ...previous,
        canManage: previous.canManage && snapshot.canManage,
        memberCount: snapshot.memberCount, memberLimit: snapshot.memberLimit, isOwner: snapshot.isOwner, slug: snapshot.slug,
        ...(kind === "replace" ? { inviteCode: snapshot.inviteCode } : { defaultTenancy: snapshot.defaultTenancy }),
      }));
      guard.unknown = false;
      setRefreshError(null);
      report(kind, { unknown: false, message: kind === "replace" ? "Current link checked." : "Current new member setting checked." });
    } catch { report(kind, { message: `Couldn’t confirm the change. Check the current setting before trying again. Reference: ${guard.reference || kind}.` }); }
    finally { guard.busy = false; report(kind, { pending: false }); }
  }
  async function change(kind: Command, tenancy?: WorkspaceTenancy) {
    const guard = guards.current[kind];
    if (guard.busy || guard.unknown) return;
    guard.busy = true;
    guard.revision++;
    guard.reference = feedbackReference();
    report(kind, { pending: true, message: "Saving…" });
    let lost = false;
    try {
      if (kind === "replace") {
        const result = await regenerateInviteCode(workspaceId, guard.reference);
        if (!result.success && result.result === "unknown") throw new Error("CHANGE_OUTCOME_UNKNOWN");
        if (!result.success || !result.data) { report(kind, { message: result.error || "Couldn’t replace the link." }); return; }
        setCurrent((previous) => ({ ...previous, inviteCode: result.data!.inviteCode }));
        setConfirm(false);
      } else if (tenancy) {
        const result = await updateDefaultTenancy(workspaceId, tenancy, guard.reference);
        if (!result.success && result.result === "unknown") throw new Error("CHANGE_OUTCOME_UNKNOWN");
        if (!result.success || !result.data) { report(kind, { message: result.error || "Couldn’t save the new member setting." }); return; }
        setCurrent((previous) => ({ ...previous, defaultTenancy: result.data!.defaultTenancy }));
      }
      report(kind, { message: "Saved." }); invalidateOnboarding();
    } catch {
      lost = true; guard.unknown = true;
      if (kind === "replace") setConfirm(false);
      report(kind, { unknown: true, message: `The response was lost. Checking the current value before another change… Reference: ${guard.reference}.` });
    } finally { guard.busy = false; report(kind, { pending: false }); }
    if (lost) await reconcile(kind);
  }
  const linkDisabled = feedback.replace.pending || feedback.replace.unknown;
  const tenancyDisabled = feedback.tenancy.pending || feedback.tenancy.unknown;
  const linkFeedback = <p id="invite-link-feedback" role="status" className="text-ink-2">{feedback.replace.message}</p>;
  const full = current.memberLimit !== null && current.memberCount >= current.memberLimit;
  return <div className="max-w-2xl space-y-8 p-4 text-base [overflow-wrap:anywhere] [&_.text-sm]:text-base sm:p-6 lg:p-8">
    <SettingsSection title="Access" description="People join this workspace with its invite link. Sign-up rules for this install are set separately.">
      <div className="space-y-4">
        <CopyField label="Invite link" value={`${origin}/join/${current.inviteCode}`} />
        <CopyField label="Invite code" value={current.inviteCode} mono />
        <Button type="button" variant="outline" aria-disabled={linkDisabled} aria-describedby="invite-link-feedback" onClick={() => { if (!linkDisabled) setConfirm(true); }} className="min-h-11">Replace invite link</Button>
        {!confirm && linkFeedback}
        <Button type="button" aria-disabled={feedback.replace.pending} onClick={() => void reconcile("replace")} className="min-h-11">Check current invite link</Button>
        {refreshError && <p role="status" className="text-ink-2">{refreshError}</p>}
        <p className="text-ink-2">Replacing the link stops the previous link and code from working. Existing members keep their access.</p>
        {current.memberLimit !== null && <p className="font-mono text-ink">{current.memberCount} of {current.memberLimit} members</p>}
        {full && <p className="text-ink-2">This workspace is full. {current.isOwner ? "Make room or open workspace settings." : "Ask the workspace owner to make room."}</p>}
        {current.isOwner && settingsLinkLabel && <WorkspaceSettingsButton workspaceId={workspaceId} workspaceSlug={current.slug} label={settingsLinkLabel} />}
        <InvitePeople workspaceId={workspaceId} inviteCode={current.inviteCode} full={full} showLinks={false}
          onAvailability={(data) => setCurrent((previous) => ({ ...previous, memberCount: data.memberCount, memberLimit: data.memberLimit, canManage: previous.canManage && data.canManage }))}
          onUnavailable={() => setCurrent((previous) => ({ ...previous, canManage: false, inviteCode: "" }))} />
      </div>
    </SettingsSection>
    <SettingsSection title="New members" description="This applies to people who join from here on. Nobody who has already joined changes, and you can give or take away a room per person under Users.">
      <label htmlFor="new-member-tenancy" className="block font-medium text-ink">What does someone who joins become?</label>
      <p className="mt-2 text-ink-2">Changes save when you select an option.</p>
      <select id="new-member-tenancy" value={current.defaultTenancy} aria-disabled={tenancyDisabled} aria-describedby="new-member-feedback" onChange={(event) => { if (!tenancyDisabled && event.target.value !== current.defaultTenancy) void change("tenancy", event.target.value as WorkspaceTenancy); }} className="mt-2 min-h-11 w-full rounded-sm border border-line bg-raised px-3 text-base text-ink">
        <option value="tenant">A room of their own</option><option value="visitor">Visitors</option>
      </select>
      <p className="mt-2 text-ink-2">Everyone who joins as a tenant gets a personal office, with a door they control. Visitors have no room of their own until you give them one.</p>
      <p id="new-member-feedback" role="status" className="text-ink-2">{feedback.tenancy.message}</p>
      {feedback.tenancy.unknown && <Button type="button" aria-disabled={feedback.tenancy.pending} onClick={() => void reconcile("tenancy")} className="min-h-11">Check current new member setting</Button>}
    </SettingsSection>
    <Dialog open={confirm} onOpenChange={(open) => { if (!feedback.replace.pending) setConfirm(open); }}>
      <DialogContent><DialogHeader><DialogTitle>Replace the invite link?</DialogTitle><DialogDescription>The previous link and code will stop working. Existing members keep their access.</DialogDescription></DialogHeader>
        {confirm && linkFeedback}
        <DialogFooter><Button type="button" variant="outline" aria-disabled={feedback.replace.pending} onClick={() => { if (!feedback.replace.pending) setConfirm(false); }} className="min-h-11">Cancel</Button><Button type="button" aria-disabled={linkDisabled} onClick={() => void change("replace")} className="min-h-11">{feedback.replace.pending ? "Replacing…" : "Replace link"}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
