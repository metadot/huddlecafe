"use client";

import { useEffect, useRef, useState } from "react";
import { getWorkspaceMembers } from "@/actions/workspaces";

export type RoomPerson = { id: string; name: string; avatarUrl: string | null };

/**
 * The workspace's people, for their faces on the call's tiles and for who could
 * be asked in. The call itself knows only a name and an id. Read once, and
 * again when somebody walks in who was not a member at the time.
 *
 * Null until the first answer; a read that fails keeps what we have, since a
 * tile without a photo still shows initials.
 */
export function useRoomPeople(workspaceId: string, present: string[]): RoomPerson[] | null {
  const [people, setPeople] = useState<RoomPerson[] | null>(null);
  // Who has been asked about: a guest the workspace does not list is asked once.
  const asked = useRef(new Set<string>());
  const presentKey = [...present].sort().join(" ");

  useEffect(() => {
    const ids = presentKey ? presentKey.split(" ") : [];
    if (asked.current.size > 0 && ids.every((id) => asked.current.has(id))) return;
    let cancelled = false;
    getWorkspaceMembers(workspaceId).then((members) => {
      if (cancelled) return;
      asked.current = new Set([...members.map((member) => member.id), ...ids]);
      setPeople(members.map(({ id, name, avatarUrl }) => ({ id, name, avatarUrl })));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [workspaceId, presentKey]);

  return people;
}
