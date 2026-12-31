/**
 * Runs once when the server starts (Next.js instrumentation hook). Starts the
 * mail sender and the background workers. Node.js only: the edge runtime has
 * no database and no SMTP.
 *
 * HUDDLECAFE_CANDIDATE=1 marks a candidate: the new version an update starts
 * behind the maintenance page to check it before switching over (no user
 * request reaches it). It sends no mail and does not run the workers that act
 * on their own (the call-access sweep, deleted-room recovery and the refusal
 * digest worker). The update snapshots the database before starting a
 * candidate and restores it on a rollback, so queued mail waits in the outbox
 * for the version that is kept: the promoted one sends it, or after a rollback
 * the old one does, from the restored database. Mail a candidate had sent would
 * be sent again from there. The deploy check refuses the flag and
 * scripts/health-detail.mjs reports it, so one left behind after an update
 * cannot go unseen.
 */
export function isCandidate(env: Record<string, string | undefined> = process.env) {
  return env.HUDDLECAFE_CANDIDATE === "1";
}

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const [{ db }, { startMailSender }, { smtpTransport }, { startCallAccessSweep }, { startDeletedRoomRecovery }, { refusalDigestPolicy, startRefusalDigestWorker }] = await Promise.all([
    import("@/lib/db"),
    import("@/lib/mail/outbox"),
    import("@/lib/email"),
    import("@/lib/livekit/eviction"),
    import("@/lib/livekit/workspace-effects"),
    import("@/lib/mail/refusal-digest"),
  ]);
  if (isCandidate()) {
    console.log("candidate: HUDDLECAFE_CANDIDATE=1, so queued mail waits for the version that is kept, and the call-access sweep, deleted-room recovery and the refusal digest worker do not run");
    return;
  }
  startMailSender(db, smtpTransport, refusalDigestPolicy);
  startRefusalDigestWorker(db);
  startCallAccessSweep();
  startDeletedRoomRecovery();
  // Removals held while a backup ran: at start, and every five minutes after (found in review: a quiet install has
  // no next removal to do them), so deleted files do not wait on disk or ride into later archives.
  const flush = () => void import("@/lib/upload-removal").then(({ flushPendingRemovals }) => flushPendingRemovals())
    .catch((error) => console.error("Failed to finish removals held during a backup:", error));
  flush();
  // A room can go in many ways (deleted, its tenant or its workspace gone), and its uploaded wallpaper goes here.
  const sweep = () => void import("@/lib/wallpaper-files").then(({ sweepWallpapers }) => sweepWallpapers(db));
  sweep();
  setInterval(sweep, 5 * 60_000).unref?.();
  setInterval(flush, 5 * 60_000).unref?.();
  const { startRecordingCleanup } = await import("@/lib/meeting-recordings/state");
  startRecordingCleanup();
}
