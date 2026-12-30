import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

function loader(deps = {}) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file);
    const filename = path.resolve(file),
      require = createRequire(filename);
    const output = ts.transpileModule(readFileSync(filename, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;
    const m = { exports: {} };
    cache.set(file, m.exports);
    new Function("require", "module", "exports", output)(
      (name) => {
        if (name in deps) return deps[name];
        if (name.startsWith("@/")) return load(`src/${name.slice(2)}.ts`);
        if (name.startsWith(".") && !/\.(mjs|json)$/.test(name))
          return load(
            path.relative(
              process.cwd(),
              path.resolve(path.dirname(file), name + ".ts"),
            ),
          );
        return require(name);
      },
      m,
      m.exports,
    );
    return m.exports;
  }
  return load;
}
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-extensions-"));
  const queries=[];
  const sqlite = new Database(path.join(dir, "test.db"), {verbose:sql=>queries.push(sql)});
  sqlite.pragma("foreign_keys=ON");
  applyMigrations(sqlite, path.resolve("drizzle"));
  const schema = loader()("src/lib/db/schema.ts");
  const db = drizzle(sqlite, { schema });
  t.after(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const id of ["owner", "admin", "tenant", "visitor", "stranger"])
    db.insert(schema.users)
      .values({ id, name: id, email: `${id}@example.com` })
      .run();
  db.insert(schema.workspaces)
    .values({
      id: "ws",
      name: "Test",
      slug: "test",
      inviteCode: "test",
      ownerId: "owner",
    })
    .run();
  for (const [userId, role] of [
    ["owner", "owner"],
    ["admin", "admin"],
    ["tenant", "user"],
    ["visitor", "user"],
  ])
    db.insert(schema.workspaceMembers)
      .values({ workspaceId: "ws", userId, role })
      .run();
  db.insert(schema.offices)
    .values([
      { id: "room", workspaceId: "ws", ownerId: "tenant", name: "Tenant" },
      { id: "shared", workspaceId: "ws", name: "Shared" },
    ])
    .run();
  let actor = "tenant",
    refreshThrows = false;
  const load = loader({
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/auth": {
      getCurrentUser: async () => (actor ? { id: actor } : null),
    },
    "@/lib/livekit": { getOfficeRoomName: (id) => `office-${id}` },
    "@/lib/livekit/eviction": {},
    "next/cache": {
      revalidatePath: () => {
        if (refreshThrows) throw Error("refresh");
      },
    },
  });
  const actions = load("src/actions/offices.ts"),
    service = load("src/lib/room-extensions/server.ts"),
    commands = load("src/actions/room-extensions.ts");
  const read = () => service.readRoomExtensions(db, actor, "room");
  const patch = (ids, rev = read().data.extensionsRevision) => ({
    extensions: {
      expectedExtensionsRevision: rev,
      selections: ids.map((extensionId) => ({
        extensionId,
        configVersion: 1,
        config: {},
      })),
    },
  });
  return {
    db,
    schema,
    sqlite,
    queries,
    load,
    actions,
    service,
    commands,
    read,
    patch,
    setActor: (v) => (actor = v),
    failRefresh: () => (refreshThrows = true),
  };
}

test("catalog validates trusted ids, versions, strict configs and byte limits", () => {
  const c = loader()("src/lib/room-extensions/catalog.ts");
  assert.equal(c.ROOM_EXTENSION_CATALOG.length, 6);
  assert.equal(new Set(c.ROOM_EXTENSION_CATALOG.map((x) => x.id)).size, 6);
  const v = loader()("src/lib/room-extensions/validation.ts");
  assert.equal(
    v.validateSelections(
      [{ extensionId: "romeo", configVersion: 1, config: {} }],
      [],
    ).success,
    true,
  );
  for (const selection of [
    { extensionId: "https://evil", configVersion: 1, config: {} },
    { extensionId: "romeo", configVersion: 2, config: {} },
    { extensionId: "romeo", configVersion: 1, config: { url: "x" } },
    { extensionId: "marmalade", configVersion: 1, config: { url: "x" } },
    {
      extensionId: "romeo",
      configVersion: 1,
      config: { text: "🐕".repeat(600) },
    },
  ])
    assert.equal(v.validateSelections([selection], []).success, false);
  assert.equal(
    v.validateSelections(
      Array(7).fill({ extensionId: "romeo", configVersion: 1, config: {} }),
      [],
    ).success,
    false,
  );
});

// Value: protects=the cat can share a room with every existing extra; fails_when=the
// catalog, validation or persistence drops a choice; why_new=a third pet fills the last
// available slot; seam=settings action and SQLite read; no_claim=browser rendering
test("Marmalade can be saved with Romeo and all the other room extras", async (t) => {
  const f = fixture(t);
  const ids = ["romeo", "marmalade", "mouse", "ants", "plant", "stopwatch"];
  const saved = await f.actions.updateOffice("room", f.patch(ids));
  assert.equal(saved.success, true, saved.error);
  const { selections } = f.read().data;
  assert.deepEqual(selections.filter(x => x.available).map(x => x.extensionId), ids);
  assert.equal(selections[1].displayName, "Marmalade");
});

