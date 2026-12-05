"use server";

import { db } from "@/lib/db";
import { userNotices } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { readOnboarding } from "@/lib/onboarding";
import { entryFailure, unexpectedEntryFailure } from "@/lib/stage5-feedback";

export async function dismissOnboardingNotice(key: string, workspaceId: string | null = null) {
  const invalid = () => entryFailure("dismiss-notice", "NOTICE_INVALID", "This notice is no longer available.", { recovery: "read-first", fix: "Check current notices. No other notice was changed." });
  if (typeof key !== "string" || (workspaceId !== null && (typeof workspaceId !== "string" || workspaceId.length > 200))
    || (key !== "instance-setup:1" && key !== `public-conversion:1:${workspaceId}`)) return invalid();
  const user = await getCurrentUser();
  if (!user) return invalid();
  try {
    return db.transaction((tx) => {
      const allowed = readOnboarding(tx, user.id, workspaceId, true).notices.find((notice) => notice.key === key);
      if (!allowed) return invalid();
      tx.insert(userNotices).values({ userId: user.id, notice: allowed.key, workspaceId: allowed.workspaceId }).onConflictDoNothing().run();
      return { success: true as const };
    }, { behavior: "immediate" });
  } catch (cause) {
    return unexpectedEntryFailure("dismiss-notice", "NOTICE_DISMISS_UNAVAILABLE", "Couldn’t save the dismissal. Try again once.", cause);
  }
}
