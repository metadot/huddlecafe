"use client";

import { useRef } from "react";
import { Settings } from "lucide-react";
import type { Office } from "@/actions/offices";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { OfficeSettingsDialog } from "./office-settings-dialog";

export type RoomSetup = { office: Office; canDelete: boolean };

export function RoomSetupMenu({ office, canDelete, workspaceSlug }: RoomSetup & { workspaceSlug: string }) {
  const cog = useRef<HTMLButtonElement>(null);
  return (
    <OfficeSettingsDialog
      office={office}
      workspaceSlug={workspaceSlug}
      canDelete={canDelete}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        cog.current?.focus();
      }}
      renderTrigger={(open, isOpen) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              ref={cog}
              type="button"
              aria-label="Room settings"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-row text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
            >
              <Settings aria-hidden className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={(event) => {
            if (isOpen) event.preventDefault();
          }}>
            <DropdownMenuItem onSelect={open}>Customize your room</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    />
  );
}
