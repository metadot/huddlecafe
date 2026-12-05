"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import {
  deactivateAccount,
  grantInstanceAdmin,
  listAccounts,
  reactivateAccount,
  revokeInstanceAdmin,
  type AccountFilter,
  type AccountPage,
  type AdminSource,
  type InstanceAccount,
} from "@/actions/instance-admin";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export type RowAction = "deactivate" | "reactivate" | "grant" | "revoke";
export type AccountsLoad = { status: "loading" } | { status: "error" } | { status: "ready"; data: AccountPage };

const ACTIONS: Record<RowAction, (id: string) => ReturnType<typeof deactivateAccount>> = {
  deactivate: deactivateAccount,
  reactivate: reactivateAccount,
  grant: grantInstanceAdmin,
  revoke: revokeInstanceAdmin,
};

/** What each action says while it runs, and once it has. */
const PROGRESS: Record<RowAction, string> = {
  deactivate: "Deactivating…",
  reactivate: "Reactivating…",
  grant: "Making admin…",
  revoke: "Removing admin…",
};
export const DONE: Record<RowAction, string> = {
  deactivate: "Deactivated. Their call ends within a minute.",
  reactivate: "Reactivated. They can sign in again.",
  grant: "Now an instance admin.",
  revoke: "No longer an instance admin.",
};

const FILTERS: { value: AccountFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "deactivated", label: "Deactivated" },
  { value: "admins", label: "Admins" },
];

const ADMIN_WORDS: Record<AdminSource, string> = {
  env: "Admin · INSTANCE_ADMINS",
  granted: "Admin · granted",
  bootstrap: "Admin · first account (development)",
};

const LOCKED_WORDS = {
  self: "This is you. Another instance admin can change your account.",
  env: "Listed in INSTANCE_ADMINS, so only that setting changes this account.",
} as const;

/** Refusal reasons, as the page names them. */
export const REFUSAL_WORDS: Record<string, string> = {
  policy: "Sign-up closed to them",
  domain_not_allowed: "Domain not listed",
  blocked_domain: "Blocked domain",
  invite_invalid: "Invite no longer valid, or workspace full",
  daily_limit: "Today's sign-up limit reached",
  domain_cap: "One domain's share of today used up",
  deactivated: "Deactivated account",
};

/** `record` without `key`. */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const rest = { ...record };
  delete rest[key];
  return rest;
}

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "Never");