test("atomic settings preserve omitted fields and require frozen raw baselines", async (t) => {
  const f = fixture(t);
  const before = f.read().data;
  assert.equal(
    (await f.actions.updateOffice("room", { description: "Hello" })).success,
    false,
  );
  const patch = {
    description: "Hello",
    baselines: { description: { value: null, revision: 0 } },
    ...f.patch(["romeo", "stopwatch"]),
  };
  assert.equal((await f.actions.updateOffice("room", patch)).success, true);
  const after = f.read().data;
  assert.equal(after.fields.description, "Hello");
  assert.equal(after.revisions.description, 1);
  assert.equal(after.selections.length, 2);
  const conflict = await f.actions.updateOffice("room", {
    ...patch,
    description: "Old draft",
  });
  assert.equal(conflict.code, "conflict");
  assert.equal(f.read().data.fields.description, "Hello");
  assert.equal(
    (
      await f.actions.updateOffice("room", {
        description: "",
        baselines: { description: { value: "Hello", revision: 1 } },
      })
    ).success,
    true,
  );
  assert.equal(
    (
      await f.actions.updateOffice("room", {
        description: "ABA",
        baselines: { description: { value: null, revision: 0 } },
      })
    ).code,
    "conflict",
  );
  assert.equal(before.fields.placeWord, null);
});

test("stopwatch persists through unrelated edits and rejects removed/readded commands", async (t) => {
  const f = fixture(t);
  await f.actions.updateOffice("room", f.patch(["stopwatch"]));
  let s = f.read().data;
  const command = (command, snapshot = s) =>
    f.commands.commandStopwatch("room", {
      command,
      expectedExtensionsRevision: snapshot.extensionsRevision,
      expectedStopwatchRevision: snapshot.stopwatch.revision,
    });
  const started = await command("start");
  assert.equal(started.success, true);
  assert.notEqual(started.data.stopwatch.startedAtMs, null);
  const original = started.data;
  await f.actions.updateOffice("room", f.patch(["stopwatch", "plant"]));
  assert.deepEqual(f.read().data.stopwatch, original.stopwatch);
  assert.equal((await command("pause", original)).code, "conflict");
  s = f.read().data;
  assert.equal((await command("pause")).success, true);
  s = f.read().data;
  assert.equal(
    (await command("pause")).data.stopwatch.revision,
    s.stopwatch.revision,
  );
  await f.actions.updateOffice("room", f.patch([]));
  await f.actions.updateOffice("room", f.patch(["stopwatch"]));
  assert.equal((await command("reset", s)).code, "conflict");
  assert.equal(f.read().data.stopwatch.accumulatedMs, 0);
  assert.equal(f.sqlite.pragma("foreign_keys", { simple: true }), 1);
  f.db.delete(f.schema.offices).where(eq(f.schema.offices.id, "room")).run();
  assert.equal(f.db.select().from(f.schema.officeExtensions).all().length, 0);
  assert.equal(f.db.select().from(f.schema.officeStopwatches).all().length, 0);
});

test("authorization precedes current data; disabled preserves selections and ordinary saves", async (t) => {
  const f = fixture(t);
  await f.actions.updateOffice("room", f.patch(["plant"]));
  f.setActor("visitor");
  assert.equal(f.read().success, true);
  assert.equal(f.read().data.canControl, false);
  assert.equal(
    (await f.actions.updateOffice("room", f.patch([]))).success,
    false,
  );
  f.setActor("stranger");
  assert.equal(f.read().success, false);
  f.setActor(null);
  assert.equal((await f.actions.updateOffice("room", {})).success, false);
  f.setActor("tenant");
  const previous = process.env.ROOM_EXTENSIONS_ENABLED;
  process.env.ROOM_EXTENSIONS_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.ROOM_EXTENSIONS_ENABLED;
    else process.env.ROOM_EXTENSIONS_ENABLED = previous;
  });
  assert.equal(f.read().data.availability, "disabled");
  assert.equal(
    (await f.actions.updateOffice("room", f.patch([]))).code,
    "disabled",
  );
  assert.equal(
    (
      await f.actions.updateOffice("room", {
        description: "Kept",
        baselines: { description: { value: null, revision: 0 } },
      })
    ).success,
    true,
  );
  assert.equal(f.read().data.selections.length, 1);
});

