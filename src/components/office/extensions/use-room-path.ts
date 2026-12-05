"use client";
import { useSearchParams } from "next/navigation";
import { workspacePath } from "@/lib/slug";
/** Recovery follows room links while present in the current URL; it is never stored. */
export function useRoomPath() {
  const search = useSearchParams(),
    safe = search.get("room-extras") === "off";
  return (slug: string, id: string) =>
    workspacePath(slug, "office", id) + (safe ? "?room-extras=off" : "");
}