/** "Design", "Design and Support", "Design, Ops and Sales", "Design, Ops, Sales and 2 more". */
function nameList({ count, names }: { count: number; names: string[] }): string {
  const parts = count > names.length ? [...names, `${count - names.length} more`] : names;
  return parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** What deactivating leaves behind in the workspaces an account owns; null when it owns none. */
function ownedWarning(owns: InstanceAccount["owns"]): string | null {
  if (owns.count === 0) return null;
  const one = owns.count === 1;
  return `They own ${nameList(owns)}. ${one ? "Its" : "Their"} members keep working, but nobody can hand ${one ? "it" : "those workspaces"} over while they are deactivated.`;
}

/**
 * The install's accounts: search by address, three filters, 50 a page, and on
 * each row what an instance admin may do to it. A row's action shows its
 * progress and its error on that row alone.
 */
export function AccountsSection({ refusals }: { refusals: Record<string, number> }) {
  const [searchDraft, setSearchDraft] = useState("");
  const [request, setRequest] = useState<{ query: string; filter: AccountFilter; page: number }>({ query: "", filter: "all", page: 1 });
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<AccountsLoad>({ status: "loading" });
  const [busy, setBusy] = useState<Record<string, RowAction>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<InstanceAccount | null>(null);
  // The button that opened the dialog, so focus goes back to it.
  const returnFocus = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let current = true;
    listAccounts(request)
      .then((result) => {
        if (!current) return;
        if (!result.success || !result.data) {
          setLoad({ status: "error" });
          return;
        }
        // A row action can empty the last page; show the page that is last now.
        const { total, pageSize, page } = result.data;
        const last = Math.max(1, Math.ceil(total / pageSize));
        if (page > last) setRequest((asked) => ({ ...asked, page: last }));
        else setLoad({ status: "ready", data: result.data });
      })
      .catch(() => {
        if (current) setLoad({ status: "error" });
      });
    return () => {
      current = false;
    };
  }, [request, attempt]);

  function show(next: Partial<typeof request>) {
    setLoad({ status: "loading" });
    setRowErrors({});
    setRequest({ ...request, page: 1, ...next });
  }

  async function act(account: InstanceAccount, action: RowAction) {
    if (busy[account.id]) return;
    setBusy((all) => ({ ...all, [account.id]: action }));
    setRowErrors((all) => without(all, account.id));
    setNotice(null);
    let message: string | null = null;
    try {
      const result = await ACTIONS[action](account.id);
      if (result.success && result.data) {
        const updated = result.data.account;
        setLoad((state) => state.status === "ready"
          ? { status: "ready", data: { ...state.data, accounts: state.data.accounts.map((row) => (row.id === updated.id ? updated : row)) } }
          : state);
        setNotice(`${account.email}: ${DONE[action]}`);
        // Read the page again with its search and filter: the account may no
        // longer belong under it (reactivated under Deactivated, no longer an
        // admin under Admins), and the total has changed.
        setAttempt((n) => n + 1);
      } else {
        message = result.error ?? "Couldn't change this account. Try again.";
      }
    } catch {
      message = "Couldn't reach the server. Check your connection and try again.";
    }
    if (message) setRowErrors((all) => ({ ...all, [account.id]: message }));
    setBusy((all) => without(all, account.id));
  }

  const warning = confirming ? ownedWarning(confirming.owns) : null;

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
        <form
          role="search"
          className="flex min-w-0 flex-1 flex-col gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            show({ query: searchDraft.trim() });
          }}
        >
          <label htmlFor="account-search" className="text-sm font-medium text-ink">
            Search by email
          </label>
          <div className="flex gap-2">
            <input
              id="account-search"
              type="search"
              autoComplete="off"
              spellCheck={false}
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
              placeholder="name@example.com"
              className="h-11 min-w-0 flex-1 rounded-sm border border-line bg-raised px-3 text-sm text-ink placeholder:text-ink-3 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-text md:h-9"
            />
            <Button type="submit" variant="outline" className="h-11 md:h-9">
              Search
            </Button>
          </div>
        </form>
        <fieldset className="min-w-0">
          <legend className="sr-only">Show</legend>
          <div className="flex">
            {FILTERS.map((option) => (
              <label
                key={option.value}
                className={cn(
                  "-ml-px flex h-11 cursor-pointer items-center border border-line px-3 text-sm transition-colors first:ml-0 first:rounded-l-sm last:rounded-r-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-accent-text md:h-9",
                  request.filter === option.value ? "bg-raised text-ink shadow-[inset_0_-2px_0_var(--accent-text)] hover:bg-raised-hover" : "text-ink-2 hover:bg-raised hover:text-ink"
                )}
              >
                <input
                  type="radio"
                  name="account-filter"
                  value={option.value}
                  checked={request.filter === option.value}
                  onChange={() => show({ filter: option.value })}
                  className="sr-only"
                />
                {option.label}
              </label>
            ))}
          </div>
        </fieldset>
      </div>

      <p role="status" className={cn("min-h-5 text-sm", notice ? "text-open" : "")}>
        {notice ?? ""}
      </p>

      <AccountsList
        load={load}
        searched={request.query !== "" || request.filter !== "all"}
        busy={busy}
        rowErrors={rowErrors}
        onRetry={() => {
          setLoad({ status: "loading" });
          setAttempt((n) => n + 1);
        }}
        onAction={(account, action, button) => {
          if (action === "deactivate") {
            returnFocus.current = button;
            setConfirming(account);
          } else {
            void act(account, action);
          }
        }}
        onPage={(page) => show({ page, query: request.query, filter: request.filter })}
      />

      <RefusalCounts counts={refusals} />

      <Dialog open={confirming !== null} onOpenChange={(open) => { if (!open) setConfirming(null); }}>
        <DialogContent
          className="border-line bg-surface"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-ink">Deactivate {confirming?.name || confirming?.email}?</DialogTitle>
            <DialogDescription className="text-ink-2">
              <span className="font-mono text-ink">{confirming?.email}</span> is signed out everywhere, leaves any call
              within a minute, and can&apos;t sign in until you reactivate the account. Their workspaces, rooms and
              messages stay.
              {warning ? ` ${warning}` : null}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="ghost" className="h-11 md:h-9" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="h-11 md:h-9"
              onClick={() => {
                const account = confirming;
                setConfirming(null);
                if (account) void act(account, "deactivate");
              }}
            >
              Deactivate account
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * The list itself, drawn from what it is given: skeleton rows while loading,
 * the error with Retry, the empty states, or the rows and their pages.
 */
