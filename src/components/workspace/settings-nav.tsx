"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Settings, Users, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { workspacePath } from "@/lib/slug";

interface SettingsNavProps {
  workspaceSlug: string;
  /** The owner and admins see every settings page; nobody else sees any. */
  canManage: boolean;
}

const navItems = [
  {
    label: "Workspace",
    href: (slug: string) => workspacePath(slug, "settings"),
    icon: Settings,
  },
  {
    label: "Users",
    href: (slug: string) => workspacePath(slug, "settings", "users"),
    icon: Users,
  },
  {
    label: "Access",
    href: (slug: string) => workspacePath(slug, "settings", "access"),
    icon: ShieldCheck,
  },
];

export function SettingsNav({ workspaceSlug, canManage }: SettingsNavProps) {
  const pathname = usePathname();
  const items = canManage ? navItems : [];

  if (items.length === 0) return null;

  return (
    <nav
      aria-label="Settings"
      /*
       * A row of tabs on a phone, a column on a desktop. The fixed 14rem column was
       * held at every width, which is what crushed the content beside it.
       */
      className="shrink-0 overflow-x-auto border-b border-line p-2 sm:w-56 sm:overflow-visible sm:border-b-0 sm:border-r sm:p-3"
    >
      <ul className="flex gap-1 sm:flex-col">
        {items.map((item) => {
          const href = item.href(workspaceSlug);
          const isActive = pathname === href;

          return (
            <li key={item.label}>
              <Link
                href={href}
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  "flex h-10 items-center gap-2.5 whitespace-nowrap rounded-sm px-3 text-sm transition-colors",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text",
                  isActive
                    ? "bg-raised font-medium text-ink shadow-[inset_2px_0_0_var(--accent)]"
                    : "text-ink-2 hover:bg-raised hover:text-ink"
                )}
              >
                <item.icon aria-hidden className="h-4 w-4 shrink-0" />
                {item.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
