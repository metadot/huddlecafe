"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { workspacePath } from "@/lib/slug";
import { getOfficeRoomName } from "@/lib/livekit";
import { useRoomOccupancy } from "./use-room-participants";
import { RoomHeader } from "./room-header";

export function InviteRoomPreview({ officeId, officeName, officeDescription, workspaceId, workspaceSlug, workspaceName, currentRoom, joining, reason, retryAt, onJoin }: {
  officeId: string; officeName: string; officeDescription: string | null; workspaceId: string; workspaceSlug: string; workspaceName: string;
  currentRoom: string | null; joining: boolean; reason: string | null; retryAt?: number; onJoin: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [now, setNow] = useState(() => Date.now());
  const [waited, setWaited] = useState(false);
  const occupancy = useRoomOccupancy([{ id: officeId, workspaceId }]);
  const room = getOfficeRoomName(officeId), visibility = occupancy.visibility[room];
  const knownCount = visibility === "people" ? occupancy.people[room]?.length : occupancy.headcounts[room];
  const count = knownCount ?? 0;
  const previewState = occupancy.staleRooms.has(room) || ((visibility === "people" || visibility === "count") && knownCount === undefined) ? "unavailable" : visibility === "people" || visibility === "count" ? "ready" : visibility ? "private" : waited ? "unavailable" : "loading";
  useEffect(() => { heading.current?.focus(); }, [officeId]);
  useEffect(() => { const timer = window.setTimeout(() => setWaited(true), 5000); return () => window.clearTimeout(timer); }, [officeId]);
  useEffect(() => {
    if (!retryAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [retryAt]);
  const disabled = joining || (retryAt !== undefined && now < retryAt);
  return <div className="flex h-full min-w-0 flex-col overflow-auto bg-canvas text-base [&_.text-sm]:text-base">
    <RoomHeader officeId={officeId} officeName={officeName} officeDescription={officeDescription} workspaceId={workspaceId} workspaceSlug={workspaceSlug}
      participantCount={count} screenShareCount={0} officeUnread={0} handError={null} handsLine={null} chatOpenHere={false} onOpenChat={() => {}}
      previewState={previewState} headingRef={heading} />
    <div className="min-w-0 p-4 [overflow-wrap:anywhere] sm:p-6">
      <p className="text-ink-2">You’ve joined {workspaceName}. You’re not in this call yet.</p>
      {currentRoom && <p className="mt-2 text-ink-2">You’re in {currentRoom}. Joining will switch rooms after admission succeeds.</p>}
      <p id="invite-room-feedback" role="status" className="mt-3 text-ink-2">{joining ? "Joining…" : reason}</p>
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <button type="button" aria-disabled={disabled} aria-describedby="invite-room-feedback" onClick={() => { if (!disabled) onJoin(); }} className="min-h-11 rounded-sm bg-accent px-4 text-accent-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text">{joining ? "Joining…" : reason ? "Try again" : "Join room"}</button>
        <Link className="inline-flex min-h-11 items-center text-accent-text underline visited:text-ink-2" href={workspacePath(workspaceSlug)}>Back to {workspaceName}</Link>
      </div>
    </div>
  </div>;
}