export function AccountsList({
  load,
  searched,
  busy,
  rowErrors,
  onRetry,
  onAction,
  onPage,
}: {
  load: AccountsLoad;
  /** Whether a search or a filter narrowed the list, which decides the empty state's words. */
  searched: boolean;
  busy: Record<string, RowAction>;
  rowErrors: Record<string, string>;
  onRetry: () => void;
  onAction: (account: InstanceAccount, action: RowAction, button: HTMLButtonElement | null) => void;
  onPage: (page: number) => void;
}) {
  if (load.status === "loading") {
    return (
      <div>
        <p role="status" className="sr-only">Loading accounts…</p>
        <ul aria-hidden className="divide-y divide-line border-y border-line" data-accounts-loading>
          {[0, 1, 2, 3, 4].map((row) => (
            <li key={row} className="flex items-center justify-between gap-4 py-3">
              <div className="min-w-0 flex-1 space-y-2">
                <Skeleton className="h-4 w-56 max-w-full" />
                <Skeleton className="h-3 w-32" />
              </div>
              <Skeleton className="h-9 w-24" />
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if (load.status === "error") {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 border-l-2 border-shut pl-3 text-sm text-shut">
        Couldn&apos;t load accounts.
        <Button type="button" variant="outline" className="h-11 md:h-9" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }
  const { accounts, total, page, pageSize } = load.data;
  if (accounts.length === 0 && page === 1) {
    return <p className="border-y border-line py-6 text-sm text-ink-2">{searched ? "No account matches" : "Nobody here yet"}</p>;
  }
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="space-y-3">
      <ul className="divide-y divide-line border-y border-line" aria-label="Accounts">
        {accounts.map((account) => (
          <AccountRow
            key={account.id}
            account={account}
            busy={busy[account.id]}
            error={rowErrors[account.id]}
            onAction={onAction}
          />
        ))}
      </ul>
      <nav aria-label="Account pages" className="flex flex-wrap items-center justify-between gap-3">
        <p className="annot text-ink-3">
          Page {page} of {pages} · {total} {total === 1 ? "account" : "accounts"}
        </p>
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="h-11 md:h-9" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            Previous
          </Button>
          <Button type="button" variant="outline" className="h-11 md:h-9" disabled={page >= pages} onClick={() => onPage(page + 1)}>
            Next
          </Button>
        </div>
      </nav>
    </div>
  );
}

function AccountRow({
  account,
  busy,
  error,
  onAction,
}: {
  account: InstanceAccount;
  busy?: RowAction;
  error?: string;
  onAction: (account: InstanceAccount, action: RowAction, button: HTMLButtonElement | null) => void;
}) {
  const statusAction: RowAction = account.status === "active" ? "deactivate" : "reactivate";
  const adminAction: RowAction = account.admin ? "revoke" : "grant";
  const reasonId = `account-${account.id}-locked`;
  const errorId = `account-${account.id}-error`;
  // Deactivating yourself or an INSTANCE_ADMINS address is refused; so is
  // changing their admin status. Reactivating is never locked.
  const locked = (action: RowAction) => account.locked !== null && action !== "reactivate";

  const button = (action: RowAction, label: string) => {
    const running = busy === action;
    const off = locked(action);
    return (
      <Button
        type="button"
        variant={action === "deactivate" ? "destructive" : "outline"}
        className="h-11 md:h-9"
        disabled={off}
        // Busy stays focusable (aria-disabled), so focus is not lost while it runs.
        aria-disabled={busy ? true : undefined}
        aria-describedby={[off ? reasonId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined}
        data-action={action}
        onClick={(event) => {
          if (!busy && !off) onAction(account, action, event.currentTarget);
        }}
      >
        {running ? <Loader2 aria-hidden className="animate-spin" /> : null}
        {running ? PROGRESS[action] : label}
      </Button>
    );
  };

  const details = (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs md:flex md:flex-wrap md:gap-x-4">
      <div className="contents md:flex md:gap-1.5">
        <dt className="annot annot-caps text-ink-3">Workspaces</dt>
        <dd className="min-w-0 text-ink-2">
          {account.workspaces.count === 0
            ? "None"
            : `${account.workspaces.count} · ${account.workspaces.names.join(", ")}${account.workspaces.count > account.workspaces.names.length ? ", …" : ""}`}
        </dd>
      </div>
      {account.owns.count > 0 ? (
        <div className="contents md:flex md:gap-1.5">
          <dt className="annot annot-caps text-ink-3">Owns</dt>
          <dd className="min-w-0 text-ink-2">
            {`${account.owns.count} · ${account.owns.names.join(", ")}${account.owns.count > account.owns.names.length ? ", …" : ""}`}
          </dd>
        </div>
      ) : null}
      <div className="contents md:flex md:gap-1.5">
        <dt className="annot annot-caps text-ink-3">Created</dt>
        <dd className="annot text-ink-2">{day(account.createdAt)}</dd>
      </div>
      <div className="contents md:flex md:gap-1.5">
        <dt className="annot annot-caps text-ink-3">Last active</dt>
        <dd className="annot text-ink-2">{day(account.lastActiveAt)}</dd>
      </div>
    </dl>
  );

  return (
    <li className="py-3" data-account={account.id}>
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between md:gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="min-w-0 truncate font-mono text-sm text-ink">{account.email}</span>
            {account.status === "deactivated" ? (
              <span className="border-l-2 border-shut pl-1.5 text-xs text-shut">Deactivated</span>
            ) : (
              <span className="border-l-2 border-open pl-1.5 text-xs text-ink-2">Active</span>
            )}
            {account.admin ? (
              <span className="annot rounded-xs border border-line px-1.5 py-0.5 text-accent-text">{ADMIN_WORDS[account.admin]}</span>
            ) : null}
          </div>
          <p className="truncate text-sm text-ink-2">{account.name}</p>
          <div className="hidden pt-1 md:block">{details}</div>
          <details className="group pt-1 md:hidden">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-xs text-ink-2 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-text [&::-webkit-details-marker]:hidden">
              <ChevronRight aria-hidden className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />
              Details
            </summary>
            <div className="pb-1">{details}</div>
          </details>
        </div>
        <div className="flex flex-wrap gap-2 md:shrink-0 md:justify-end">
          {button(statusAction, statusAction === "deactivate" ? "Deactivate" : "Reactivate")}
          {button(adminAction, adminAction === "grant" ? "Make admin" : "Remove admin")}
        </div>
      </div>
      {account.locked ? (
        <p id={reasonId} className="mt-2 text-xs text-ink-3">
          {LOCKED_WORDS[account.locked]}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="mt-2 border-l-2 border-shut pl-2 text-xs text-shut">
          {error}
        </p>
      ) : null}
    </li>
  );
}

/** Refused sign-in requests in the last 24 hours, by reason. */
export function RefusalCounts({ counts }: { counts: Record<string, number> }) {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return (
    <section aria-labelledby="refusal-counts-heading" className="border-t border-line pt-4">
      <h3 id="refusal-counts-heading" className="text-sm font-medium text-ink">
        Refused sign-ups, last 24 hours
      </h3>
      <p className="mt-1 text-xs text-ink-2">
        {total === 0 ? "None. " : ""}Counted in memory, so a restart starts again from zero. Each refusal is also a
        signup_refused line in the server log.
      </p>
      <dl className="mt-3 grid gap-x-6 gap-y-1 sm:grid-cols-2">
        {Object.entries(REFUSAL_WORDS).map(([reason, words]) => (
          <div key={reason} className="flex items-baseline justify-between gap-3 border-b border-line py-1.5">
            <dt className="text-sm text-ink-2">{words}</dt>
            <dd className="annot text-ink">{counts[reason] ?? 0}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
