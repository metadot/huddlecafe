import assert from "node:assert/strict";
import { test } from "node:test";
import { loader } from "./support/source-loader.mjs";

test("Node startup composes digest admission with the outbox and starts the bounded coordinator", async (t) => {
  const calls = []; const db = {}, smtp = () => {}, policy = () => {};
  const { register } = loader({
    "@/lib/db": { db }, "@/lib/email": { smtpTransport: smtp },
    "@/lib/mail/outbox": { startMailSender: (...args) => calls.push(["outbox", ...args]) },
    "@/lib/mail/refusal-digest": { refusalDigestPolicy: policy, startRefusalDigestWorker: (store) => calls.push(["digest", store]) },
    "@/lib/livekit/eviction": { startCallAccessSweep() {} },
    "@/lib/wallpaper-files": { sweepWallpapers: async () => {} },
    "@/lib/livekit/workspace-effects": { startDeletedRoomRecovery() {} },
    "@/lib/meeting-recordings/state": { startRecordingCleanup() {} },
  })("src/instrumentation.ts");
  const previous = process.env.NEXT_RUNTIME;
  t.after(() => { if (previous === undefined) delete process.env.NEXT_RUNTIME; else process.env.NEXT_RUNTIME = previous; });
  process.env.NEXT_RUNTIME = "edge"; await register(); assert.equal(calls.length, 0);
  process.env.NEXT_RUNTIME = "nodejs"; await register();
  assert.deepEqual(calls, [["outbox", db, smtp, policy], ["digest", db]]);
});