test("successful commit survives refresh failure and retired selections stay inert and removable", async (t) => {
  const f = fixture(t);
  f.failRefresh();
  assert.equal(
    (await f.actions.updateOffice("room", f.patch(["plant"]))).success,
    true,
  );
  const row = f.db.select().from(f.schema.officeExtensions).get();
  f.db
    .update(f.schema.officeExtensions)
    .set({ configVersion: 99 })
    .where(eq(f.schema.officeExtensions.officeId, "room"))
    .run();
  const s = f.read().data;
  assert.equal(s.selections[0].available, false);
  assert.equal(s.selections[0].displayName, row.displayName);
  assert.equal(
    (
      await f.actions.updateOffice("room", {
        extensions: {
          expectedExtensionsRevision: s.extensionsRevision,
          selections: s.selections.map(
            ({ extensionId, configVersion, config }) => ({
              extensionId,
              configVersion,
              config,
            }),
          ),
        },
      })
    ).success,
    true,
  );
  assert.equal(
    (await f.actions.updateOffice("room", f.patch([]))).success,
    true,
  );
});

test("stopwatch commands authorize every actor and shared-room policy, with no writes on reads", async (t) => {
  const f = fixture(t);
  await f.actions.updateOffice("room", f.patch(["stopwatch"]));
  const command = (room = "room") =>
    f.commands.commandStopwatch(room, {
      command: "start",
      expectedExtensionsRevision: 1,
      expectedStopwatchRevision: 0,
    });
  for (const actor of ["visitor", "stranger"]) {
    f.setActor(actor);
    const denied = await command();
    assert.equal(denied.code, "forbidden");
    assert.equal(denied.current, undefined);
  }
  f.setActor(null);
  assert.equal((await command()).code, "unauthenticated");
  for (const actor of ["admin", "owner", "tenant"]) {
    f.setActor(actor);
    assert.equal((await command()).success, actor === "admin");
  }
  f.setActor("owner");
  assert.equal(
    (await f.actions.updateOffice("shared", f.patch(["stopwatch"], 0))).success,
    true,
  );
  f.setActor("tenant");
  assert.equal((await command("shared")).code, "forbidden");
  f.setActor("admin");
  assert.equal((await command("shared")).success, true);
  const changes = f.sqlite.prepare("SELECT total_changes() n").get().n;
  for (let i = 0; i < 10; i++) f.read();
  assert.equal(f.sqlite.prepare("SELECT total_changes() n").get().n, changes);
  const previous = process.env.ROOM_EXTENSIONS_ENABLED;
  process.env.ROOM_EXTENSIONS_ENABLED = "false";
  try {
    assert.equal((await command()).code, "disabled");
  } finally {
    if (previous === undefined) delete process.env.ROOM_EXTENSIONS_ENABLED;
    else process.env.ROOM_EXTENSIONS_ENABLED = previous;
  }
});

test("read endpoint authenticates, conceals other workspaces and never caches snapshots", async (t) => {
  const f = fixture(t);
  const { GET } = f.load("src/app/api/offices/[officeId]/extensions/route.ts");
  const get = () =>
    GET(new Request("http://local/api/offices/room/extensions"), {
      params: Promise.resolve({ officeId: "room" }),
    });
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal((await response.json()).data.actorId, "tenant");
  f.setActor("stranger");
  const hidden = await get();
  assert.equal(hidden.status, 404);
  assert.match(
    hidden.headers.get("content-type"),
    /application\/problem\+json/,
  );
  f.setActor(null);
  assert.equal((await get()).status, 401);
});

