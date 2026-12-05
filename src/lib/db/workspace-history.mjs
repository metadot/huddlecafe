import { randomUUID } from "node:crypto";

const connections = new WeakMap();
const execute = new Set(["run", "get", "all", "iterate"]);
const transactionControl = /^(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

function captureMutation(state) {
  const capture = state.current;
  if (!capture) return;
  const sqlite = state.sqlite;
  if (capture.started !== null && sqlite.prepare("SELECT active_batch_id AS id FROM workspace_history_state WHERE id=1").get()?.id === capture.id) return;
  // A savepoint may have rolled an earlier capture back. Reestablish it only
  // at the next mutation, after the actual write lock has been acquired.
  sqlite.prepare("UPDATE workspace_history_state SET active_batch_id=active_batch_id WHERE id=1").run();
  capture.started = capture.now();
  sqlite.prepare("UPDATE workspace_history_state SET active_batch_id=?,active_batch_started_ms=? WHERE id=1").run(capture.id, capture.started);
}

/**
 * Observe execution, not query construction. SQLite's readonly flag also handles
 * UPDATE RETURNING, and fluent native Statement methods keep this decorated receiver.
 * @param {import('better-sqlite3').Database} sqlite
 * @returns {import('better-sqlite3').Database}
 */
export function workspaceHistoryClient(sqlite) {
  const existing = connections.get(sqlite);
  if (existing) return existing.client;
  const state = { sqlite, current: null, client: null };
  const client = new Proxy(sqlite, {
    get(target, key) {
      if (key === "prepare") return (...args) => {
        const statement = target.prepare(...args);
        const decorated = new Proxy(statement, {
          get(stmt, method) {
            const value = Reflect.get(stmt, method, stmt);
            if (typeof value !== "function" || method === "constructor") return value;
            return (...parameters) => {
              if (execute.has(method) && !stmt.readonly && !transactionControl.test(stmt.source.trimStart())) captureMutation(state);
              const result = value.apply(stmt, parameters);
              return result === stmt ? decorated : result;
            };
          },
        });
        return decorated;
      };
      if (key === "exec") return sql => {
        // exec is a write-intent API. Single readonly/control statements are exempt;
        // multiple statements are conservatively captured before executing them.
        let mutates = true;
        try { const stmt = target.prepare(sql); mutates = !stmt.readonly && !transactionControl.test(stmt.source.trimStart()); } catch { /* multi-statement exec */ }
        if (mutates) captureMutation(state);
        const result = target.exec(sql);
        return result === target ? client : result;
      };
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function" || key === "constructor") return value;
      return (...args) => { const result = value.apply(target, args); return result === target ? client : result; };
    },
  });
  state.client = client;
  connections.set(sqlite, state); connections.set(client, state);
  return client;
}

/** Bootstrap evidence begins only after the migration transaction is visibly committed. */
export function confirmWorkspaceHistory(sqlite) {
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_history_state'").get()) return;
  sqlite.prepare("UPDATE workspace_history_state SET confirmed_at_ms=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id=1 AND confirmed_at_ms IS NULL").run();
  if (sqlite.pragma("table_info(workspace_history_state)").some(column => column.name === "clock_high_water_ms")) {
    sqlite.prepare("UPDATE workspace_history_state SET clock_high_water_ms=max(clock_high_water_ms,confirmed_at_ms) WHERE id=1").run();
  }
}

/**
 * Only the outer supported transaction publishes commit evidence. Read callbacks
 * issue no history writes; external/raw connections remain explicitly untracked.
 * @template {object} T
 * @param {T} database
 * @param {import('better-sqlite3').Database} sqlite
 * @param {{now?: () => number}} options
 * @returns {T}
 */
export function withWorkspaceHistory(database, sqlite, { now = Date.now } = {}) {
  const state = connections.get(sqlite);
  if (!state || database.$client !== state.client) throw new Error("Construct Drizzle with workspaceHistoryClient before enabling history transactions.");
  return new Proxy(database, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key !== "transaction") return typeof value === "function" && key !== "constructor" ? value.bind(target) : value;
      return (callback, config) => {
        // better-sqlite3 treats nested global transactions as savepoints too.
        if (sqlite.inTransaction) return value.call(target, callback, config);
        const capture = { id: randomUUID(), started: null, now };
        let hasBatch = false;
        const result = value.call(target, tx => {
          state.current = capture;
          try {
            const answer = callback(tx);
            if (answer && typeof answer.then === "function") throw new Error("Workspace history transactions must be synchronous.");
            if (capture.started !== null) {
              const before = now();
              const last = state.sqlite.prepare("SELECT clock_high_water_ms AS at FROM workspace_history_state WHERE id=1").get()?.at;
              hasBatch = state.sqlite.prepare("UPDATE workspace_history_batches SET before_commit_at_ms=?,clock_valid=? WHERE id=?")
                .run(before, before >= capture.started && (last === null || last === undefined || capture.started >= last) ? 1 : 0, capture.id).changes > 0;
              if (hasBatch) state.sqlite.prepare("UPDATE workspace_history_state SET clock_high_water_ms=max(clock_high_water_ms,?) WHERE id=1").run(before);
              state.sqlite.prepare("UPDATE workspace_history_state SET active_batch_id=NULL,active_batch_started_ms=NULL WHERE id=1 AND active_batch_id=?").run(capture.id);
            }
            return answer;
          } finally { state.current = null; }
        }, config);
        if (hasBatch) {
          // Observation failure cannot turn a committed business mutation into a rollback.
          try {
            state.sqlite.transaction(() => {
              const observed = now();
              state.sqlite.prepare("UPDATE workspace_history_batches SET observed_commit_at_ms=?,clock_valid=CASE WHEN ?<before_commit_at_ms THEN 0 ELSE clock_valid END WHERE id=?")
                .run(observed, observed, capture.id);
              state.sqlite.prepare("UPDATE workspace_history_state SET clock_high_water_ms=max(clock_high_water_ms,?) WHERE id=1").run(observed);
            }).immediate();
          } catch { console.error("workspace_history: commit observation unavailable"); }
        }
        return result;
      };
    },
  });
}
