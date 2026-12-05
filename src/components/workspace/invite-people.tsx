"use client";

import { useRef, useState } from "react";
import { useAppOrigin } from "@/components/app-origin";
import { beginWorkspaceInviteRequest, checkWorkspaceInvites, sendWorkspaceInvites, type InviteResult } from "@/actions/invites";
import { getWorkspaceInviteSettings } from "@/actions/workspaces";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Loader2, Send } from "lucide-react";
import { useInviteRecovery } from "@/components/workspace/invite-recovery-provider";

interface InvitePeopleProps {
  workspaceId: string;
  inviteCode: string;
  full?: boolean;
  showLinks?: boolean;
  onAvailability?: (settings: { memberCount: number; memberLimit: number | null; canManage: boolean }) => void;
  onUnavailable?: () => void;
}

export { CopyField } from "./copy-field";
import { CopyField } from "./copy-field";

/** "in 12 minutes", "in about 3 hours": when a limit frees, in words. */
function retryIn(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return `in about ${hours} hour${hours === 1 ? "" : "s"}`;
}

/**
 * Copy the join link or code, or email the link to teammates.
 */
export function InvitePeople({ workspaceId, inviteCode, full = false, showLinks = true, onAvailability, onUnavailable }: InvitePeopleProps) {
  const recovery = useInviteRecovery(workspaceId);
  const recovered = recovery.entry;
  const [draft, setEmails] = useState<string | null>(null);
  const emails = recovered?.request && !recovered.result ? recovered.request.payload : draft ?? (recovered?.result ? [...recovered.result.notSent, ...recovered.result.failed].join(", ") : "");
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localResults, setResults] = useState<InviteResult["data"]>(undefined);
  const results = localResults ?? recovered?.result;

  const unknown = recovered?.request && !recovered.result ? recovered.request : null;
  const guard = useRef(false);
  const [refusedFull, setRefusedFull] = useState(false);
  const [availability, setAvailability] = useState<{ full: boolean; initialFull: boolean; code: string } | null>(null);
  const [checkingSeats, setCheckingSeats] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const isFull = availability?.initialFull === full && availability.code === inviteCode ? availability.full : full || refusedFull;

  const origin = useAppOrigin();
  const inviteUrl = `${origin}/join/${inviteCode}`;

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    if (guard.current || unknown || isFull || unavailable || !emails.trim()) return;
    await submit(null, false);
  }

  async function submit(operation: { id: string; payload: string } | null, reconcile: boolean) {
    if (guard.current) return;
    if (!operation && !recovery.begin()) return;
    guard.current = true;
    setIsSending(true); setError(null); setResults(undefined);
    let request = operation;
    const payload = emails;
    try {
      if (!request) {
        const issued = await beginWorkspaceInviteRequest(workspaceId);
        if (!issued.success || !issued.data) { setError(issued.error || "Couldn’t start the request. No invites were queued."); return; }
        request = { id: issued.data.operationId, payload };
        if (!recovery.remember(request)) return;
      }
      const result = reconcile
        ? await checkWorkspaceInvites(workspaceId, request.payload, request.id)
        : await sendWorkspaceInvites(workspaceId, request.payload, request.id);
      if (!result.success || !result.data) {
        if (result.code === "WORKSPACE_FULL") { setRefusedFull(true); setAvailability(null); }
        if (!reconcile && result.result !== "unknown") recovery.forget(request.id);
        setError(`${result.error || "Failed to send invites"}${result.result === "unknown" ? ` ${result.fix ?? "Use Check results before sending again."}` : ""}${result.reference ? ` Reference: ${result.reference}.` : ""}`);
        return;
      }
      recovery.settle(request.id, result.data);
      setResults(result.data);
      // A new explicit operation may contain only the known unsent addresses.
      setEmails([...result.data.notSent, ...result.data.failed].join(", "));
    } catch {
      if (request) {
        setError("Couldn’t confirm the result. Check results before sending again; some invites may already be queued.");
      } else setError("Couldn’t start the request. No invites were queued. Your list is preserved; try again.");
    } finally { if (!request) recovery.endStart(); guard.current = false; setIsSending(false); }
  }

  async function checkSeats() {
    if (guard.current) return;
    guard.current = true; setCheckingSeats(true);
    try {
      const result = await getWorkspaceInviteSettings(workspaceId);
      if (!result.success) {
        if (result.code === "WORKSPACE_UNAVAILABLE") { setUnavailable(true); onUnavailable?.(); }
        setError(result.error || "Couldn’t check available seats."); return;
      }
      const data = result.data, nextFull = data.memberLimit !== null && data.memberCount >= data.memberLimit;
      setAvailability({ full: nextFull, initialFull: full, code: inviteCode }); setRefusedFull(false);
      onAvailability?.(data); setError(nextFull ? "This workspace still has no free seats." : "Seats are available. You can send your preserved list.");
    } catch { setError("Couldn’t check available seats. Try this check again before sending."); }
    finally { guard.current = false; setCheckingSeats(false); }
  }

  return (
    <div className="min-w-0 space-y-4 text-base [&_.text-sm]:text-base [overflow-wrap:anywhere]">
      {showLinks && !unavailable && <><CopyField label="Invite link" value={inviteUrl} />
      <CopyField label="Invite code" value={inviteCode} mono /></>}

      <form onSubmit={handleSend} className="space-y-1.5 pt-4 border-t border-line">
        <label htmlFor="invite-emails" className="text-sm font-medium text-ink-2">
          Invite by email
        </label>
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
          <Input
            id="invite-emails"
            type="text"
            inputMode="email"
            autoComplete="off"
            placeholder="name@company.com, another@company.com"
            value={emails}
            onChange={(e) => setEmails(e.target.value)}
            readOnly={isSending || recovered?.starting || unknown !== null || unavailable}
            aria-describedby="invite-feedback"
            className="bg-raised border-line text-ink placeholder:text-ink-3"
          />
          <Button
            type="submit"
            aria-disabled={isSending || recovered?.starting || checkingSeats || !emails.trim() || isFull || unavailable || unknown !== null}
            aria-describedby="invite-feedback"
            className="min-h-11 shrink-0"
          >
            {isSending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
            Send
          </Button>
        </div>
        <p className="text-xs text-ink-3">
          We&apos;ll email them the invite link. Separate addresses with commas.
        </p>
        {results && <div role="status" className="space-y-3 py-2">
          {results.sent.length > 0 && <section><h3 className="font-medium text-ink">Sent</h3><p className="text-sm text-open">{`Invite on its way to ${results.sent.join(", ")}.`}</p></section>}
          {results.alreadyMembers.length > 0 && <section><h3 className="font-medium text-ink">Already a member</h3><p className="text-ink-2">{results.alreadyMembers.join(", ")}</p></section>}
          {results.failed.length > 0 && <section><h3 className="font-medium text-ink">Couldn’t send</h3><p className="text-sm text-shut">{`Couldn't send to ${results.failed.join(", ")}. Try again or share the link.`}</p></section>}
          {results.notSent.length > 0 && <section><h3 className="font-medium text-ink">Not sent yet</h3><p className="text-sm text-shut">{`${results.limit?.message ?? "These invites have not been sent."} Not sent: ${results.notSent.join(", ")}.${results.limit ? ` Try again ${retryIn(results.limit.retryAfter)}, or share the link.` : ""}`}</p></section>}
        </div>}
        <div id="invite-feedback" role="status">
          {recovered?.starting && !isSending && <p className="text-base text-ink-2">Starting the invitation request…</p>}
          {unavailable && <p className="text-base text-ink-2">This workspace is no longer available. Go to your workspaces to check your access.</p>}
          {isFull && <p className="text-base text-ink-2">This workspace has no free seats. Make room before sending more invites; you can still copy or replace its link.</p>}
          {error && <p className="text-sm text-shut">{error}</p>}
        </div>
        {(isFull || availability !== null) && !unavailable && <Button type="button" aria-disabled={isSending || checkingSeats} onClick={() => void checkSeats()} className="min-h-11">{checkingSeats ? "Checking seats…" : "Check available seats"}</Button>}
        {unknown && <div className="space-y-2 text-base">
          <p className="break-all text-ink-3">Request reference: {unknown.id}</p>
          <Button type="button" aria-disabled={isSending} onClick={() => void submit(unknown, true)} className="min-h-11">Check results</Button>
          <button type="button" aria-disabled={isSending} onClick={() => { if (!isSending) { setEmails(unknown.payload); recovery.forget(unknown.id); setError("Check with the recipients or an administrator before intentionally sending again."); } }} className="min-h-11 px-2 text-accent-text underline">I checked with the recipients</button>
        </div>}
      </form>
    </div>
  );
}