test("existing-office migration preserves child rows and rollback-compatible ordinary writes", async (t) => {
  const { cpSync, writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = path.join(dir, "old");
  cpSync("drizzle", old, { recursive: true });
  const journal = JSON.parse(
    readFileSync(path.join(old, "meta/_journal.json"), "utf8"),
  );
  journal.entries = journal.entries.filter((x) => x.idx < 20);
  writeFileSync(path.join(old, "meta/_journal.json"), JSON.stringify(journal));
  const sqlite = new Database(path.join(dir, "test.db"));
  t.after(() => sqlite.close());
  sqlite.pragma("foreign_keys=ON");
  applyMigrations(sqlite, old);
  sqlite.exec(
    "INSERT INTO users(id,name,email,created_at) VALUES('u','User','u@test',1); INSERT INTO workspaces(id,name,slug,invite_code,owner_id,created_at) VALUES('w','Work','work','invite','u',1); INSERT INTO offices(id,workspace_id,owner_id,name,description,place_word,created_at) VALUES('o','w','u','User','Keep me','Den',1); INSERT INTO knocks(id,office_id,knocker_id,created_at) VALUES('k','o','u',1); INSERT INTO office_messages(id,office_id,sender_id,content,created_at) VALUES('m','o','u','Keep this message',1); INSERT INTO office_message_reads(user_id,message_id,read_at) VALUES('u','m',1);",
  );
  applyMigrations(sqlite, path.resolve("drizzle"));
  for (const table of [
    "offices",
    "knocks",
    "office_messages",
    "office_message_reads",
  ])
    assert.equal(sqlite.prepare(`SELECT count(*) n FROM ${table}`).get().n, 1);
  assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
  assert.equal(
    sqlite.prepare("SELECT description_revision n FROM offices").get().n,
    0,
  );
  assert.deepEqual(sqlite.prepare("SELECT occupancy_visibility AS visibility, occupancy_visibility_revision AS revision FROM offices WHERE id='o'").get(), {visibility:"people",revision:0});
  // The previous image can continue writing its original set of columns.
  sqlite
    .prepare("UPDATE offices SET description='Old image edit' WHERE id='o'")
    .run();
  assert.equal(
    sqlite.prepare("SELECT place_word s FROM offices").get().s,
    "Den",
  );
});


test("a normal extension snapshot stays within the SQL statement budget", t => {
 const f=fixture(t);f.queries.length=0;const result=f.read();assert.equal(result.success,true);
 assert.equal(f.queries.filter(sql=>/^select/i.test(sql)).length,3);
 assert.equal(f.queries.some(sql=>/^(insert|update|delete)/i.test(sql)),false);
});

test("workspace and tenant deletion cascade through selected stopwatch state", async t => {
 for(const parent of ['workspace','tenant']) {
  const f=fixture(t);await f.actions.updateOffice('room',f.patch(['romeo','stopwatch']));
  if(parent==='workspace')f.db.delete(f.schema.workspaces).where(eq(f.schema.workspaces.id,'ws')).run();
  else f.db.delete(f.schema.users).where(eq(f.schema.users.id,'tenant')).run();
  assert.equal(f.db.select().from(f.schema.officeExtensions).all().length,0);
  assert.equal(f.db.select().from(f.schema.officeStopwatches).all().length,0);
  assert.deepEqual(f.sqlite.pragma('foreign_key_check'),[]);
 }
});

test("an unreadable installed config is inert and preserved verbatim during other selection edits", async (t) => {
  const f=fixture(t);
  await f.actions.updateOffice("room",f.patch(["romeo"]));
  for(const raw of ["null","[]","{broken"]){
    f.sqlite.prepare("UPDATE office_extensions SET config = ? WHERE extension_id = 'romeo'").run(raw);
    const before=f.read().data;
    assert.equal(before.selections.find(x=>x.extensionId==="romeo").available,false);
    assert.equal((await f.actions.updateOffice("room",f.patch(["romeo","plant"]))).success,true);
    assert.equal(f.sqlite.prepare("SELECT config FROM office_extensions WHERE extension_id = 'romeo'").get().config,raw);
    assert.equal(f.read().data.selections.find(x=>x.extensionId==="plant").available,true);
    assert.equal((await f.actions.updateOffice("room",f.patch(["romeo"]))).success,true);
  }
  assert.equal((await f.actions.updateOffice("room",f.patch([]))).success,true);
  assert.deepEqual(f.read().data.selections,[]);
});


test("room visibility defaults to people and saves atomically with revision checks and authorization", async (t) => {
  const f = fixture(t);
  assert.equal(f.read().data.fields.occupancyVisibility, "people");
  const patch = { occupancyVisibility: "count", description: "Private meeting",
    baselines: { occupancyVisibility: { value: "people", revision: 0 }, description: { value: null, revision: 0 } } };
  assert.equal((await f.actions.updateOffice("room", patch)).success, true);
  assert.equal(f.read().data.fields.occupancyVisibility, "count");
  assert.equal(f.read().data.revisions.occupancyVisibility, 1);
  assert.equal((await f.actions.updateOffice("room", patch)).code, "conflict");
  for (const actor of ["visitor", "stranger"]) {
    f.setActor(actor);
    assert.equal((await f.actions.updateOffice("room", { occupancyVisibility: "presence", baselines: { occupancyVisibility: { value: "count", revision: 1 } } })).code, "forbidden");
  }
  f.setActor("admin");
  assert.equal((await f.actions.updateOffice("room", { occupancyVisibility: "presence", baselines: { occupancyVisibility: { value: "count", revision: 1 } } })).success, true);
  assert.equal((await f.actions.updateOffice("room", { occupancyVisibility: "invalid" })).code, "validation");
  assert.equal(f.read().data.fields.occupancyVisibility, "presence");
  const access = f.load("src/lib/livekit/access.ts");
  f.sqlite.prepare("UPDATE offices SET door_state = 'ask' WHERE id = 'room'").run();
  assert.equal(access.entryDecisionForRoom("visitor", "office-room").reason, "knock", "visibility never grants entry");
  assert.equal(access.occupancyVisibilityForRooms(["office-room"], "visitor").get("office-room"), "presence");
});
