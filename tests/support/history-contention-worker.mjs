import { workerData, parentPort } from "node:worker_threads";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { withWorkspaceHistory, workspaceHistoryClient } from "../../src/lib/db/workspace-history.mjs";
import { loader } from "./source-loader.mjs";
const flags = new Int32Array(workerData.barrier);
const sqlite = new Database(workerData.file);
sqlite.pragma("foreign_keys=ON"); sqlite.pragma("busy_timeout=5000");
const schema = loader({})("src/lib/db/schema.ts");
let signaled = false;
// Delay at the real write-lock boundary, independently of the capture clock.
const connection = new Proxy(sqlite, { get(target, key) {
  if (key !== "prepare") { const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value; }
  return sql => {
    const statement = target.prepare(sql);
    if (signaled || !sql.startsWith("UPDATE workspace_history_state SET active_batch_id")) return statement;
    return { run(...args) {
      signaled = true; Atomics.store(flags, 0, 1); Atomics.notify(flags, 0);
      if (Atomics.wait(flags, 1, 0, 5000) === "timed-out") throw Error("fixture release timed out");
      return statement.run(...args);
    } };
  };
} });
const db = withWorkspaceHistory(drizzle(workspaceHistoryClient(connection), { schema }), connection);
db.transaction(tx => tx.update(schema.users).set({ status: "active" }).where(eq(schema.users.id, "visitor")).run());
const evidence = sqlite.prepare("SELECT b.clock_valid,b.started_at_ms,b.observed_commit_at_ms FROM workspace_history_batches b JOIN workspace_history_events e ON e.batch_id=b.id ORDER BY e.sequence DESC LIMIT 1").get();
sqlite.close(); parentPort.postMessage(evidence);
