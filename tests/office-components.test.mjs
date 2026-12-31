import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

// Same loader as tests/chat-components.test.mjs (transpile a .tsx source and run it with an
// injected `require`), plus a `stubs` map for the modules an office component reaches for
// through the "@/" alias or a relative path, which plain require cannot resolve.
function loadComponent(relativePath, react = React, globals = {}, stubs = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const element = (tag) => function TestElement({ children, ...props }) { return React.createElement(tag, props, children); };
  const dependencies = {
    react,
    "@/components/workspace/workspace-state-store": { useWorkspaceState: () => null },
    "@/components/workspace/workspace-state-notice": { WorkspaceStateNotice: () => null },
    "@/components/workspace/onboarding-provider": { FirstTeamHelp: () => null },
    "@/components/layout/compact-room-navigation": {useCompactRoomNavigation:()=>false},
    "./extensions/room-extras": { RoomExtras:()=>null },
    "./microphone-recovery": { MicrophoneRecovery:()=>null },
    "./extensions/use-room-path": { useRoomPath:()=> (slug,id)=>`/${slug}/office/${id}` },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/input": { Input: element("input") },
    "@/components/ui/textarea": { Textarea: element("textarea") },
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
    "@/lib/motion": {
      EASE_OUT: [0.16, 1, 0.3, 1],
      DURATIONS: { instant: 0.1, fast: 0.16, base: 0.22, slow: 0.3 },
      SPRING_SNAPPY: { type: "spring", stiffness: 480, damping: 34, mass: 0.7 },
      SPRING_SOFT: { type: "spring", stiffness: 380, damping: 26 },
      fadeVariants: { hidden: {}, visible: {}, exit: {} },
      popVariants: { hidden: {}, visible: {}, exit: {} },
      listVariants: { hidden: {}, visible: {} },
      itemVariants: { hidden: {}, visible: {}, exit: {} },
      riseVariants: { hidden: {}, visible: {}, exit: {} },
    },
    "@/components/motion/animated": { AnimatedBadge: element("span") },
    "./call-moderation": { useCallModeration: () => null },
    "@/lib/audio/sounds": { playSound() {} },
    "@/lib/keyboard-focus": { focusedByKeyboard: () => true },
    ...stubs,
  };
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), outputText)(
    (name) => {
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      if (name === "./radio-indicator") return loadComponent("src/components/office/radio-indicator.tsx", React, {}, {
        "./radio-runtime": { RadioContext: React.createContext(null) },
        "@/lib/room-radio/session": {},
        "@/lib/room-radio/catalog": loadComponent("src/lib/room-radio/catalog.ts"),
        "@/lib/room-radio/audio-graph": { SPECTRUM_BANDS: 24 },
      });
      // A floor card's wall, with the real catalogue; only the WebGL still is stood in for.
      if (name === "./room-wall") return loadComponent("src/components/office/room-wall.tsx", React, {}, {
        ...stubs,
        "./pattern-still": { PatternStill: ({ pattern }) => React.createElement("canvas", { "data-pattern-still": pattern.id }) },
        "./wallpaper-layer": { patternGround: () => ({}) },
      });
      if (name === "./room-drawing") return loadComponent("src/components/office/room-drawing.tsx", React, {}, { "./door-glyph": dependencies["./door-glyph"] });
      if (name === "@/lib/wallpapers") return loadComponent("src/lib/wallpapers.ts");
      if (name === "@/lib/presence") return loadComponent("src/lib/presence.ts", React, {}, { "./poll-gate": loadComponent("src/lib/poll-gate.ts") });
      if (name === "@/lib/office-name") return loadComponent("src/lib/office-name.ts");
      if (name === "@/lib/place-words") return loadComponent("src/lib/place-words.ts");
      if (name === "@/lib/doors") return loadComponent("src/lib/doors.ts");
      if (name === "@/lib/browser-storage") return loadComponent("src/lib/browser-storage.ts");
      if (name.startsWith("@/") || name.startsWith(".")) throw new Error(`unstubbed import ${name} in ${relativePath}`);
      return require(name);
    },
    sourceModule, sourceModule.exports, ...Object.values(globals),
  );
  return sourceModule.exports;
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}

const text = (tree) => Array.isArray(tree) ? tree.map(text).join("") : React.isValidElement(tree) ? text(tree.props.children) : typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const element = (tag) => function StubElement({ children, ...props }) { return React.createElement(tag, props, children); };

// Fake hooks with real state slots, so a handler can be called, its state read back on the next
// render, and a transition awaited. `render()` calls the component like chat-components does.
function mount(load, props) {
  const slots = [];
  const transitions = [];
  let cursor = 0;
  const hooks = {
    ...React,
    useState(initial) {
      const slot = cursor++;
      if (!(slot in slots)) slots[slot] = typeof initial === "function" ? initial() : initial;
      return [slots[slot], (next) => { slots[slot] = typeof next === "function" ? next(slots[slot]) : next; }];
    },
    useTransition: () => [false, (fn) => { transitions.push(fn()); }],
    useRef(initial) { const [value] = hooks.useState(() => ({current: initial})); return value; },
    useId: () => "field",
    useEffect: () => {},
    useLayoutEffect: () => {},
  };
  const Component = load(hooks);
  let current = props;
  return {
    render() { cursor = 0; return Component(current); },
    // A re-render with new props, as a revalidation gives a mounted dialog.
    setProps(next) { current = { ...current, ...next }; },
    async settle() { await Promise.all(transitions.splice(0)); await tick(); },
  };
}

const offices = [
  { id: "o1", name: "daniel", ownerId: "u1", ownerName: "Daniel", placeWord: "Den", doorState: "open", description: null, ownerAvatarUrl: null },
  { id: "o2", name: "sam", ownerId: "u2", ownerName: "Sam", placeWord: null, doorState: "ask", occupancyVisibility: "count", description: null, ownerAvatarUrl: null },
  { id: "o3", name: "Lobby", ownerId: null, ownerName: null, placeWord: null, doorState: "open", description: "Hang out", ownerAvatarUrl: null },
];
// What each of the three kinds of room must be called, wherever it appears.
const titles = { o1: "Daniel’s Den", o2: "Sam’s Office", o3: "Lobby" };
// The shipped door words. Components that render them read DOOR_LOOK rather
// than restating them, so a stub that invents its own would hide a drift.
const { DOOR_LOOK: realDoorLook } = loadComponent("src/components/office/door-glyph.tsx", React, {}, {});
// The real presence words, for badges that say how someone is.
const realPresence = loadComponent("src/lib/presence.ts", React, {}, { "./poll-gate": loadComponent("src/lib/poll-gate.ts") });
/**
 * A use-room-participants stub: whatever map `useRoomParticipants` returns,
 * and the same through `useRoomOccupancy` with the hidden-room headcounts and
 * the knock-first rooms you have been let into.
 */
const occupancyStub = (stub, headcounts = {}, admitted = [], visibility = {}) => ({
  ...stub,
  useRoomOccupancy: (...args) => ({ staleRooms: new Set(), people: stub.useRoomParticipants(...args), headcounts, admitted: new Set(admitted), visibility }),
});
const liveUi = {
  "next/link": { __esModule: true, default: ({ href, children, ...props }) => React.createElement("a", { href, ...props }, children) },
  "@/lib/slug": { workspacePath: (slug, ...parts) => ["", slug, ...parts].join("/") },
  "@/lib/livekit": { getOfficeRoomName: (id) => `room-${id}` },
  "@/lib/livekit/hands": { isHandRaised: () => false },
  "@/components/presence/presence-avatar": { PresenceAvatar: () => null },
  "@/actions/offices": { moveMemberToOffice: async () => ({ success: true }), setDoorState: async () => ({ success: true }) },
  // Real words: a stub that invents its own hides exactly the drift this suite now guards.
  "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: () => null },
  "@/components/chat/chat-panel": { TypingDots: () => null, useChatPanel: () => ({ openDM: async () => true, typistsFor: () => [], navigationError: null, open: false }) },
};

// Added by a coverage audit.
// Value: protects=every surface that names a room (room list row, its settings label, the "in a call" place reported to presence, floor card heading and its enter/knock labels) shows the sign for a personal office, "Office" when none is set, and the plain name for a shared room;
// fails_when=any one of those sites goes back to office.name / ownerName, or the door labels double up on a possessive;
// why_new=place-words and workspace-roles tests cover the title function and the writes, not that these components call it; seam=none;
// no_claim=layout, hover, real hooks and live polling (stubbed), and the room header or other pages that show a title
test("room list and floor show a personal office's sign, 'Office' when unset, and a shared room's name", () => {
  const presenceReports = [];
  const doors = { useOfficeDoors: () => ({
    o1: { doorState: "open", radioOn: true },
    o2: { doorState: "ask" },
    o3: { doorState: "open", radioOn: true },
  }) };
  const sidebarStubs = {
    ...liveUi,
    "next/navigation": { usePathname: () => "/w/office/o1" },
    "@/components/ui/tooltip": { Tooltip: element("span"), TooltipTrigger: ({ children }) => children, TooltipContent: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
    "./office-settings-dialog": { OfficeSettingsDialog: ({ children }) => children },
    "./invite-dialog": { InviteDialog: () => null },
    "./voice-panel": { VoicePanel: () => null },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => Object.fromEntries(offices.map((o) => [`room-${o.id}`, [{ identity: `visitor-of-${o.id}`, name: "Visitor" }]])) }),
    "./voice-panel-context": { useVoicePanel: () => ({ state: { connected: false } }) },
    "./use-office-doors": doors,
    "@/components/chat/user-profile-popup": { UserProfilePopup: ({ children }) => children },
    "@/components/chat/chat-panel": { TypingDots: () => null, useChatPanel: () => ({ typistsFor: () => [], navigationError: null, open: false }) },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", reportInCall: (byUser) => presenceReports.push(byUser) }) },
  };
  const { OfficesSidebar } = loadComponent("src/components/office/offices-sidebar.tsx", { ...React, useEffect: (fn) => { fn(); }, useState: (v) => [v, () => {}] }, {}, sidebarStubs);
  const sidebar = renderToStaticMarkup(OfficesSidebar({
    workspace: { id: "w", slug: "w", name: "Work", role: "owner", memberCount: 3, inviteCode: "x" },
    offices, isOwner: true, currentUserId: "me", userName: "Me", userEmail: "me@example.com", userAvatarUrl: null,
  }));
  for (const office of offices) {
    const title = titles[office.id];
    // The title is the contract; which element or class carries it is not, so
    // match the text and the settings label rather than the markup around them.
    assert.match(sidebar, new RegExp(`>${title}<`), `row for ${office.id}`);
    assert.ok(sidebar.includes(`aria-label="Settings for ${title}"`), `settings label for ${office.id}`);
    const row = sidebar.split(`data-office-drop="${office.id}"`)[1].split("</a>")[0];
    assert.equal(row.includes('aria-label="Chikaboom Radio is on"'), office.id !== "o2", `radio on row ${office.id}`);
  }
  // The ask-first room (o2) hides its occupant, so presence does not report them as in a call either.
  assert.deepEqual(presenceReports.at(-1), { "visitor-of-o1": titles.o1, "visitor-of-o3": titles.o3 });

  const directoryStubs = {
    ...liveUi,
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online" }) },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({}) }),
    "./use-office-doors": doors,
    "./use-knock": { useKnock: () => ({ state: { phase: "idle" }, knock() {}, withdraw() {} }) },
    "./door-control": { DoorControl: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
  };
  const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, directoryStubs);
  const floor = renderToStaticMarkup(React.createElement(RoomDirectory, {
    workspaceId: "w", workspaceSlug: "w", workspaceName: "Work", offices, canManage: true, currentUserId: "me",
  }));
  // Personal offices lead, then shared rooms, each in stored order: o1, o2, o3.
  const cards = Object.fromEntries(floor.split("<li").slice(1).map((card, index) => [`o${index + 1}`, card]));
  const heading = (card) => card.match(/<h3\b[^>]*>(.*?)<\/h3>/)[1];
  const unescape = (value) => value.replaceAll("&#x27;", "'");
  assert.equal(unescape(heading(cards.o1)), "Daniel’s Den");
  assert.equal(unescape(heading(cards.o2)), "Sam’s Office");
  assert.equal(unescape(heading(cards.o3)), "Lobby");
  // Open door: go in. Ask door: knock. Neither may double the possessive or fall back to the bare name.
  assert.ok(unescape(cards.o1).includes('aria-label="Go into Daniel’s Den"'));
  assert.ok(unescape(cards.o2).includes('aria-label="Knock to enter Sam’s Office"'));
  assert.ok(unescape(cards.o3).includes('aria-label="Go into Lobby"'));
  assert.equal(/Den's|Office's|daniel|"Go into sam|Knock on the door of sam/.test(unescape(floor)), false);
  // Each room is its own panel, standing apart from its neighbours: a full
  // hairline border and a surface fill of its own, never a shared wall.
  for (const [id, card] of Object.entries(cards)) {
    assert.equal(card.includes('aria-label="Chikaboom Radio is on"'), id !== "o2", `radio on card ${id}`);
    assert.ok(card.includes("rounded-panel border border-line bg-surface"), `room ${id} is its own panel`);
    assert.ok(card.includes("has-[[data-primary]:hover]:bg-raised"), `room ${id} steps up on hover`);
    assert.ok(!card.includes("border-b border-r"), `room ${id} shares no wall`);
  }
  assert.ok(floor.includes("grid gap-4"), "rooms stand apart");
  assert.ok(!floor.includes("border-l border-t border-line"), "no shared outer rule");
});

// Value: protects=faces in a room never cover each other, so a presence dot in the
// corner of one face is not clipped by the next; fails_when=the stack overlaps
// (-space-x) again; why_new=the floor card stacked xl faces with -space-x-2 and the
// next tile cut each dot in half; seam=PresenceAvatar stub records the size it is asked for
test("faces in a room sit beside each other, never on top of each other", () => {
  const person = (n) => ({ identity: `p${n}`, name: `Person ${n}`, avatarUrl: null, handRaisedAt: null, isScreenSharing: false, isMicOn: false });
  const renderFloor = (people) => {
    const stubs = {
      ...liveUi,
      "@/components/presence/presence-avatar": {
        PresenceAvatar: (props) => React.createElement("span", { "data-size": props.size ?? "md", "data-seed": props.seed }),
      },
      "next/navigation": { useRouter: () => ({ push() {} }) },
      "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online" }) },
      "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({ "room-o1": people }) }),
      "./use-office-doors": { useOfficeDoors: () => ({}) },
      "./use-knock": { useKnock: () => ({ state: { phase: "idle" }, knock() {}, withdraw() {} }) },
      "./door-control": { DoorControl: () => null },
      "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
    };
    const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, stubs);
    return renderToStaticMarkup(React.createElement(RoomDirectory, {
      workspaceId: "w", workspaceSlug: "w", workspaceName: "Work", offices, canManage: true, currentUserId: "me",
    }));
  };

  for (const [people, size] of [[[person(1), person(2)], "xl"], [[person(1), person(2), person(3), person(4)], "lg"]]) {
    const floor = renderFloor(people);
    assert.ok(!floor.includes("-space-x"), "faces do not overlap");
    assert.ok(floor.includes("gap-2"), "faces sit beside each other with a gap");
    const faces = [...floor.matchAll(/data-size="(xl|lg)" data-seed="(p\d)"/g)];
    assert.deepEqual(faces.map((m) => m[2]), people.map((p) => p.identity));
    assert.ok(faces.every((m) => m[1] === size), `faces use ${size} so the row still fits the card`);
  }
});

function picker(props) {
  const stubs = {
    "@/components/ui/popover": { Popover: element("div"), PopoverTrigger: ({ children }) => children, PopoverContent: element("div") },
  };
  const m = mount((hooks) => loadComponent("src/components/office/place-word-picker.tsx", hooks, {}, stubs).PlaceWordPicker,
    { ownerName: "Daniel", placeWord: "Den", ...props });
  const view = () => {
    const all = nodes(m.render());
    const shown = all.find((n) => n.type === "button" && /^Change the sign/.test(n.props["aria-label"])).props["aria-label"].replace(/^.*now /, "");
    return { shown, alerts: all.filter((n) => n.props.role === "alert").map((n) => text(n)),
      word: (w) => all.find((n) => n.type === "button" && n.props["aria-pressed"] !== undefined && text(n) === w) };
  };
  return { ...m, view };
}

// Added by a coverage audit.
// Value: protects=the picker only reports the word and never writes it, so the settings dialog's Save is the single commit;
// fails_when=the picker writes the sign itself (a write the unmounting dialog cannot report), or the caller is not told the word;
// why_new=nothing runs the picker, and the dialog test stubs it away; seam=none;
// no_claim=how the dialog uses the word (see the settings dialog test) and popover behaviour
test("sign picker reports the word to its caller and never writes it", async () => {
  const reported = [];
  const p = picker({ onChange: (word) => reported.push(word) });
  p.view().word("Studio").props.onClick();
  await p.settle();
  assert.deepEqual(reported, ["Studio"]);
  assert.equal(p.view().shown, "Studio");
  assert.deepEqual(p.view().alerts, []);
  // Choosing the sign already showing reports nothing.
  p.view().word("Studio").props.onClick();
  await p.settle();
  assert.equal(reported.length, 1);
  // A hand-typed sign goes the same way, cleaned by parsePlaceWord.
  const typed = nodes(p.render());
  typed.find((n) => n.props.autoComplete === "off").props.onChange({ target: { value: "  art room " } });
  nodes(p.render()).find((n) => n.type === "form").props.onSubmit({ preventDefault() {}, stopPropagation() {} });
  await p.settle();
  assert.equal(reported.length, 2);
  assert.equal(reported[1].toLowerCase(), "art room");
});

function settings(office, result = { success: true }, deleteResult = { success: true }, options = {}) {
  office={workspaceId:"w",nameRevision:0,descriptionRevision:0,placeWordRevision:0,...office};
  const updates = [];
  const refreshes = [];
  const answer = (value, ...args) => (typeof value === "function" ? value(...args) : value);
  const Picker = () => null;
  const Catalog = loadComponent("src/components/office/extensions/catalog.tsx", {...React,useEffect(){}}, {}, {"./catalog-visibility":{openCatalog(){}},"@/lib/room-extensions/catalog":loadComponent("src/lib/room-extensions/catalog.ts"),"./scene":{ExtensionScene:()=>null},"./stopwatch":{ExtensionStopwatch:()=>null}}).ExtensionCatalog;
  let generation=0;
  const store = { actorId:'test',nextGeneration:()=>++generation, drafts:new Map() };
  const feed = { refresh:async()=>({status:'stale',data:null}), reconcile:async()=>({status:'stale',data:null}), adopt(){}, ...options.feed };
  const stubs = {
    "./extensions/use-desktop": { useDesktopRoomExtras:()=>options.desktop??true },
    "./extensions/provider": { useExtensionStore:()=>store, useRoomExtensions:()=>({status:options.status??'fresh',data:options.snapshot??null,feed,authority:0}) },
    "./extensions/catalog": { ExtensionCatalog:Catalog },
    "@/lib/room-extensions/feed": { mutationDeadline:p=>p },
    "@/lib/room-extensions/draft":loadComponent("src/lib/room-extensions/draft.ts"),
    "next/navigation": { useSearchParams:()=>new URLSearchParams(), useRouter: () => ({ refresh: () => refreshes.push(1), push() {} }) },
    "@/lib/slug": { workspacePath: (slug) => `/${slug}` },
    "@/actions/offices": {
      updateOffice: async (...args) => { updates.push(args); return answer(result, ...args); },
      deleteOffice: async (...args) => answer(deleteResult, ...args),
    },
    // Always-open dialog, so the form is in the tree without Radix.
    "@/components/ui/dialog": Object.fromEntries(["Dialog", "DialogContent", "DialogDescription", "DialogFooter", "DialogHeader", "DialogTitle", "DialogTrigger"].map((name) => [name, element("div")])),
    "./place-word-picker": { PlaceWordPicker: Picker },
  };
  const m = mount((hooks) => loadComponent("src/components/office/office-settings-dialog.tsx", hooks, {}, stubs).OfficeSettingsDialog,
    { workspaceSlug: "w", canDelete: true, children: null, office });
  const view = () => {
    const all = nodes(m.render());
    return { buttons:all.filter(n=>n.props.type==="button"), catalog:all.find(n=>n.type===Catalog), picker: all.find((n) => n.type === Picker), form: all.find((n) => n.type === "form"),
      description: all.find((n) => n.props.id === "office-description"), name: all.find((n) => n.props.id === "office-name"),
      save: all.find((n) => n.props.type === "submit"),
      // The dialog is stubbed open, so its onOpenChange is the close request.
      close: all.find((n) => typeof n.props.onOpenChange === "function")?.props.onOpenChange,
      open: all.find((n) => typeof n.props.onOpenChange === "function")?.props.open,
      alerts: all.filter((n) => n.props.role === "alert").map((n) => text(n)) };
  };
  const submit = async () => { await view().form.props.onSubmit({ preventDefault() {} }); };
  return { view, submit, updates, refreshes, setProps: (next) => m.setProps(next.office?{...next,office:{workspaceId:"w",nameRevision:0,descriptionRevision:0,placeWordRevision:0,...next.office}}:next) };
}

// Added by a coverage audit.
// Value: protects=in a personal office's settings the sign is a draft that saves with the description in ONE updateOffice call, is sent only when it moved, and never written by the picker;
// fails_when=the sign is sent in a second call or without the description, is sent when unchanged, Save stays disabled for a sign-only change, enabled for none, or a personal office's name is sent;
// why_new=workspace-roles proves updateOffice stores both together but not that this dialog sends them together; seam=none;
// no_claim=Radix open/close, the picker's own UI (stubbed here, tested above), and router navigation
test("office settings sends a changed sign with the description in one updateOffice call and omits an unmoved one", async () => {
  const personal = { id: "o1", name: "daniel", description: null, ownerId: "u1", ownerName: "Daniel", placeWord: null };
  // The picker is handed the draft as a draft: a callback, not a writer.
  let s = settings(personal);
  assert.equal(typeof s.view().picker.props.onChange, "function");
  assert.equal(s.view().picker.props.placeWord, "Office");
  assert.equal(s.view().save.props.disabled, true);
  // Sign and description together.
  s.view().picker.props.onChange("Studio");
  assert.equal(s.view().picker.props.placeWord, "Studio");
  assert.equal(s.view().save.props.disabled, false, "a sign-only change can be saved");
  s.view().description.props.onChange({ target: { value: "Quiet hours" } });
  await s.submit();
  assert.deepEqual(s.updates, [["o1", { description: "Quiet hours", placeWord: "Studio", baselines:{description:{value:null,revision:0},placeWord:{value:null,revision:0}} }]]);
  assert.equal(s.refreshes.length, 1);
  // Sign alone is one call carrying only the sign: an untouched description is
  // not sent, or it would write back the one this dialog opened with.
  s = settings(personal);
  s.view().picker.props.onChange("Den");
  await s.submit();
  assert.deepEqual(s.updates, [["o1", { placeWord: "Den", baselines:{placeWord:{value:null,revision:0}} }]]);
  // Description alone: no placeWord key at all.
  s = settings(personal);
  s.view().description.props.onChange({ target: { value: "Knock first" } });
  await s.submit();
  assert.deepEqual(s.updates, [["o1", { description: "Knock first", baselines:{description:{value:null,revision:0}} }]]);
  // Picking the sign it already has (stored null reads as Office), or picking and putting back, changes nothing.
  s = settings(personal);
  s.view().picker.props.onChange("Office");
  assert.equal(s.view().save.props.disabled, true);
  s.view().picker.props.onChange("Den");
  s.view().picker.props.onChange("Office");
  await s.submit();
  assert.deepEqual(s.updates, []);
  // A refusal keeps the dialog's draft and says why.
  s = settings(personal, { success: false, error: "No such sign" });
  s.view().picker.props.onChange("Den");
  await s.submit();
  assert.equal(s.refreshes.length, 0);
  assert.equal(s.view().picker.props.placeWord, "Den");
  // A shared room has no sign: the name goes, no picker, no placeWord.
  s = settings({ id: "o3", name: "Lobby", description: null, ownerId: null, ownerName: null, placeWord: null });
  assert.equal(s.view().picker, undefined);
  s.view().name.props.onChange({ target: { value: "Lounge" } });
  await s.submit();
  assert.deepEqual(s.updates, [["o3", { name: "Lounge", baselines:{name:{value:"Lobby",revision:0}} }]]);
});

// Added after review.
// Value: protects=the two guards this dialog grew when the sign moved into its form: an action
// that throws leaves the dialog usable and says so, and a close request during a save or a delete
// is refused, so the result of either always has somewhere to land; fails_when=the try/catch or
// the finally goes (the dialog sticks on "Saving…" for good) or the isLoading/isDeleting guard in
// handleOpenChange goes (the panel leaves and the refusal lands on nothing); why_new=the dialog
// test only covered a returned {success:false}, never a rejection and never a close mid-flight;
// seam=none; no_claim=Radix's own dismissal (stubbed here) and the delete path's catch, which
// needs the confirm step and is the same shape as the save's
test("office settings survives a thrown action and will not close while one is in flight", async () => {
  const personal = { id: "o1", name: "daniel", description: null, placeWord: "Den", ownerId: "u1", ownerName: "Daniel" };

  // A save that rejects: the message is shown and the form is usable again.
  const thrown = settings(personal, () => { throw new Error("socket hang up"); });
  thrown.view().picker.props.onChange("Studio");
  await thrown.submit();
  assert.deepEqual(thrown.view().alerts, ["The save outcome is uncertain. Your changes are kept in this tab. Review the current room before saving again."]);
  assert.equal(thrown.view().save.props.disabled, true, "unknown outcomes require a read before a later deliberate save");
  // The outcome is unknown, so the room is re-read: the next open shows what
  // really stored rather than the draft that may or may not have landed.
  assert.deepEqual(thrown.refreshes, [], "unknown outcomes reconcile through GET, independently of the action queue");

  // A close request while a save is in flight is refused; once it settles, it is honoured.
  let release;
  const pending = settings(personal, () => new Promise((resolve) => { release = () => resolve({ success: true }); }));
  pending.view().close(true); // the trigger opening it, which also re-seeds the form
  assert.equal(pending.view().open, true);
  pending.view().picker.props.onChange("Lab");
  const saving = pending.submit();
  assert.equal(pending.view().save.props.disabled, true, "the save is in flight");
  pending.view().close(false);
  assert.equal(pending.view().open, true, "a close request during a save is refused");
  release();
  await saving;
  assert.equal(pending.view().open, false, "and honoured once it settles");
  assert.deepEqual(pending.updates, [["o1", { placeWord: "Lab", baselines:{placeWord:{value:"Den",revision:0}} }]]);
});

// Added after an adversarial review.
// Value: protects=an admin who edits only the description cannot revert the tenant's sign — the
// draft stays null until the picker is used, so a sign that changed in the tenant's tab while
// this dialog sat open is not overwritten by the word that was on the door when it opened;
// fails_when=the draft is seeded from office.placeWord again, which makes an untouched picker
// look edited the moment any revalidation refreshes that prop; why_new=the payload test only
// moves the sign deliberately, never leaves it alone while the room changes underneath;
// seam=none; no_claim=the revalidation itself, which is Next's
test("an untouched sign is not sent, even when the room's sign changes under the dialog", async () => {
  const before = { id: "o1", name: "daniel", description: "", placeWord: "Office", ownerId: "u1", ownerName: "Daniel" };
  const s = settings(before);
  s.view().close(true);

  // The tenant sets "Den" in their own tab and a revalidation refreshes the prop.
  s.setProps({ office: { ...before, placeWord: "Den" } });
  assert.equal(s.view().picker.props.placeWord, "Den", "an untouched picker follows the room");
  assert.equal(s.view().save.props.disabled, true, "nothing the admin did changed");

  // Picking a word and then picking the one on the door back is the same as
  // never having touched it.
  s.view().picker.props.onChange("Lab");
  s.view().picker.props.onChange("Den");
  assert.equal(s.view().save.props.disabled, true, "back to the stored word is no change");

  // The admin edits only the description and saves.
  s.view().description.props.onChange({ target: { value: "Reading group" } });
  assert.equal(s.view().save.props.disabled, false);
  await s.submit();
  assert.deepEqual(s.updates, [["o1", { description: "Reading group", baselines:{description:{value:"",revision:0}} }]], "no placeWord key: the sign was never touched");

  // And the other way round: a sign-only edit must not carry the description
  // this dialog opened with over one somebody else saved meanwhile.
  const other = settings({ ...before, placeWord: "Office", description: "First" });
  other.view().close(true);
  other.setProps({ office: { ...before, placeWord: "Office", description: "Someone else's" } });
  other.view().picker.props.onChange("Lab");
  await other.submit();
  assert.deepEqual(other.updates, [["o1", { placeWord: "Lab", baselines:{placeWord:{value:"Office",revision:0}} }]], "no description key: it was never touched");
});

// A personal room on the floor is named by its owner's face beside the
// title; the room zone shows only who is actually in the room.
// Value: protects=an empty personal office is recognisable as someone's from
// their (real) avatar, not only from its title;
// fails_when=the empty personal card renders no avatar, or the shared room
// gains one; why_new=the floor previously drew faces only for occupants;
// seam=none; no_claim=live polling and real hooks (stubbed)
test("floor names a personal room by its owner beside the title, and the room zone shows only occupants", () => {
  const floorOffices = [
    { id: "o1", name: "daniel", ownerId: "u1", ownerName: "Daniel", placeWord: "Den", doorState: "open", description: null, ownerAvatarUrl: "https://www.gravatar.com/avatar/abc?s=160&d=404" },
    { id: "o2", name: "Lobby", ownerId: null, ownerName: null, placeWord: null, doorState: "open", description: null, ownerAvatarUrl: null },
    { id: "o3", name: "rivera", ownerId: "u3", ownerName: "Ms. Rivera", placeWord: "Classroom", doorState: "ask", occupancyVisibility: "count", description: null, ownerAvatarUrl: "https://www.gravatar.com/avatar/abc?s=160&d=404" },
  ];
  const stubs = {
    ...liveUi,
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: (id) => (id === "u3" ? "idle" : "online") }) },
    "@/components/presence/presence-avatar": {
      PresenceAvatar: (props) => React.createElement("span", {
        "data-avatar-seed": props.seed,
        "data-avatar-size": props.size ?? "",
        "data-avatar-url": props.avatarUrl ?? "",
        "data-avatar-status": props.status ?? "",
        "data-avatar-class": props.className ?? "",
      }),
    },
    // Daniel's room has a visitor in it; the other two stand empty.
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({ "room-o1": [{ identity: "u9", name: "Visitor", avatarUrl: null }] }) }),
    "./use-office-doors": { useOfficeDoors: () => ({}) },
    "./use-knock": { useKnock: () => ({ state: { phase: "idle" }, knock() {}, withdraw() {} }) },
    "./door-control": { DoorControl: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
  };
  const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, stubs);
  const floor = renderToStaticMarkup(React.createElement(RoomDirectory, {
    workspaceId: "w", workspaceSlug: "w", workspaceName: "Work", offices: floorOffices, canManage: false, currentUserId: "me",
  }));
  // Personal rooms lead (stored order), shared rooms follow: o1, o3, o2.
  const cards = floor.split("<li").slice(1);
  // Occupied: the person inside fills the room zone; the owner's nameplate
  // still names the room beside the title.
  assert.ok(cards[0].includes('data-avatar-seed="u9"'), "occupant shown in an occupied room");
  assert.ok(cards[0].includes('data-avatar-seed="u1"'), "owner nameplate names the occupied room");
  // Empty personal: the owner is named by a small face beside the title —
  // identity, not occupancy — with their real avatar and no presence dot,
  // and nobody stands in the room itself.
  assert.ok(cards[1].includes('data-avatar-seed="u3"'), "owner identified on their empty room");
  assert.ok(cards[1].includes('data-avatar-size="sm"'), "owner's face is a nameplate, not an occupant");
  assert.ok(cards[1].includes('data-avatar-url="https://www.gravatar.com/avatar/abc?s=160&amp;d=404"'), "owner's real avatar URL passed through");
  assert.ok(cards[1].includes('data-avatar-status=""'), "no presence dot on the nameplate");
  assert.ok(!cards[1].includes("data-in-room"), "nobody stands in the room, its owner included");
  assert.ok(cards[0].includes("data-in-room"), "the visitor does");
  // Shared and empty: no face at all.
  assert.ok(!cards[2].includes("data-avatar-seed"), "shared room has no nameplate and stays blank while empty");
});

// Value: protects=the floor's own-office card offers the door control only;
// the sign is changed from room settings, not beside the door; fails_when=a
// "Change the sign" control renders on the floor card; why_new=the picker is
// being removed from beside the door; seam=none
test("floor's own-office card has no sign picker beside the door control", () => {
  const stubs = {
    ...liveUi,
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online" }) },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({}) }),
    "./use-office-doors": { useOfficeDoors: () => ({}) },
    "./use-knock": { useKnock: () => ({ state: { phase: "idle" }, knock() {}, withdraw() {} }) },
    "./door-control": { DoorControl: () => React.createElement("span", { "data-door-control": "" }) },
    "./place-word-picker": { PlaceWordPicker: () => React.createElement("span", { "data-sign-picker": "" }) },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
  };
  const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, stubs);
  const floor = renderToStaticMarkup(React.createElement(RoomDirectory, {
    workspaceId: "w", workspaceSlug: "w", workspaceName: "Work",
    offices: [{ id: "o1", name: "sam", ownerId: "me", ownerName: "Sam", placeWord: "Studio", doorState: "open", description: null, ownerAvatarUrl: null }],
    canManage: false, currentUserId: "me",
  }));
  assert.ok(floor.includes("data-door-control"), "door control still offered on your own card");
  assert.ok(!floor.includes("data-sign-picker"), "no sign picker beside the door");
});

// Value: protects=before a click, a room says what entering it does —
// walk in on hover, knock from an explicit button, or no entry — one per
// enter mode; fails_when=an ask-first door reads as a walk-in or knocks
// from the whole card, a shut door offers entry, or the walk-in hint only
// appears after the click; why_new=the three enter modes looked alike
// until clicked; seam=none; no_claim=hover timing in a real browser
test("a room says what entering it will do, for each enter mode", () => {
  const stubs = {
    ...liveUi,
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online" }) },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({}) }),
    "./use-office-doors": { useOfficeDoors: () => ({}) },
    "./use-knock": { useKnock: () => ({ state: { phase: "idle" }, knock() {}, withdraw() {} }) },
    "./door-control": { DoorControl: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
  };
  const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, stubs);
  const floor = renderToStaticMarkup(React.createElement(RoomDirectory, {
    workspaceId: "w", workspaceSlug: "w", workspaceName: "Work",
    offices: [
      { id: "o1", name: "daniel", ownerId: "u1", ownerName: "Daniel", placeWord: "Den", doorState: "open", description: null, ownerAvatarUrl: null },
      { id: "o2", name: "rivera", ownerId: "u3", ownerName: "Ms. Rivera", placeWord: "Classroom", doorState: "ask", occupancyVisibility: "count", description: null, ownerAvatarUrl: null },
      { id: "o3", name: "alex", ownerId: "u4", ownerName: "Alex", placeWord: null, doorState: "closed", description: null, ownerAvatarUrl: null },
      { id: "o4", name: "Lobby", ownerId: null, ownerName: null, placeWord: null, doorState: "open", description: null, ownerAvatarUrl: null },
    ],
    canManage: false, currentUserId: "me",
  }));
  const cards = floor.split("<li").slice(1);
  // Personal rooms lead in stored order, then the shared room.
  assert.match(cards[0], /data-enter-hint="enter"[^>]*>Walk in/, "open door: the click walks in");
  // A knock-first door knocks from its explicit button, never the whole card.
  assert.match(cards[1], /<button[^>]*data-knock[^>]*>[\s\S]*?Knock to enter/, "ask door: an explicit button knocks");
  assert.ok(!cards[1].includes("data-primary="), "ask door: the whole card is not the knock target");
  assert.ok(!cards[1].includes("cursor-pointer"), "ask door: the card itself does not invite a click");
  assert.match(cards[2], /data-enter-hint="closed"[^>]*>Can&#x27;t enter/, "shut door: no entry offered");
  assert.ok(cards[2].includes("cursor-not-allowed"), "shut door refuses the pointer");
  assert.match(cards[3], /data-enter-hint="enter"[^>]*>Walk in/, "shared room: the click walks in");
  for (const card of [cards[0], cards[3]]) {
    assert.ok(card.includes("cursor-pointer"), "a walk-in room takes the pointer");
  }
  // The hint is a hover/focus reveal, never a second always-on label.
  assert.ok(cards[0].includes("opacity-0") && cards[0].includes("group-hover:opacity-100"), "hint waits for hover");
});

// Value: protects=a knock-first room on the floor does not reveal who is
// inside, says why, and knocks from an explicit button rather than the whole
// card; its knocked state is a prominent status, not a quiet footnote;
// fails_when=occupants or emptiness leak for an ask-first room, the whole
// rectangle is the knock target, or "you knocked" reads as body copy;
// why_new=the card was one invisible overlay button with a 12px footnote
test("a knock-first floor card hides who is inside, explains why, and knocks from an explicit button", () => {
  const directory = (knockState, people) => {
    const stubs = {
      ...liveUi,
      "next/navigation": { useRouter: () => ({ push() {} }) },
      "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online" }) },
      "@/components/presence/presence-avatar": {
        PresenceAvatar: (props) => React.createElement("span", { "data-avatar-seed": props.seed }),
      },
      "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({ "room-o2": people }) }),
      "./use-office-doors": { useOfficeDoors: () => ({}) },
      "./use-knock": { useKnock: () => ({ state: knockState, knock() {}, withdraw() {} }) },
      "./door-control": { DoorControl: () => null },
      "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
    };
    const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, stubs);
    const floor = renderToStaticMarkup(React.createElement(RoomDirectory, {
      workspaceId: "w", workspaceSlug: "w", workspaceName: "Work",
      offices: [{ id: "o2", name: "sam", ownerId: "u2", ownerName: "Sam", placeWord: null, doorState: "ask", occupancyVisibility: "count", description: null, ownerAvatarUrl: null }],
      canManage: false, currentUserId: "me",
    }));
    return floor.split("<li").slice(1)[0];
  };

  const occupant = [{ identity: "u9", name: "Hidden Visitor", avatarUrl: null, handRaisedAt: null, isScreenSharing: false, isMicOn: false }];
  const idle = directory({ phase: "idle" }, occupant);
  assert.ok(!idle.includes("Hidden Visitor") && !idle.includes('data-avatar-seed="u9"'), "occupants of an ask-first room are not shown");
  assert.ok(!idle.includes("1 in"), "occupancy count of an ask-first room is not shown");
  assert.match(idle, /shows the number of people/i, "the card explains its visibility setting");
  assert.match(idle, /<button[^>]*data-knock[^>]*>[\s\S]*?Knock to enter/, "knocking is an explicit labelled button");
  assert.ok(!idle.includes("data-primary="), "the whole card is not the knock target");

  const waiting = directory({ phase: "waiting", knockId: "k1" }, []);
  assert.match(waiting, /role="status"/, "the knocked state is announced");
  assert.match(waiting, /You knocked/, "the knocked state is prominent");
  assert.match(waiting, /Take it back/, "a waiting knock can still be taken back");
});

// Value: protects=a knock-first floor card says how many are inside (never
// who), and when nobody is, shows whether its tenant is around, so nobody
// knocks on an empty office of someone who has gone home; fails_when=the
// count is hidden again, faces leak with it, or an empty room of an offline
// tenant still invites a knock; why_new=the product owner asked for occupancy
// on knock-first rooms (count and tenant status, no faces); seam=stubbed poll
test("a knock-first floor card shows how many are inside, and an empty one shows its tenant away", () => {
  const card = (count, ownerStatus, { loaded = true, people = [], admitted = [], visibility = "count" } = {}) => {
    const stubs = {
      ...liveUi,
      "next/navigation": { useRouter: () => ({ push() {} }) },
      "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => ownerStatus, loaded }) },
      "@/components/presence/presence-avatar": {
        PresenceAvatar: (props) => React.createElement("span", { "data-avatar-seed": props.seed }),
      },
      "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({ "room-o2": people }) },
        count === null ? {} : { "room-o2": count }, admitted, {"room-o2":visibility}),
      "./use-office-doors": { useOfficeDoors: () => ({}) },
      "./use-knock": { useKnock: () => ({ state: { phase: "idle" }, knock() {}, withdraw() {} }) },
      "./door-control": { DoorControl: () => null },
      "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
    };
    const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, stubs);
    const floor = renderToStaticMarkup(React.createElement(RoomDirectory, {
      workspaceId: "w", workspaceSlug: "w", workspaceName: "Work",
      offices: [{ id: "o2", name: "sam", ownerId: "u2", ownerName: "Sam", placeWord: null, doorState: "ask", occupancyVisibility: "count", description: null, ownerAvatarUrl: null }],
      canManage: false, currentUserId: "me",
    }));
    return floor.split("<li").slice(1)[0];
  };
  const busy = card(2, "online");
  assert.match(busy, /data-annot="2 in"/, "two are inside");
  assert.match(busy, /2 inside/);
  assert.ok(!busy.includes("data-avatar-seed=\"u9\""), "and nobody is named");

  const gone = card(0, "offline");
  assert.match(gone, /Nobody(?:&#x27;|'|’)s in right now/, "an empty room says so");
  assert.match(gone, />Away</, "and an offline tenant reads as away, as an open door's would");

  // Before presence has answered everyone reads
  // Offline, which is not the same as being away.
  assert.doesNotMatch(card(0, "offline", { loaded: false }), />Away</, "no Away before presence has loaded");

  // Let in by an accepted knock, you see who is
  // inside before you join, and the poll says so (no count comes).
  const jo = { identity: "u9", name: "Jo", isMicOn: false, isCameraOn: false, isScreenSharing: false, handRaisedAt: null, avatarUrl: null };
  const letIn = card(null, "online", { people: [jo], admitted: ["room-o2"] });
  assert.ok(letIn.includes('data-avatar-seed="u9"'), "you see who is inside");
  assert.match(letIn, /data-annot="1 in"/);
  assert.ok(!card(null, "online", { people: [jo] }).includes('data-avatar-seed="u9"'), "not before you are let in");
  const names = card(null, "online", { people: [jo], visibility: "people" });
  assert.ok(names.includes('data-avatar-seed="u9"'), "show who is in works even before knocking");
  const presence = card(null, "online", { visibility: "presence", people: [jo] });
  assert.match(presence, /data-annot="Online"/);
  assert.match(presence, /Sam is Online/);
  assert.ok(!presence.includes('data-avatar-seed="u9"'));
  assert.doesNotMatch(presence, /1 in|1 inside|Jo|occupied|Nobody/);
  assert.equal(card(null, "online", { visibility: "presence" }), presence, "occupancy cannot affect a presence-only card");
  assert.match(card(null, "idle", { visibility: "presence" }), /Sam is Away/);
  assert.doesNotMatch(card(null, "offline", { visibility: "presence", loaded: false }), /Offline/, "wait for presence to load");

});

// Value: protects=the knock page says whether anyone is inside and, when
// nobody is, whether the tenant is around, and a knock that goes unanswered
// says so instead of quietly resetting; fails_when=a visitor knocks on an
// empty office of someone who has gone home and waits ten minutes for an
// answer that cannot come; why_new=the product owner's ask; seam=stubbed
// poll, presence and knock state; no_claim=the hook's own lapse timing
test("the knock page says how many are inside, whether the tenant is around, and when nobody answered", () => {
  const renderDoor = ({ state = { phase: "idle" }, count = null, ownerStatus = "online", loaded = true, people, admitted = [], visibility = "count" }) => {
    const stubs = {
      "next/link": { __esModule: true, default: ({ href, children, ...props }) => React.createElement("a", { href, ...props }, children) },
      "./use-knock": { useKnock: () => ({ state, knock() {}, withdraw() {} }) },
      "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: () => null },
      // No entry until a poll has answered for the room.
      "./use-room-participants": occupancyStub({ useRoomParticipants: () => (people ? { "room-o2": people } : {}) },
        count === null ? {} : { "room-o2": count }, admitted, {"room-o2":visibility}),
      "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => ownerStatus, loaded }) },
      "@/lib/livekit": { getOfficeRoomName: (id) => `room-${id}` },
    };
    const { KnockAtDoor } = loadComponent("src/components/office/knock-at-door.tsx", React, {}, stubs);
    return renderToStaticMarkup(React.createElement(KnockAtDoor, {
      officeId: "o2", officeName: "Sam’s Office", ownerId: "u2", ownerName: "Sam", onAdmitted() {},
    }));
  };
  assert.match(renderDoor({ count: 2 }), /2 people are inside/);
  assert.match(renderDoor({ count: 1 }), /1 person is inside/);
  const empty = renderDoor({ count: 0, ownerStatus: "offline" });
  assert.match(empty, /Nobody(?:&#x27;|'|’)s inside/);
  assert.match(empty, /Sam is away/, "and the tenant is not around to hear a knock");
  assert.match(renderDoor({ count: 0, ownerStatus: "online" }), /Sam is around/, "an empty room of someone at their desk is still worth a knock");
  assert.match(renderDoor({ state: { phase: "lapsed" } }), /No answer/, "an unanswered knock says so");
  // Before presence has loaded, everyone reads offline: say nothing about the tenant yet.
  const early = renderDoor({ count: 0, ownerStatus: "offline", loaded: false });
  assert.match(early, /Nobody(?:&#x27;|'|’)s inside right now\./);
  assert.doesNotMatch(early, /away/, "an online tenant is not called away before presence arrives");
  // Once you are let in (an invite, say) the poll
  // lists the people instead of counting them; the page keeps saying how many.
  const jo = { identity: "u9", name: "Jo", isMicOn: false, isCameraOn: false, isScreenSharing: false, handRaisedAt: null, avatarUrl: null };
  assert.match(renderDoor({ people: [jo], admitted: ["room-o2"] }), /1 person is inside/, "let in, the count stays");
  // The tenant opened the door while you sat here; the poll lists
  // them, with neither a count nor an admission.
  assert.match(renderDoor({ people: [jo, { ...jo, identity: "u8" }] }), /2 people are inside/, "an opened door still says how many");
  // And an opened, empty room says nobody is in.
  assert.match(renderDoor({ people: [] }), /Nobody(?:&#x27;|'|’)s inside/, "an empty list after a poll is a count of none");
  assert.doesNotMatch(renderDoor({}), /inside\./, "before any poll answers, nothing is claimed");
  const onlyPresence = renderDoor({visibility:"presence",people:[],ownerStatus:"idle"});
  assert.match(onlyPresence,/Sam is Away/);
  assert.doesNotMatch(onlyPresence,/Nobody|person is inside|people are inside|Someone/);

});

// Value: protects=arriving at a knock-first door by link says why who is
// inside is hidden, knocks from a labelled button, and shows a prominent
// waiting status once knocked; fails_when=the page implies you can see the
// room, the knock is a bare "Knock", or waiting is a quiet line;
// why_new=KnockAtDoor repeated the floor's quiet knocked footnote
test("the knock page explains the hidden room and makes waiting prominent", () => {
  const renderDoor = (state) => {
    const stubs = {
      "next/link": { __esModule: true, default: ({ href, children, ...props }) => React.createElement("a", { href, ...props }, children) },
      "./use-knock": { useKnock: () => ({ state, knock() {}, withdraw() {} }) },
      // Real words: a stub that invents its own hides exactly the drift this suite now guards.
      "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: () => null },
      "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({}) }),
      "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online" }) },
      "@/lib/livekit": { getOfficeRoomName: (id) => `room-${id}` },
    };
    const { KnockAtDoor } = loadComponent("src/components/office/knock-at-door.tsx", React, {}, stubs);
    return renderToStaticMarkup(React.createElement(KnockAtDoor, {
      officeId: "o2", officeName: "Sam's Office", onAdmitted() {},
    }));
  };
  const idle = renderDoor({ phase: "idle" });
  assert.match(idle, /hear a knock/i, "the page explains knocking");
  assert.match(idle, /<button[^>]*data-knock[^>]*>[\s\S]*?Knock to enter/, "knocking is a labelled button");
  const waiting = renderDoor({ phase: "waiting", knockId: "k1" });
  assert.match(waiting, /role="status"/);
  assert.match(waiting, /You knocked — waiting to be let in/);
  // Browsing away unmounts the knock poll, so nothing can take you in from
  // another view: the copy must not promise it.
  assert.doesNotMatch(waiting, /Keep browsing/, "leaving the view is not promised an automatic entry");
  assert.match(waiting, /Stay here/, "staying on the view is what gets you taken in");
  const directorySource = readFileSync(path.resolve("src/components/office/room-directory.tsx"), "utf8");
  assert.doesNotMatch(directorySource, /Keep browsing/, "the floor card makes the same promise no longer");
  assert.match(directorySource, /Stay here/, "the floor card says the same as the knock page");
});

// Value: protects=the door control names the middle door the way the floor
// does — knock first; fails_when=the control still says ask first; seam=none
test("door control calls the middle door knock first", () => {
  const stubs = {
    "@/actions/offices": { setDoorState: async () => ({ success: true }) },
    // The real words: the control reads them from DOOR_LOOK rather than
    // keeping its own copy, which is how "Closed" and "Shut" drifted apart.
    "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: () => null },
  };
  const { DoorControl } = loadComponent("src/components/office/door-control.tsx", React, {}, stubs);
  const control = renderToStaticMarkup(React.createElement(DoorControl, { officeId: "o1", doorState: "ask" }));
  assert.ok(control.includes('aria-label="Knock first"'), "middle door is knock first");
  assert.ok(!control.includes("Ask first"), "no ask-first wording left");
  const openControl = renderToStaticMarkup(React.createElement(DoorControl, { officeId: "o1", doorState: "open" }));
  assert.ok(openControl.includes('aria-label="Come in anytime"'), "open door is come in anytime");
  assert.ok(!openControl.includes('aria-label="Open"'), "no bare Open door label left");
  // The floor and room list read the same words from DOOR_LOOK.
  const { DOOR_LOOK } = loadComponent("src/components/office/door-glyph.tsx", React, {}, {});
  assert.equal(DOOR_LOOK.open.label, "Come in anytime");
  assert.equal(DOOR_LOOK.ask.label, "Knock first");
  assert.equal(DOOR_LOOK.closed.label, "Shut");
  // The control states no words of its own: every label it renders is one of these.
  const controlSource = readFileSync(path.resolve("src/components/office/door-control.tsx"), "utf8");
  assert.doesNotMatch(controlSource, /label: "/, "no second copy of the door words");
});

// Value: protects=the floor card's door control is a radio group a keyboard can drive — one Tab stop, arrows between
// doors — that keeps focus while a change saves; fails_when=every pill is a Tab stop again, or pills go back to
// `disabled` (focus falls to the page body for the length of the save); seam=static markup, with the key handler read
// off the source; no_claim=none
test("door control: one tab stop and arrow keys", () => {
  const stubs = {
    "@/actions/offices": { setDoorState: async () => ({ success: true }) },
    "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: () => null },
  };
  const { DoorControl } = loadComponent("src/components/office/door-control.tsx", React, {}, stubs);
  const card = renderToStaticMarkup(React.createElement(DoorControl, { officeId: "o1", doorState: "ask" }));
  const pill = (label) => card.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))[0];
  assert.match(pill("Knock first"), /tabindex="0"/, "the chosen door is the one Tab stop");
  assert.match(pill("Shut"), /tabindex="-1"/, "the others are reached with the arrow keys");
  assert.match(pill("Come in anytime"), /tabindex="-1"/);
  assert.ok(!/ disabled=""/.test(card), "never disabled, which would drop the focus that chose it");
  const source = activeSource("src/components/office/door-control.tsx");
  for (const key of ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"]) {
    assert.ok(source.includes(`"${key}"`), `${key} moves between doors`);
  }
  assert.match(source, /if \(next === shown \|\| pending\) return;/, "a second change waits for the first");
});

// Value: protects=setting your door is heard, each door in its own voice, once the server has it;
// fails_when=a door is silent, two doors sound alike, or a change that was refused or never arrived sounds done;
// seam=stubbed action and sounds, the component called as a function; no_claim=how it sounds
test("door control: each door has its own sound, played only when the door really changed", async () => {
  const setDoor = async (next, answer) => {
    const played = [];
    let work = null;
    const hooks = { ...React, useState: (init) => [init, () => {}], useRef: (init) => ({ current: init }), useTransition: () => [false, (run) => { work = run(); }] };
    const { DoorControl } = loadComponent("src/components/office/door-control.tsx", hooks, {}, {
      "@/actions/offices": { setDoorState: async () => answer() },
      "@/lib/audio/sounds": { playSound: (name) => played.push(name) },
      "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: () => null },
    });
    const pills = nodes(DoorControl({ officeId: "o1", doorState: next === "open" ? "ask" : "open" })).filter((n) => n.props.role === "radio");
    pills.find((n) => n.key === next).props.onClick();
    assert.deepEqual(played, [], "not before it is saved");
    await work;
    return played;
  };
  const yes = () => ({ success: true });
  assert.deepEqual(await setDoor("open", yes), ["doorOpen"]);
  assert.deepEqual(await setDoor("ask", yes), ["doorAsk"]);
  assert.deepEqual(await setDoor("closed", yes), ["doorShut"]);
  assert.deepEqual(await setDoor("closed", () => ({ success: false, error: "No" })), []);
  assert.deepEqual(await setDoor("closed", () => { throw new Error("offline"); }), []);
});

// Value: protects=the arrow keys, Home and End move focus between the doors without
// choosing one (a choice is saved at once: opening lets every knocker in, leaving Knock
// first settles their knocks); a click chooses, and nothing is chosen while saving;
// fails_when=an arrow chooses or saves a door, stops wrapping, moves the wrong way or
// from the chosen door instead of the focused one, swallows other keys such as Tab, a
// click stops choosing, or a second change starts before the first lands;
// why_new=review found arrows saving the door from one key press; seam=none;
// no_claim=React's own event dispatch (the component is called as a plain function
// with recording hook stand-ins, its handlers invoked off the element tree)
test("door control: arrows move between doors without choosing one; a click chooses", () => {
  const stubs = {
    "@/actions/offices": { setDoorState: async () => ({ success: true }) },
    "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: () => null },
  };
  const render = (doorState, { pending = false } = {}) => {
    const set = [];
    const focused = [];
    const hooks = {
      ...React,
      useState: (init) => [init, (value) => set.push(value)],
      useTransition: () => [pending, () => {}],
      useRef: (init) => ({ current: init }),
    };
    const { DoorControl } = loadComponent("src/components/office/door-control.tsx", hooks, {}, stubs);
    const tree = DoorControl({ officeId: "o1", doorState });
    const group = [tree.props.children].flat().find((child) => child?.props?.role === "radiogroup");
    const pills = [group.props.children].flat(2).filter((child) => child?.props?.role === "radio");
    const nodes = {};
    for (const pill of pills) {
      nodes[pill.key] = { focus: () => focused.push(pill.key) };
      pill.props.ref(nodes[pill.key]);
    }
    const press = (from, key) => {
      let prevented = false;
      group.props.onKeyDown({ key, target: nodes[from], preventDefault: () => { prevented = true; } });
      return prevented;
    };
    const chosen = () => set.filter((value) => typeof value === "string");
    return { press, focused, chosen, pills };
  };
  // [chosen door, pill that has focus, key, pill that should get focus]
  const cases = [
    ["ask", "ask", "ArrowRight", "closed"], ["ask", "ask", "ArrowDown", "closed"],
    ["ask", "ask", "ArrowLeft", "open"], ["ask", "ask", "ArrowUp", "open"],
    ["open", "open", "ArrowRight", "ask"], ["closed", "closed", "ArrowLeft", "ask"],
    ["closed", "closed", "ArrowRight", "open"], ["open", "open", "ArrowLeft", "closed"],
    ["closed", "closed", "Home", "open"], ["open", "open", "End", "closed"],
    // From where focus is, not from the chosen door: two presses walk two doors.
    ["open", "ask", "ArrowRight", "closed"],
  ];
  for (const [door, from, key, to] of cases) {
    const control = render(door);
    assert.ok(control.press(from, key), `${key} does not also scroll the page`);
    assert.deepEqual(control.focused, [to], `${key} from ${from} moves focus to ${to}`);
    assert.deepEqual(control.chosen(), [], `${key} chooses nothing: the door is not saved by looking`);
  }
  const tab = render("ask");
  assert.ok(!tab.press("ask", "Tab") && tab.focused.length === 0, "Tab and other keys pass through untouched");

  // A click (and Enter or Space, which a button turns into one) chooses.
  const idle = render("ask");
  idle.pills.find((pill) => pill.key === "closed").props.onClick();
  assert.deepEqual(idle.chosen(), ["closed"], "a click on another door chooses it");

  const saving = render("ask", { pending: true });
  assert.ok(saving.press("ask", "ArrowRight"), "arrows still move while a change is saving");
  assert.deepEqual(saving.focused, ["closed"]);
  const shut = saving.pills.find((pill) => pill.key === "closed");
  assert.equal(shut.props["aria-disabled"], true, "the pills say they are busy");
  shut.props.onClick();
  assert.deepEqual(saving.chosen(), [], "and a click while saving chooses nothing");
});

// Value: protects=an unchosen door state still says what choosing it would
// mean; fails_when=the other states stay bare icons a pointer cannot read, or
// hovering gives no feedback before the click lands; seam=static markup, as
// the door wording test above (hover itself is CSS, read off the classes).
test("door control reveals an unchosen state's label on hover and focus", () => {
  const stubs = {
    "@/actions/offices": { setDoorState: async () => ({ success: true }) },
    // The real words: the control reads them from DOOR_LOOK rather than
    // keeping its own copy, which is how "Closed" and "Shut" drifted apart.
    "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: () => null },
  };
  const { DoorControl } = loadComponent("src/components/office/door-control.tsx", React, {}, stubs);
  const control = renderToStaticMarkup(React.createElement(DoorControl, { officeId: "o1", doorState: "ask" }));

  // Every state names itself in the markup, not only the chosen one.
  for (const label of ["Come in anytime", "Knock first", "Shut"]) {
    assert.ok(control.includes(`>${label}<`), `${label} is rendered, ready to be revealed`);
  }
  // The unchosen Closed pill carries the reveal: collapsed until its own
  // button is hovered or focused, with a hover ground behind the glyph.
  const closedButton = control.match(/<button[^>]*aria-label="Shut"[^>]*>/)[0];
  assert.match(closedButton, /group\/door/, "the Closed button is its own named hover group");
  assert.match(closedButton, /hover:bg-/, "hovering a state gives it a ground");
  const closedLabel = control.match(/<span[^>]*>(?:Shut)<\/span>/)[0];
  assert.match(closedLabel, /max-w-0/, "the unchosen label starts collapsed");
  assert.match(closedLabel, /opacity-0/, "and invisible");
  assert.match(closedLabel, /group-hover\/door:max-w-/, "hovering that button expands it");
  assert.match(closedLabel, /group-hover\/door:opacity-100/, "hover fades it in");
  assert.match(closedLabel, /group-focus-visible\/door:max-w-/, "keyboard focus reveals it too");
  assert.doesNotMatch(closedLabel, /group-(hover|focus-visible):/, "the enclosing card's group must not trigger the reveal");
  // The chosen one is simply named, as before.
  const chosenLabel = control.match(/<span[^>]*>(?:Knock first)<\/span>/)[0];
  assert.match(chosenLabel, /opacity-100/, "the chosen label is shown");
  assert.doesNotMatch(chosenLabel, /max-w-0/, "and not collapsed");
});

// Value: protects=every floor card carries the same skeleton — a mono state
// annotation, a face zone, and a ruled footer whose coloured rule (not
// colour alone) carries the door state; fails_when=state has to be inferred
// from whatever rendered, footers drift off a shared baseline, or an empty
// shared room reads as broken; why_new=the polished floor; seam=none
test("floor cards share one skeleton: annotation, face zone, ruled footer", () => {
  const stubs = {
    ...liveUi,
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: (id) => (id === "u4" ? "idle" : "online"), loaded: true }) },
    "@/components/presence/presence-avatar": {
      PresenceAvatar: (props) => React.createElement("span", { "data-avatar-seed": props.seed }),
    },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({
      "room-o1": [{ identity: "u9", name: "Visitor", avatarUrl: null }],
      "room-o5": [
        { identity: "u8", name: "Ana", avatarUrl: null },
        { identity: "u7", name: "Ben", avatarUrl: null },
      ],
    }) }),
    "./use-office-doors": { useOfficeDoors: () => ({}) },
    "./use-knock": { useKnock: () => ({ state: { phase: "idle" }, knock() {}, withdraw() {} }) },
    "./door-control": { DoorControl: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
  };
  const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, stubs);
  const floor = renderToStaticMarkup(React.createElement(RoomDirectory, {
    workspaceId: "w", workspaceSlug: "w", workspaceName: "Work",
    offices: [
      { id: "o1", name: "daniel", ownerId: "u1", ownerName: "Daniel", placeWord: "Den", doorState: "open", description: null, ownerAvatarUrl: null },
      { id: "o2", name: "rivera", ownerId: "u3", ownerName: "Ms. Rivera", placeWord: "Classroom", doorState: "ask", occupancyVisibility: "count", description: null, ownerAvatarUrl: null },
      { id: "o3", name: "alex", ownerId: "u4", ownerName: "Alex", placeWord: null, doorState: "open", description: null, ownerAvatarUrl: null },
      { id: "o4", name: "sam", ownerId: "me", ownerName: "Sam", placeWord: "Studio", doorState: "open", description: null, ownerAvatarUrl: null },
      { id: "o5", name: "Lobby", ownerId: null, ownerName: null, placeWord: null, doorState: "open", description: null, ownerAvatarUrl: null },
      { id: "o6", name: "Theater", ownerId: null, ownerName: null, placeWord: null, doorState: "open", description: null, ownerAvatarUrl: null },
    ],
    canManage: false, currentUserId: "me",
  }));
  // Personal rooms lead (own first), shared follow: o4, o1, o2, o3, o5, o6.
  const cards = floor.split("<li").slice(1);
  const annot = (card) => card.match(/data-annot="([^"]+)"/)?.[1];
  assert.equal(annot(cards[0]), "yours");
  assert.equal(annot(cards[1]), "1 in");
  assert.equal(annot(cards[2]), "number only", "a number-only room waits for its first count");
  assert.equal(annot(cards[3]), "away");
  assert.equal(annot(cards[4]), "2 in");
  assert.equal(annot(cards[5]), "empty");
  // The ruled footer: a hairline above it, standing on the card's bottom edge.
  for (const card of cards) {
    assert.ok(card.includes("mt-auto") && card.includes("border-t border-line"), "ruled footer on a shared baseline");
  }
  // Occupancy is said once per card, by the annotation. A shared room used to
  // say it again in its footer, in different words: "2 in" top-right and
  // "2 in room" below, or "empty" and "nobody here".
  for (const [i, card] of cards.entries()) {
    assert.ok(!card.includes("in room"), `card ${i} does not repeat its count in the footer`);
    assert.ok(!card.includes("nobody here"), `card ${i} does not repeat "empty" as "nobody here"`);
  }
  assert.equal(cards[4].split("2 in").length - 1, 2, "once as the annotation value, once as its text, and nowhere else");
  // Door state rides a coloured rule beside the words, never colour alone.
  assert.ok(cards[0].includes('data-door-rule="bg-accent"'), "your room's rule is the accent");
  assert.ok(cards[1].includes('data-door-rule="bg-open"'), "open door's rule is open");
  assert.ok(cards[2].includes('data-door-rule="bg-ask"'), "knock-first door's rule is ask");
  // Every room has a wall to look at, and only a room with someone in it has faces on it.
  for (const [i, card] of cards.entries()) assert.ok(card.includes("data-room-wall"), `card ${i} has a wall`);
  assert.ok(cards[4].includes("data-in-room"), "the occupied shared room has faces");
  assert.ok(!cards[5].includes("data-in-room"), "the empty one has none");
  assert.ok(!cards[2].includes("data-in-room"), "a hidden one has none either");
  assert.match(cards[2], /shows the number of people inside/, "and says why");
});

// Value: protects=your own room says YOURS once, visibly, in the corner —
// not again as a footer line — and every card's ruled footer sits on the
// same bottom edge, door controls above it rather than below; fails_when=
// "Your office" duplicates the annotation, YOURS reads as quiet as the
// other annotations, or the own-card footer floats above its controls;
// why_new=review of the polished floor in the running app; seam=none
test("your room says yours once, lit, and footers share the bottom edge", () => {
  const stubs = {
    ...liveUi,
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online" }) },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({}) }),
    "./use-office-doors": { useOfficeDoors: () => ({}) },
    "./use-knock": { useKnock: () => ({ state: { phase: "idle" }, knock() {}, withdraw() {} }) },
    "./door-control": { DoorControl: () => React.createElement("span", { "data-door-control": "" }) },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
  };
  const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, stubs);
  const floor = renderToStaticMarkup(React.createElement(RoomDirectory, {
    workspaceId: "w", workspaceSlug: "w", workspaceName: "Work",
    offices: [
      { id: "o1", name: "sam", ownerId: "me", ownerName: "Sam", placeWord: "Studio", doorState: "open", description: null, ownerAvatarUrl: null },
      { id: "o2", name: "daniel", ownerId: "u1", ownerName: "Daniel", placeWord: "Den", doorState: "open", description: null, ownerAvatarUrl: null },
    ],
    canManage: false, currentUserId: "me",
  }));
  const mine = floor.split("<li")[1];
  assert.ok(!mine.includes("Your office"), "no second your-office line in the footer");
  const yours = mine.match(/<span[^>]*data-annot="yours"[^>]*>/);
  assert.ok(yours && yours[0].includes("text-accent-text"), "yours is lit in the corner, not quiet annotation grey");
  // The door controls sit above the ruled footer, so the footer — and the
  // enter-mode label on it — shares the row's bottom edge.
  assert.ok(mine.indexOf("data-door-control") < mine.indexOf("border-t border-line"), "controls above the footer");
  assert.ok(mine.includes('data-door-rule="bg-accent"'), "the accent rule still marks your wall");
});

// Value: protects=the floor plan is reachable from the leftmost rail as HQ,
// just above Messages, for the workspace you are in, and says when you are
// standing on it; fails_when=HQ goes back into the room list, lands below
// Messages, or reads active from inside a room; why_new=HQ moved out of the
// offices column into the workspace rail; seam=none
test("HQ sits in the leftmost rail above Messages, and the room list no longer carries it", () => {
  const railStubs = {
    ...liveUi,
    "@/components/ui/tooltip": { Tooltip: element("span"), TooltipTrigger: ({ children }) => children, TooltipContent: () => null },
    "@/components/ui/dropdown-menu": { DropdownMenu: element("div"), DropdownMenuTrigger: ({ children }) => children },
    "./create-workspace-dialog": { CreateWorkspaceDialog: ({ children }) => children },
    "./join-workspace-dialog": { JoinWorkspaceDialog: () => null },
    "./user-menu-content": { UserMenuContent: () => null },
    "@/components/chat/chat-panel": {
      MESSAGES_PATH: "/chat",
      isMessagesPath: (p) => p.startsWith("/chat"),
      useChatPanel: () => ({ totalUnread: 0, unreadByWorkspace: { w: 3 } }),
    },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false },
    "@/components/presence/presence-avatar": { PresenceAvatar: () => null },
    "@/lib/presence": realPresence,
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online" }) },
    "@/lib/avatar": { initials: (name) => name.slice(0, 2).toUpperCase() },
    // React drops a false `prefetch` on an <a>, so the stub says it in an attribute.
    "next/link": {
      __esModule: true,
      default: ({ href, children, prefetch, ...props }) =>
        React.createElement("a", { href, "data-prefetch": prefetch === false ? "off" : "default", ...props }, children),
    },
  };
  const railReact = {
    ...React,
    useState: (v) => [typeof v === "function" ? v() : v, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  };
  const railWorkspaces = [
    { id: "w", slug: "design-team", name: "Design Team", memberCount: 3 },
    { id: "w2", slug: "other", name: "Other", memberCount: 1 },
  ];
  const renderRail = (pathname) => {
    const stubs = { ...railStubs, "next/navigation": { usePathname: () => pathname } };
    const { WorkspacesSidebar } = loadComponent("src/components/workspace/workspaces-sidebar.tsx", railReact, {}, stubs);
    return renderToStaticMarkup(WorkspacesSidebar({
      workspaces: railWorkspaces,
      user: { id: "me", name: "Me", email: "me@example.com", avatarUrl: null },
      canCreateWorkspace: true,
    }));
  };

  // On the floor: HQ links there, is marked current, and stands above Messages.
  const onFloor = renderRail("/design-team");
  const hqLink = onFloor.match(/<a[^>]*aria-label="HQ[^"]*"[^>]*>/);
  assert.ok(hqLink, "HQ link is present");
  assert.ok(hqLink[0].includes('href="/design-team"'), "HQ links to the current workspace's floor");
  assert.ok(hqLink[0].includes('aria-current="page"'), "HQ is current on the floor");
  assert.ok(onFloor.indexOf('aria-label="HQ') < onFloor.indexOf("Messages"), "HQ stands above the chat entry");

  // Dev tools stand at the foot of the rail in development, and nowhere else.
  assert.ok(!onFloor.includes("Dev tools"), "no dev tools outside development");
  const mode = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  try {
    const link = (html) => html.match(/<a[^>]*aria-label="Dev tools"[^>]*>/)?.[0] ?? "";
    assert.match(link(renderRail("/design-team")), /href="\/dev"/);
    assert.doesNotMatch(link(renderRail("/design-team")), /aria-current/);
    assert.match(link(renderRail("/dev/sounds")), /aria-current="page"/, "current on every tool's page");
    assert.doesNotMatch(link(renderRail("/developers")), /aria-current/);
  } finally {
    if (mode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = mode;
  }

  // The workspace avatar carries its unread chat count as a badge.
  assert.ok(onFloor.includes('aria-label="Design Team, 3 unread"'), "the avatar names its unread count");
  assert.ok(/>3<\/span>/.test(onFloor), "the badge shows the count");

  // Value: protects=only the workspace on screen is prefetched from the rail;
  // fails_when=a link to another workspace prefetches again, which the proxy
  // records as a visit and the pages outside a workspace then wear its theme;
  // why_new=polls used to rewrite that memory within a second and no longer
  // do; seam=none; no_claim=that Next issues no request for prefetch={false}
  // (the stub stands in for next/link).
  const railLink = (html, name) => html.match(new RegExp(`<a[^>]*aria-label="${name}[^"]*"[^>]*>`))?.[0] ?? "";
  assert.ok(railLink(onFloor, "Design Team").includes('data-prefetch="default"'), "the workspace on screen is prefetched as usual");
  assert.ok(railLink(onFloor, "Other").includes('data-prefetch="off"'), "another workspace is not prefetched");
  const onMessages = renderRail("/chat");
  for (const name of ["Design Team", "Other"]) {
    assert.ok(railLink(onMessages, name).includes('data-prefetch="off"'), `${name} is not prefetched from a page outside any workspace`);
  }

  // In a room of another workspace: HQ follows that workspace and is not current.
  const inRoom = renderRail("/other/office/o1");
  const roomHq = inRoom.match(/<a[^>]*aria-label="HQ[^"]*"[^>]*>/);
  assert.ok(roomHq && roomHq[0].includes('href="/other"'), "HQ follows the workspace on screen");
  assert.ok(!roomHq[0].includes("aria-current"), "HQ is not current inside a room");

  // The offices column no longer carries its own home row.
  const sidebarStubs = {
    ...liveUi,
    "next/navigation": { usePathname: () => "/w" },
    "@/components/ui/tooltip": { Tooltip: element("span"), TooltipTrigger: ({ children }) => children, TooltipContent: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
    "./office-settings-dialog": { OfficeSettingsDialog: ({ children }) => children },
    "./invite-dialog": { InviteDialog: () => null },
    "./voice-panel": { VoicePanel: () => null },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({}) }),
    "./voice-panel-context": { useVoicePanel: () => ({ state: { connected: false } }) },
    "./use-office-doors": { useOfficeDoors: () => ({}) },
    "@/components/chat/user-profile-popup": { UserProfilePopup: ({ children }) => children },
    "@/components/chat/chat-panel": { TypingDots: () => null, useChatPanel: () => ({ typistsFor: () => [], navigationError: null, open: false }) },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", reportInCall: () => {} }) },
  };
  const { OfficesSidebar } = loadComponent("src/components/office/offices-sidebar.tsx", { ...React, useEffect: (fn) => { fn(); }, useState: (v) => [v, () => {}] }, {}, sidebarStubs);
  const sidebar = renderToStaticMarkup(OfficesSidebar({
    workspace: { id: "w", slug: "w", name: "Work", role: "owner", memberCount: 3, inviteCode: "x" },
    offices, isOwner: true, currentUserId: "me", userName: "Me", userAvatarUrl: null,
  }));
  assert.ok(!sidebar.includes(">HQ<"), "the room list no longer leads with HQ");
});

// Value: protects=the room list no longer badges rooms with unread room chat,
// and room chat no longer feeds the tab title from here; fails_when=a row
// shows a count or bolds its name for unread room messages, or the sidebar
// reports a room total to the panel again; why_new=the room badges were
// asked to go, so only DMs count; seam=stubbed hooks; no_claim=the room's own
// header badge on its chat button (office-room.tsx), which stays
test("the room list shows no unread room-chat counts", () => {
  const reported = [];
  const sidebarStubs = {
    ...liveUi,
    "next/navigation": { usePathname: () => "/w" },
    "@/components/ui/tooltip": { Tooltip: element("span"), TooltipTrigger: ({ children }) => children, TooltipContent: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
    "./office-settings-dialog": { OfficeSettingsDialog: ({ children }) => children },
    "./invite-dialog": { InviteDialog: () => null },
    "./voice-panel": { VoicePanel: () => null },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({}) }),
    "./voice-panel-context": { useVoicePanel: () => ({ state: { connected: false } }) },
    "./use-office-doors": { useOfficeDoors: () => ({}) },
    "./use-office-unread": { useOfficeUnread: () => ({ o1: 41, o3: 58 }) },
    "@/components/chat/user-profile-popup": { UserProfilePopup: ({ children }) => children },
    "@/components/chat/chat-panel": { TypingDots: () => null, useChatPanel: () => ({ reportRoomUnread: (n) => reported.push(n), typistsFor: () => [], navigationError: null, open: false }) },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", reportInCall: () => {} }) },
  };
  const { OfficesSidebar } = loadComponent("src/components/office/offices-sidebar.tsx", { ...React, useEffect: (fn) => { fn(); }, useState: (v) => [v, () => {}] }, {}, sidebarStubs);
  const sidebar = renderToStaticMarkup(OfficesSidebar({
    workspace: { id: "w", slug: "w", name: "Work", role: "owner", memberCount: 3, inviteCode: "x" },
    offices, isOwner: true, currentUserId: "me", userName: "Me", userAvatarUrl: null,
  }));
  assert.doesNotMatch(sidebar, />(41|58)<|value="(41|58)"/, "no unread count on any room row");
  assert.ok(!sidebar.includes("font-semibold text-ink"), "no room name is bolded as unread");
  assert.deepEqual(reported.filter(Boolean), [], "the room list reports no room-chat total for the title");
});

// Value: protects=a knock-first room in the room list says how many are
// inside without naming them, so nobody knocks on an empty room and waits;
// fails_when=the count is dropped again, or the faces come back with it;
// why_new=the product owner asked for knock-first rooms to show occupancy
// (the count, not faces); seam=the hook's map with real headcounts attached;
// no_claim=the poll itself (livekit.test.mjs)
test("a knock-first room in the room list shows how many are inside, not who", () => {
  const people = { "room-o1": [], "room-o2": [], "room-o3": [] };
  const sidebarStubs = {
    ...liveUi,
    "next/navigation": { usePathname: () => "/w" },
    "@/components/ui/tooltip": { Tooltip: element("span"), TooltipTrigger: ({ children }) => children, TooltipContent: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
    "./office-settings-dialog": { OfficeSettingsDialog: ({ children }) => children },
    "./invite-dialog": { InviteDialog: () => null },
    "./voice-panel": { VoicePanel: () => null },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => people }, { "room-o2": 2 }),
    "./voice-panel-context": { useVoicePanel: () => ({ state: { connected: false } }) },
    "./use-office-doors": { useOfficeDoors: () => ({}) },
    "@/components/chat/user-profile-popup": { UserProfilePopup: ({ children }) => children },
    "@/components/chat/chat-panel": { TypingDots: () => null, useChatPanel: () => ({ typistsFor: () => [], navigationError: null, open: false }) },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", reportInCall: () => {} }) },
  };
  const { OfficesSidebar } = loadComponent("src/components/office/offices-sidebar.tsx", { ...React, useEffect: (fn) => { fn(); }, useState: (v) => [v, () => {}] }, {}, sidebarStubs);
  const sidebar = renderToStaticMarkup(OfficesSidebar({
    workspace: { id: "w", slug: "w", name: "Work", role: "user", memberCount: 3, inviteCode: "x" },
    offices, isOwner: false, currentUserId: "me", userName: "Me", userAvatarUrl: null,
  }));
  const row = sidebar.slice(sidebar.indexOf("Sam’s Office"), sidebar.indexOf("Lobby"));
  assert.match(row, />2</, "Sam's knock-first office says two are inside");
  assert.match(row, /2 inside/, "and says it in words for a screen reader");
  // The header's total agrees with the rows (and
  // the floor's "N around"), hidden rooms included.
  assert.match(sidebar, />2 in a room</, "the header counts them too");

  // Once your knock is let in, the room list
  // shows who is inside, as the poll does.
  const jo = { identity: "u9", name: "Jo", isMicOn: false, isCameraOn: false, isScreenSharing: false, handRaisedAt: null, avatarUrl: null };
  const admittedStubs = { ...sidebarStubs,
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({ ...people, "room-o2": [jo] }) }, {}, ["room-o2"]) };
  const { OfficesSidebar: Admitted } = loadComponent("src/components/office/offices-sidebar.tsx", { ...React, useEffect: (fn) => { fn(); }, useState: (v) => [v, () => {}] }, {}, admittedStubs);
  const letIn = renderToStaticMarkup(Admitted({
    workspace: { id: "w", slug: "w", name: "Work", role: "user", memberCount: 3, inviteCode: "x" },
    offices, isOwner: false, currentUserId: "me", userName: "Me", userAvatarUrl: null,
  }));
  assert.match(letIn, /Jo/, "Jo is named once you are let in");
  assert.match(letIn, />1 in a room</);
});

// Value: protects=the workspace rail stays one width and names each entry in a
// floating card instead of widening on hover (a user report); fails_when=the rail
// grows a hover/pin expansion or width transition again, or a workspace's card
// loses its name or member count, or HQ/Messages/Create/Join lose their card;
// why_new=the hover expansion shoved the whole office sideways on every pass
test("workspace rail keeps its width and names entries in hover cards", () => {
  const railStubs = {
    ...liveUi,
    "@/components/ui/tooltip": {
      Tooltip: element("span"),
      TooltipTrigger: ({ children }) => children,
      TooltipContent: ({ children }) => React.createElement("span", { "data-tooltip": "" }, children),
    },
    "@/components/ui/dropdown-menu": { DropdownMenu: element("div"), DropdownMenuTrigger: ({ children }) => children },
    "./create-workspace-dialog": { CreateWorkspaceDialog: ({ children }) => children },
    "./join-workspace-dialog": { JoinWorkspaceDialog: () => null },
    "./user-menu-content": { UserMenuContent: () => null },
    "@/components/chat/chat-panel": {
      isMessagesPath: (p) => p.startsWith("/chat"),
      useChatPanel: () => ({ totalUnread: 0, unreadByWorkspace: { w: 3 } }),
    },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false },
    "@/components/presence/presence-avatar": { PresenceAvatar: () => null },
    "@/lib/presence": realPresence,
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online" }) },
    "@/lib/avatar": { initials: (name) => name.slice(0, 2).toUpperCase() },
    "next/navigation": { usePathname: () => "/metadot" },
  };
  const railReact = {
    ...React,
    useState: (v) => [typeof v === "function" ? v() : v, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  };
  const { WorkspacesSidebar } = loadComponent("src/components/workspace/workspaces-sidebar.tsx", railReact, {}, railStubs);
  const rail = WorkspacesSidebar({
    workspaces: [{ id: "w", slug: "metadot", name: "Metadot", memberCount: 6 }],
    user: { id: "me", name: "Me", email: "me@example.com", avatarUrl: null },
    canCreateWorkspace: true,
  });
  const html = renderToStaticMarkup(rail);

  assert.equal(rail.props.onMouseEnter, undefined, "hovering the rail no longer expands it");
  assert.match(rail.props.className, /\bw-20\b/, "the rail is always 5rem wide");
  assert.doesNotMatch(rail.props.className, /transition-\[width\]|\bw-56\b/, "the rail has no width to animate");
  assert.ok(!html.includes("data-rail-pin"), "no pin button: there is nothing to keep open");
  assert.ok(!html.includes("Keep the sidebar open"), "no pin label either");

  // Each card's text: what follows its marker, up to the next card.
  const cards = html.split('<span data-tooltip="">').slice(1).map((chunk) => chunk.split("data-tooltip")[0].replace(/<[^>]+>/g, " "));
  const workspaceCard = cards.find((card) => card.includes("Metadot"));
  assert.ok(workspaceCard, "the workspace has a hover card");
  assert.match(workspaceCard, /6 members/, "the card shows the member count");
  assert.match(workspaceCard, /3 unread/, "the card shows unread messages");
  // Names run to 50 characters and can share a long prefix: the card is where
  // the full name is read, so it wraps rather than truncating.
  const workspaceCardMarkup = html.split('<span data-tooltip="">').find((chunk) => /^<span[^>]*>Metadot</.test(chunk));
  assert.doesNotMatch(workspaceCardMarkup.split("data-tooltip")[0], /\btruncate\b/, "the workspace name wraps in its card");
  for (const label of ["HQ", "Messages", "Create a workspace", "Join a workspace"]) {
    assert.ok(cards.some((card) => card.includes(label)), `${label} is named in a hover card`);
  }
  // The account button lost its inline name and email with the expansion, so
  // it carries them itself: a name for screen readers and a card for the eye.
  assert.match(html, /aria-label="Me, account menu"/, "the account button is named");
  // Your status in the card, not your email (the owner's call).
  assert.ok(cards.some((card) => card.includes("Me") && card.includes("Online")), "the account card shows name and status");
  assert.ok(!cards.some((card) => card.includes("me@example.com")), "and no email");

  // An install that keeps workspace creation to its administrators: no create
  // button for anyone else, and joining by invite is still on offer.
  const closed = renderToStaticMarkup(WorkspacesSidebar({
    workspaces: [{ id: "w", slug: "metadot", name: "Metadot", memberCount: 6 }],
    user: { id: "me", name: "Me", email: "me@example.com", avatarUrl: null },
    canCreateWorkspace: false,
  }));
  assert.ok(!closed.includes("Create a workspace"), "no create button");
  assert.ok(closed.includes("Join a workspace"), "joining stays");
});

// A user report: with two or more people listed in a room, the mute icons did not line up.
// Other people's rows end in a 32px "Message" button; your own row had nothing there, so
// its mic icon sat further right. Every row now ends in the same 32px slot.
test("people listed in a room end in the same action slot, so their icons line up", () => {
  const stubs = {
    ...liveUi,
    "next/navigation": { usePathname: () => "/w/office/o3" },
    "@/components/ui/tooltip": { Tooltip: element("span"), TooltipTrigger: ({ children }) => children, TooltipContent: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
    "./office-settings-dialog": { OfficeSettingsDialog: ({ children }) => children },
    "./invite-dialog": { InviteDialog: () => null },
    "./voice-panel": { VoicePanel: () => null },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({ "room-o3": [
      { identity: "me", name: "Me", isMicOn: false }, { identity: "peer", name: "Peer", isMicOn: false },
    ] }) }),
    "./voice-panel-context": { useVoicePanel: () => ({ state: { connected: false } }) },
    "./use-office-doors": { useOfficeDoors: () => ({}) },
    "@/components/chat/user-profile-popup": { UserProfilePopup: ({ children }) => children },
    "@/components/chat/chat-panel": { TypingDots: () => null, useChatPanel: () => ({ typistsFor: () => [], navigationError: null, open: false }) },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", reportInCall: () => {} }) },
  };
  const { OfficesSidebar } = loadComponent("src/components/office/offices-sidebar.tsx", { ...React, useEffect: (fn) => { fn(); }, useState: (v) => [v, () => {}] }, {}, stubs);
  const html = renderToStaticMarkup(OfficesSidebar({
    workspace: { id: "w", slug: "w", name: "Work", role: "owner", memberCount: 3, inviteCode: "x" },
    offices, isOwner: true, currentUserId: "me", userName: "Me", userEmail: "me@example.com", userAvatarUrl: null,
  }));
  const rows = html.split("group/person").slice(1).map((row) => row.split("</li>")[0]);
  assert.equal(rows.length, 2);
  // What follows the profile button: the row's trailing slot.
  for (const [index, row] of rows.entries()) {
    const slot = row.split("Profile for")[1].split("</button>").slice(1).join("</button>");
    assert.match(slot, /class="mr-1 [^"]*\bh-8 w-8 shrink-0\b/, `row ${index} ends in the 32px slot`);
  }
  assert.ok(rows[1].includes('aria-label="Message Peer"'), "someone else's row keeps its Message button");
  assert.ok(!rows[0].includes("aria-label=\"Message"), "your own row has no Message button");
});

// Value: protects=the words each occupancy is reported in; fails_when=your own office is reported as an absence
// rather than as yours, or a call that has not connected claims an occupancy of zero; seam=none; no_claim=none
test("who is here is said in words, and your own empty office is yours", () => {
  const { headcountWords } = loadComponent("src/components/office/room-headcount.ts");
  assert.equal(headcountWords(1, false), "just you here");
  assert.equal(headcountWords(1, true), "yours");
  assert.equal(headcountWords(2, true), "2 here");
  assert.equal(headcountWords(0, true), "connecting…");
  assert.equal(headcountWords(0, false, "ready"), "No one is in this room yet");
  assert.equal(headcountWords(4, false, "private"), "Who’s here is private");
});

// Value: protects=the mic menu still lists audio inputs through LiveKit's MediaDeviceSelect, lets long
// device names wrap inside the popover, and no longer carries the noise suppression switch;
// fails_when=the menu drops the device list, LiveKit's nowrap comes back (the "Default - MacBook Pro
// Microphone (Built-in)" overflow), or the switch is put back in the menu as well as the user bar;
// why_new=the switch moved to the user bar and the menu overflowed; seam=none;
// no_claim=real device switching (LiveKit's MediaDeviceSelect, stubbed) and popover layout
test("mic menu: audio devices that wrap, and no noise suppression switch", () => {
  const { MicMenu } = loadComponent("src/components/office/mic-menu.tsx", React, {}, {
    "@livekit/components-react": { MediaDeviceSelect: function MediaDeviceSelect() { return null; } },
    "@/components/ui/popover": {
      Popover: element("div"),
      PopoverTrigger: ({ children }) => children,
      PopoverContent: element("div"),
    },
  });
  const tree = nodes(MicMenu());
  const devices = tree.find((node) => node.type?.name === "MediaDeviceSelect");
  assert.equal(devices?.props.kind, "audioinput");
  assert.match(devices.props.className, /\[&_\.lk-button\]:!whitespace-normal/, "device names wrap");
  assert.equal(tree.some((node) => node.props?.role === "switch"), false, "no switch in the mic menu");
  // The control now lives in the user bar as a plain button, so a switch check alone would miss it
  // coming back in another shape (pre-landing review, testing specialist).
  assert.equal(tree.some((node) => node.props?.["data-noise-suppression"] !== undefined
    || ["NoiseSuppressionButton", "NoiseSuppressionGlyph"].includes(node.type?.name)), false, "no noise suppression control of any shape");
  assert.equal(/noise suppression/i.test(text(tree)), false, "no noise suppression words in the mic menu");
});

// Value: protects=the user bar's noise suppression button shows the right glyph, tone and words for
// every status, asks for the opposite of what it shows, is unavailable outside a call, and is absent
// where unsupported; fails_when=a status loses its copy (the reload advice in particular), the
// toggle is wired backwards, a click while waiting turns it off instead of starting it, or paused/failed
// still show the working sparkle; why_new=the switch
// moved out of the mic menu into the user bar; seam=none;
// no_claim=tooltip layout and the glyph's drawing at 16px
test("user bar: noise suppression button matches the status and flips it", () => {
  const { NoiseSuppressionButton } = loadComponent("src/components/office/voice-panel.tsx", { ...React, useRef: (value) => ({ current: value }), useEffect: () => {}, useSyncExternalStore: (_, snapshot) => snapshot() }, {}, {
    "@/components/ui/dropdown-menu": {},
    "@/components/ui/tooltip": {
      Tooltip: element("div"),
      TooltipTrigger: ({ children }) => children,
      TooltipContent: element("div"),
    },
    "next/link": element("a"),
    "@/components/presence/presence-avatar": {},
    "@/components/presence/status-menu": {},
    "@/components/presence/presence-provider": {},
    "./voice-panel-context": {},
    "./call-provider": {},
    "./media-tones": loadComponent("src/components/office/media-tones.ts"),
    "./noise-suppression-glyph": { NoiseSuppressionGlyph: function NoiseSuppressionGlyph() { return null; } },
    "./noise-suppression-copy": loadComponent("src/components/office/noise-suppression-copy.ts"),
    "@/lib/audio/noise-suppression": { isNoiseSuppressionSupported: () => true, readNoiseSuppressionPreference: () => true },
    "@/lib/livekit/hands": {},
    "@/lib/presence": {},
  });
  const render = (props) => {
    const out = NoiseSuppressionButton(props);
    if (!out) return [];
    // Unwrap the ControlButton to see the button and its tooltip.
    return nodes(out).flatMap((node) => typeof node.type === "function" && node.type.name === "ControlButton"
      ? [node, ...nodes(node.type(node.props))] : [node]);
  };
  const expected = {
    off: ["Off. Others hear your microphone as it is.", false, false],
    loading: ["Getting ready… 11 MB, first call only.", true, true],
    waiting: ["Click anywhere to start noise suppression.", true, true],
    on: ["On. Typing and barking are removed before anyone hears them.", true, true],
    paused: ["Paused: this computer couldn’t keep up.", true, false],
    failed: ["Reload the page to try again.", true, false],
  };
  // Added by a coverage audit: the tone, pulse, tooltip and live-region checks below
  // and the outside-a-call checks after the loop. The words used to be asserted on the whole tree,
  // which the screen reader line alone satisfies, so the tooltip and the live region are now each
  // asserted on their own. Tones are the door colours DESIGN.md gives "working", "wait" and "no".
  const { NOISE_SUPPRESSION_COPY: copy } = loadComponent("src/components/office/noise-suppression-copy.ts");
  const tone = { off: "text-ink-2", loading: "text-ink-2", waiting: "text-ink-2", on: "text-open", paused: "text-ask", failed: "text-shut" };
  for (const [status, [words, on, sparkle]] of Object.entries(expected)) {
    const requests = [];
    const tree = render({ status, inCall: true, onChange: (next) => requests.push(next) });
    const button = tree.find((node) => node.type === "button");
    // Waiting needs a gesture, and the window's listener takes this very click as it: the button
    // says it starts, and must not also flip the switch (that saved "off" for good; reproduced in
    // the browser during the pre-landing review).
    const label = status === "waiting" ? "Start noise suppression" : on ? "Turn off noise suppression" : "Turn on noise suppression";
    assert.equal(button.props["aria-label"], label, status);
    assert.ok(text(tree).includes(words), `${status}: "${words}" in "${text(tree)}"`);
    const glyph = tree.find((node) => node.type?.name === "NoiseSuppressionGlyph");
    assert.equal(glyph.props.on, sparkle, `${status}: glyph`);
    assert.ok(tree.some((node) => node.props?.["data-noise-suppression"] === status), `${status}: marker`);
    assert.ok(button.props.className.split(" ").includes(tone[status]), `${status}: ${tone[status]} in "${button.props.className}"`);
    const pulsing = tree.some((node) => /\banimate-pulse\b/.test(node.props?.className ?? ""));
    assert.equal(pulsing, status === "loading", `${status}: pulses only while loading; waiting holds still`);
    const tip = tree.find((node) => node.props?.side === "top");
    assert.ok(text(tip).includes("Noise suppression") && text(tip).includes(copy[status]), `${status}: tooltip "${text(tip)}"`);
    const live = tree.filter((node) => node.props?.role === "status");
    assert.deepEqual(live.map(text), [`Noise suppression: ${copy[status]}`], `${status}: one live status line`);
    button.props.onClick();
    assert.deepEqual(requests, status === "waiting" ? [true] : [!on], `${status}: click asks for the opposite; waiting asks to start`);
  }
  const outside = render({ status: "off", inCall: false, onChange: () => assert.fail("unavailable") });
  const button = outside.find((node) => node.type === "button");
  assert.equal(button.props["aria-disabled"], true);
  assert.equal(button.props.onClick, undefined);
  assert.ok(text(outside).includes("Join an office to use noise suppression"));
  // Outside a call the button names the feature, not an action it cannot take, keeps the sparkle
  // for the default saved preference, and announces nothing: there is no live status to report.
  assert.equal(button.props["aria-label"], "Noise suppression");
  assert.equal(outside.find((node) => node.type?.name === "NoiseSuppressionGlyph").props.on, true, "outside a call: sparkle");
  assert.equal(outside.some((node) => node.props?.role === "status"), false, "outside a call: no live status");
  assert.equal(text(outside).includes(copy.off), false, "outside a call: no in-call status words");
  assert.deepEqual(render({ status: "unsupported", inCall: true, onChange() {} }), [], "hidden where unsupported");
});

// Value: protects=a press that begins while noise suppression waits for a gesture asks to start it and
// never turns it off: not after the engine re-renders before the click, not on key auto-repeat, and a
// click with no press (assistive tech) still starts it; fails_when=the button decides at render time,
// lets a repeat keydown reset the latch or repeat Enter's click, discards press-less clicks, or keeps a
// cancelled press's latch, or (extended by a coverage audit) keeps the latch when focus leaves
// mid-press or latches on a key that does not press a button; why_new=pre-landing red team and adversarial
// reviews; seam=none;
// no_claim=real pointer timing and which events a browser counts as activation (re-renders simulate it)
test("user bar: a press that starts noise suppression from waiting never turns it off", () => {
  let press;
  const { NoiseSuppressionButton } = loadComponent("src/components/office/voice-panel.tsx", { ...React, useRef: (initial) => press ??= { current: initial }, useEffect: () => {}, useSyncExternalStore: (_, snapshot) => snapshot() }, {}, {
    "@/components/ui/dropdown-menu": {},
    "@/components/ui/tooltip": { Tooltip: element("div"), TooltipTrigger: ({ children }) => children, TooltipContent: element("div") },
    "next/link": element("a"),
    "@/components/presence/presence-avatar": {},
    "@/components/presence/status-menu": {},
    "@/components/presence/presence-provider": {},
    "./voice-panel-context": {},
    "./call-provider": {},
    "./media-tones": loadComponent("src/components/office/media-tones.ts"),
    "./noise-suppression-glyph": { NoiseSuppressionGlyph: function NoiseSuppressionGlyph() { return null; } },
    "./noise-suppression-copy": loadComponent("src/components/office/noise-suppression-copy.ts"),
    "@/lib/audio/noise-suppression": { isNoiseSuppressionSupported: () => true, readNoiseSuppressionPreference: () => true },
    "@/lib/livekit/hands": {},
    "@/lib/presence": {},
  });
  const requests = [];
  const buttonFor = (status) => {
    const out = NoiseSuppressionButton({ status, inCall: true, onChange: (next) => requests.push(next) });
    return nodes(out).flatMap((node) => node.type?.name === "ControlButton" ? nodes(node.type(node.props)) : [])
      .find((node) => node.type === "button");
  };
  const key = (name, repeat = false) => {
    const event = { key: name, repeat, prevented: false, preventDefault() { this.prevented = true; } };
    return event;
  };
  const take = () => requests.splice(0);
  // Mouse: pointerdown while waiting, the engine starts and the button re-renders as loading, then the click.
  buttonFor("waiting").props.onPointerDown?.({ button: 0, pointerId: 1 });
  buttonFor("loading").props.onClick();
  assert.deepEqual(take(), [true], "the starting click asks to start, never off");
  // Space: keydown while waiting; held, it repeats after the engine re-renders as on; the click comes on keyup.
  buttonFor("waiting").props.onKeyDown?.(key(" "));
  buttonFor("on").props.onKeyDown?.(key(" ", true));
  buttonFor("on").props.onClick();
  assert.deepEqual(take(), [true], "a held Space that starts it does not turn it off");
  // Enter: a held Enter repeats keydowns, and each would click; the repeats are cancelled.
  buttonFor("waiting").props.onKeyDown?.(key("Enter"));
  buttonFor("waiting").props.onClick();
  const repeat = key("Enter", true);
  buttonFor("on").props.onKeyDown?.(repeat);
  assert.equal(repeat.prevented, true, "a repeated Enter does not click again");
  assert.deepEqual(take(), [true], "Enter starts it once");
  // Assistive tech and Voice Control click with no press: in waiting that still asks to start.
  buttonFor("waiting").props.onClick();
  assert.deepEqual(take(), [true], "a click with no press starts it");
  // A press begun in waiting that never clicks (dragged off, cancelled) leaves nothing behind.
  buttonFor("waiting").props.onPointerDown?.({ button: 0, pointerId: 1 });
  buttonFor("waiting").props.onPointerCancel?.();
  buttonFor("on").props.onClick();
  assert.deepEqual(take(), [false], "a later press-less click while on turns it off");
  // Added by a coverage audit: Space begun in waiting, then focus leaves before keyup (Tab,
  // a dialog taking focus), so no click comes. The latch must go with it, or the next press-less click
  // (assistive tech) while on would ask to start again instead of turning it off.
  buttonFor("waiting").props.onKeyDown(key(" "));
  buttonFor("waiting").props.onBlur();
  buttonFor("on").props.onClick();
  assert.deepEqual(take(), [false], "focus leaving mid-press ends the press");
  // Keys that do not press a button begin no press, so they latch nothing.
  for (const name of ["Escape", "Tab", "a"]) {
    buttonFor("waiting").props.onKeyDown(key(name));
    buttonFor("on").props.onClick();
  }
  assert.deepEqual(take(), [false, false, false], "only Enter and Space begin a press");
  // A mouse press dragged off the button and released elsewhere fires no pointercancel and moves no
  // focus; the release lands outside, and that ends the press (pre-landing review, testing specialist).
  const windowListeners = [];
  globalThis.window = { addEventListener: (type, fn) => windowListeners.push({ type, fn }), removeEventListener() {} };
  try {
    const element = { nodeType: 1, contains: (target) => target === element };
    const outside = { nodeType: 1 };
    buttonFor("waiting").props.onPointerDown?.({ currentTarget: element, button: 0, pointerId: 1 });
    windowListeners.filter((l) => l.type === "pointerup").forEach((l) => l.fn({ target: outside, pointerId: 1 }));
    buttonFor("on").props.onClick();
    assert.deepEqual(take(), [false], "after a drag-off, a press-less click while on turns it off");
    // A release on the button itself keeps the press, so its click still only starts it.
    buttonFor("waiting").props.onPointerDown?.({ currentTarget: element, button: 0, pointerId: 1 });
    windowListeners.filter((l) => l.type === "pointerup").at(-1)?.fn({ target: element, pointerId: 1 });
    buttonFor("loading").props.onClick();
    assert.deepEqual(take(), [true], "a release on the button keeps the starting press");
  } finally {
    delete globalThis.window;
  }
  // The next ordinary press, begun once it is on, still turns it off.
  const on = buttonFor("on");
  on.props.onPointerDown?.({ button: 0, pointerId: 1 });
  on.props.onClick();
  assert.deepEqual(take(), [false], "a press begun while on turns it off");
});

// A persistent ref, actual pointer IDs and once-listener removal model the interaction
// across the engine's waiting -> on render. Preference snapshots model hydration too.
function noiseButtonHarness() {
  const refs = [];
  let cursor = 0;
  let saved = true;
  let server = false;
  const effects = [];
  const listeners = new Map();
  const window = {
    addEventListener(type, fn, options) { listeners.set(fn, { type, options }); },
    removeEventListener(type, fn) { if (listeners.get(fn)?.type === type) listeners.delete(fn); },
  };
  const { NoiseSuppressionButton } = loadComponent("src/components/office/voice-panel.tsx", {
    ...React,
    useRef(initial) { return refs[cursor++] ??= { current: initial }; },
    useEffect(effect) { effects.push(effect); },
    useSyncExternalStore: (_, snapshot, serverSnapshot) => server ? serverSnapshot() : snapshot(),
  }, { window }, {
    "@/components/ui/dropdown-menu": {},
    "@/components/ui/tooltip": { Tooltip: element("div"), TooltipTrigger: ({ children }) => children, TooltipContent: element("div") },
    "next/link": element("a"),
    "@/components/presence/presence-avatar": {},
    "@/components/presence/status-menu": {},
    "@/components/presence/presence-provider": {},
    "./voice-panel-context": {},
    "./call-provider": {},
    "./media-tones": loadComponent("src/components/office/media-tones.ts"),
    "./noise-suppression-glyph": { NoiseSuppressionGlyph: function NoiseSuppressionGlyph() { return null; } },
    "./noise-suppression-copy": loadComponent("src/components/office/noise-suppression-copy.ts"),
    "@/lib/audio/noise-suppression": { readNoiseSuppressionPreference: () => saved },
    "@/lib/livekit/hands": {},
    "@/lib/presence": {},
  });
  const requests = [];
  const target = { nodeType: 1, contains: (node) => node === target };
  return {
    requests, target, listeners,
    save(value) { saved = value; },
    server(value) { server = value; },
    pointer(overrides = {}) { return { button: 0, pointerId: 1, currentTarget: target, ...overrides }; },
    emit(type, event) {
      for (const [fn, listener] of [...listeners]) {
        if (listener.type !== type) continue;
        if (listener.options?.once) listeners.delete(fn);
        fn(event);
      }
    },
    unmount() { effects.forEach((effect) => effect()?.()); },
    render(status, inCall = true) {
      cursor = 0;
      const out = NoiseSuppressionButton({ status, inCall, onChange: (value) => requests.push(value) });
      const tree = nodes(out).flatMap((node) => node.type?.name === "ControlButton" ? [node, ...nodes(node.type(node.props))] : [node]);
      return { button: tree.find((node) => node.type === "button"), glyph: tree.find((node) => node.type?.name === "NoiseSuppressionGlyph") };
    },
  };
}

for (const [name, overrides] of [["right", { button: 2 }], ["middle", { button: 1 }], ["control", { ctrlKey: true }]]) {
  test(`noise suppression: ${name}-click does not latch a starting press`, () => {
    const h = noiseButtonHarness();
    h.render("waiting").button.props.onPointerDown(h.pointer(overrides));
    h.emit("pointerup", { pointerId: 1, target: h.target });
    h.render("on").button.props.onClick();
    assert.deepEqual(h.requests, [false], "a later assistive click turns it off");
    assert.equal(h.listeners.size, 0, "a non-activating press leaves no listener");
  });
}

test("noise suppression: another pointer's release cannot consume the starting press listener", () => {
  const h = noiseButtonHarness();
  h.render("waiting").button.props.onPointerDown(h.pointer());
  h.emit("pointerup", { pointerId: 2, target: { nodeType: 1 } });
  h.emit("pointerup", { pointerId: 1, target: h.target });
  h.render("on").button.props.onClick();
  assert.deepEqual(h.requests, [true], "the starting finger still only starts it");
  assert.equal(h.listeners.size, 0, "matching release removes the listener");

  h.render("waiting").button.props.onPointerDown(h.pointer());
  h.emit("pointerup", { pointerId: 2, target: h.target });
  h.emit("pointerup", { pointerId: 1, target: { nodeType: 1 } });
  h.render("on").button.props.onClick();
  assert.deepEqual(h.requests, [true, false], "the starting finger's drag-off still cancels after another release");
});

test("noise suppression: ending a press removes its release listener", () => {
  for (const ending of ["click", "cancel", "blur", "unmount"]) {
    const h = noiseButtonHarness();
    const { button } = h.render("waiting");
    button.props.onPointerDown(h.pointer());
    if (ending === "click") button.props.onClick();
    if (ending === "cancel") button.props.onPointerCancel(h.pointer());
    if (ending === "blur") button.props.onBlur();
    if (ending === "unmount") h.unmount();
    assert.equal(h.listeners.size, 0, `${ending}: no stale release listener`);
  }
});

test("noise suppression: outside a call the glyph follows the saved preference after hydration and leaving", () => {
  const h = noiseButtonHarness();
  h.save(false);
  h.server(true);
  assert.equal(h.render("off", false).glyph.props.on, true, "server uses the stable default snapshot");
  h.server(false);
  const off = h.render("off", false);
  assert.equal(off.glyph.props.on, false, "hydration reads the saved off preference");
  assert.equal(off.button.props["aria-disabled"], true, "still unavailable outside a call");
  h.save(true);
  assert.equal(h.render("off", false).glyph.props.on, true, "saved on wins over the idle status");
  assert.equal(h.render("off").glyph.props.on, false, "in a call the live status wins");
  h.save(false);
  assert.equal(h.render("on").glyph.props.on, true, "a live on status still wins");
  assert.equal(h.render("off", false).glyph.props.on, false, "leaving reads the latest saved preference");
});

// Added by a coverage audit.
// Value: protects=the user bar renders the noise suppression button between mic and deafen, fed the
// context's status and setter, live only in a call with controls; mic/deafen tooltips keep their labels;
// fails_when=the button is dropped from VoicePanel, wired to the wrong setter or status, enabled with no
// call controls, shown on a device that cannot run it, ControlButton's new tooltip fallback hides
// the mic/deafen labels, or (extended by a coverage audit) the server snapshot stops
// assuming support, so the server drops the button and hydration mismatches on desktop;
// why_new=the button test calls NoiseSuppressionButton alone; nothing rendered VoicePanel; seam=none;
// no_claim=layout and widths of the bar, real hooks and the presence menu (stubbed)
test("user bar: VoicePanel puts the noise suppression button between mic and deafen and wires it", () => {
  const stubs = {
    "@/components/ui/dropdown-menu": Object.fromEntries(["DropdownMenu", "DropdownMenuContent", "DropdownMenuLabel",
      "DropdownMenuRadioGroup", "DropdownMenuRadioItem", "DropdownMenuSeparator", "DropdownMenuTrigger"].map((name) => [name, element("div")])),
    "@/components/ui/tooltip": {
      Tooltip: element("div"),
      TooltipTrigger: ({ children }) => children,
      TooltipContent: element("div"),
    },
    "next/link": { __esModule: true, default: element("a") },
    "@/components/presence/presence-avatar": { PresenceAvatar: () => null },
    "@/components/presence/presence-provider": {
      usePresence: () => ({ statusOf: () => "online", preference: "online", setPreference() {} }),
    },
    "@/components/presence/status-menu": { StatusMenu: () => null },
    "./call-provider": { useCall: () => ({ floorOnScreen: false }) },
    "./media-tones": loadComponent("src/components/office/media-tones.ts"),
    "./noise-suppression-glyph": { NoiseSuppressionGlyph: function NoiseSuppressionGlyph() { return null; } },
    "./noise-suppression-copy": loadComponent("src/components/office/noise-suppression-copy.ts"),
    "@/lib/livekit/hands": { isHandRaised: () => false },
    "@/lib/presence": { isPresenceStatus: () => true, PRESENCE_CHOICES: [], PRESENCE_LABEL: { online: "Online" }, PRESENCE_DOT: {} },
  };
  const asked = [];
  const setNoiseSuppression = (on) => asked.push(on);
  const bar = ({ connected, hasControls, supported = true }) => {
    const voice = {
      state: { connected, micEnabled: true, cameraEnabled: false, screenShareEnabled: false, handRaisedAt: null,
        noiseSuppression: "paused", officeName: "Den", workspaceName: "Work" },
      hasControls, deafened: false, mediaError: null, reportMediaError() {},
      toggleMicrophone() {}, toggleCamera() {}, toggleScreenShare() {}, toggleHand() {}, toggleDeafen() {},
      setNoiseSuppression, disconnect() {},
    };
    const { VoicePanel } = loadComponent(
      "src/components/office/voice-panel.tsx",
      { ...React, useRef: () => ({ current: null }), useEffect: () => {}, useSyncExternalStore: (_subscribe, get) => get() },
      {},
      { ...stubs, "./voice-panel-context": { useVoicePanel: () => voice },
        "@/lib/audio/noise-suppression": { isNoiseSuppressionSupported: () => supported } },
    );
    const tree = nodes(VoicePanel({ userId: "u1", userName: "Me", userAvatarUrl: null, userSettingsHref: "/w/user-settings" }));
    const controls = tree.filter((node) => typeof node.type === "function"
      && (node.type.name === "ControlButton" || node.type.name === "NoiseSuppressionButton"));
    const tooltipOf = (node) => text(nodes(node.type(node.props)).find((child) => child.props?.side === "top"));
    return { controls, tooltipOf };
  };

  const live = bar({ connected: true, hasControls: true });
  const labels = live.controls.map((node) => node.props.label ?? node.type.name);
  assert.deepEqual(labels, ["Mute microphone", "NoiseSuppressionButton", "Deafen"], "mic, noise suppression, deafen");
  const noise = live.controls[1];
  assert.equal(noise.props.status, "paused", "the context's status, not a fixed one");
  noise.props.onChange(false);
  assert.deepEqual(asked, [false], "the button's request reaches the context's setter");
  assert.equal(noise.props.inCall, true);
  assert.equal(live.tooltipOf(live.controls[0]), "Mute microphone", "mic tooltip falls back to its label");
  assert.equal(live.tooltipOf(live.controls[2]), "Deafen", "deafen tooltip falls back to its label");

  for (const away of [{ connected: false, hasControls: false }, { connected: true, hasControls: false }]) {
    const { controls, tooltipOf } = bar(away);
    const button = controls.find((node) => node.type.name === "NoiseSuppressionButton");
    assert.equal(button.props.inCall, false, `not live when ${JSON.stringify(away)}`);
    assert.equal(tooltipOf(controls[0]), "Join an office to use your microphone");
  }

  // A phone or tablet never gets noise suppression; outside a call the voice state only says "off",
  // so the bar asks the browser and hides the button rather than show a grey one that vanishes on join.
  for (const connected of [false, true]) {
    const phone = bar({ connected, hasControls: connected, supported: false });
    assert.equal(phone.controls.find((node) => node.type.name === "NoiseSuppressionButton").props.status, "unsupported",
      `unsupported device, connected=${connected}`);
  }

  // Added by a coverage audit: the server render (and hydration) uses the third argument
  // of useSyncExternalStore, and a server has no AudioWorklet, so asking the browser there would say
  // "unsupported". The server must assume support so desktop markup matches the first client render.
  const serverRender = (supported) => {
    const voice = {
      state: { connected: true, micEnabled: true, cameraEnabled: false, screenShareEnabled: false, handRaisedAt: null,
        noiseSuppression: "paused", officeName: "Den", workspaceName: "Work" },
      hasControls: true, deafened: false, mediaError: null, reportMediaError() {},
      toggleMicrophone() {}, toggleCamera() {}, toggleScreenShare() {}, toggleHand() {}, toggleDeafen() {},
      setNoiseSuppression, disconnect() {},
    };
    const { VoicePanel } = loadComponent(
      "src/components/office/voice-panel.tsx",
      { ...React, useRef: () => ({ current: null }), useEffect: () => {},
        useSyncExternalStore: (_subscribe, _get, getServerSnapshot) => getServerSnapshot() },
      {},
      { ...stubs, "./voice-panel-context": { useVoicePanel: () => voice },
        "@/lib/audio/noise-suppression": { isNoiseSuppressionSupported: () => supported } },
    );
    return nodes(VoicePanel({ userId: "u1", userName: "Me", userAvatarUrl: null, userSettingsHref: "/w/user-settings" }))
      .find((node) => node.type?.name === "NoiseSuppressionButton");
  };
  assert.equal(serverRender(false).props.status, "paused", "the server render assumes support");
});

// Added by a coverage audit.
// Value: protects=the noise suppression glyph draws a filled sparkle when on and a stroke over the same
// wave when off, and is hidden from screen readers; fails_when=the on/off branches swap, off loses its
// slash, or the glyph stops being aria-hidden; why_new=the button tests stub the glyph out; seam=none;
// no_claim=the exact drawing, its legibility at 16px, or the colour it inherits
test("noise suppression glyph: sparkle when on, slash when off, decorative", () => {
  const { NoiseSuppressionGlyph } = loadComponent("src/components/office/noise-suppression-glyph.tsx");
  const paths = (on) => {
    const svg = NoiseSuppressionGlyph({ on });
    assert.equal(svg.props["aria-hidden"], true, `${on}: decorative`);
    return nodes(svg).filter((node) => node.type === "path").map((node) => node.props);
  };
  const lit = paths(true);
  const off = paths(false);
  assert.equal(lit[0].d, off[0].d, "the same wave either way");
  assert.equal(lit.length, 2);
  assert.equal(off.length, 2);
  assert.equal(lit[1].fill, "currentColor", "on: a filled sparkle");
  assert.equal(off[1].fill, undefined, "off: a stroke, not a sparkle");
  assert.notEqual(lit[1].d, off[1].d, "on and off draw different marks");
});

// Value: protects=the floor's control bar keeps its mute button labels, puts the new mic menu in the
// microphone group, and leaves the camera's LiveKit device menu alone;
// fails_when=the swap touches the camera group, drops the mic menu, or renames the mute toggle;
// why_new=office-room.tsx has no rendered test of the control bar; seam=none;
// no_claim=runtime behaviour of the control bar (source check, like deafen.test.mjs)
test("control bar: mic group uses the new mic menu, camera keeps LiveKit's menu, mute labels unchanged", () => {
  const source = readFileSync(path.resolve("src/components/office/office-room.tsx"), "utf8");
  const group = (name) => {
    const start = source.indexOf(`data-call-control="${name}"`);
    assert.ok(start > 0, `${name} group exists`);
    return source.slice(start, source.indexOf("</div>\n        </div>", start));
  };
  const mic = group("microphone");
  assert.match(mic, /<MicMenu \/>/);
  assert.match(mic, /onLabel="Mute microphone"/);
  assert.match(mic, /offLabel="Unmute microphone"/);
  assert.doesNotMatch(source, /<MediaDeviceMenu kind="audioinput"/);
  // Found on phones: its menu button had no name, so a screen reader said only "button".
  assert.match(group("camera"), /<MediaDeviceMenu kind="videoinput" aria-label="Camera settings" \/>/);
});

// Added by a coverage audit.
// Value: protects=the door's word is said once on a surface: the glyph's own hover title is
// there by default (the floor and room list lean on it) and off when the word is beside it;
// fails_when=`titled` is ignored so a glyph beside its word still fires a second native tooltip
// under the real one, or the default flips and a bare glyph loses its only hover name;
// why_new=the prop was added with only a source check of one caller, and nothing renders DoorGlyph;
// seam=static markup of the real glyph; no_claim=how the browser draws a tooltip
test("door glyph: a hover title by default, none when the word is beside it", () => {
  const { DoorGlyph } = loadComponent("src/components/office/door-glyph.tsx", React, {}, {});
  for (const door of ["open", "ask", "closed"]) {
    const bare = renderToStaticMarkup(React.createElement(DoorGlyph, { door }));
    assert.ok(bare.includes(`title="${realDoorLook[door].label}"`), `a bare ${door} glyph names itself on hover: ${bare}`);
    const beside = renderToStaticMarkup(React.createElement(DoorGlyph, { door, titled: false }));
    assert.ok(!beside.includes("title="), `a ${door} glyph beside its word has no title: ${beside}`);
    assert.match(beside, /aria-hidden/, "and is still decorative");
  }
});

// Value: protects=each pill of the door control names its door once (the button's own title and
// label) and its glyph stays silent; fails_when=the control stops passing `titled={false}`, so the
// glyph's title fires a second tooltip inside the button that already has one;
// why_new=the control test stubs the glyph out to null, so it cannot see what the control asks of it;
// seam=real control, glyph stubbed to record its props; no_claim=the glyph's own markup (door glyph test)
test("door control: the glyph inside each pill does not repeat the word as a title", () => {
  const asked = [];
  const stubs = {
    "@/actions/offices": { setDoorState: async () => ({ success: true }) },
    "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: (props) => { asked.push(props); return null; } },
  };
  const { DoorControl } = loadComponent("src/components/office/door-control.tsx", React, {}, stubs);
  const control = renderToStaticMarkup(React.createElement(DoorControl, { officeId: "o1", doorState: "open" }));
  assert.deepEqual(asked.map((props) => props.door), ["open", "ask", "closed"]);
  assert.ok(asked.every((props) => props.titled === false), "every glyph is told not to carry a title");
  // No native tooltip anywhere on this control. Every pill renders its own word
  // — the chosen one outright, a collapsed one slid out on hover and on keyboard
  // focus — so a `title` would repeat the label that just appeared under it.
  assert.ok(!control.includes("title="), "no pill carries a title");
  for (const door of ["open", "ask", "closed"]) {
    assert.match(control, new RegExp(`aria-label="${realDoorLook[door].label}"`), `${door} is named for assistive tech`);
    assert.ok(control.includes(`>${realDoorLook[door].label}</span>`), `${door} renders its word`);
  }
  // The collapsed pills reveal theirs rather than carrying it visibly.
  const collapsed = control.match(/<span[^>]*>(?:Knock first)<\/span>/)[0];
  assert.match(collapsed, /group-hover\/door:opacity-100/, "hover reveals it");
  assert.match(collapsed, /group-focus-visible\/door:opacity-100/, "so does keyboard focus");
});

// Value: protects=the workspace meta line keeps each fact whole (so a narrow rail wraps between
// "3 members" and "1 in a room" and never inside one), says "1 member" in the singular, and shows
// the in-a-room fact only while somebody is in a room; fails_when=a fact loses its whitespace-nowrap
// span, the row stops wrapping, the middle dot comes back, or the in-a-room fact shows at zero;
// why_new=no test read the meta line at all; seam=real sidebar with its hooks stubbed;
// no_claim=where the browser actually breaks the line (no layout engine here)
test("sidebar meta line: each fact is one unbreakable chunk, the dot is gone, the room count is conditional", () => {
  const render = (memberCount, inRoom) => {
    const stubs = {
      ...liveUi,
      "next/navigation": { usePathname: () => "/w/office/o3" },
      "@/components/ui/tooltip": { Tooltip: element("span"), TooltipTrigger: ({ children }) => children, TooltipContent: () => null },
      "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
      "./office-settings-dialog": { OfficeSettingsDialog: ({ children }) => children },
      "./invite-dialog": { InviteDialog: () => null },
      "./voice-panel": { VoicePanel: () => null },
      "./use-room-participants": occupancyStub({ useRoomParticipants: () => (inRoom ? { "room-o3": [{ identity: "peer", name: "Peer", isMicOn: false }] } : {}) }),
      "./voice-panel-context": { useVoicePanel: () => ({ state: { connected: false } }) },
      "./use-office-doors": { useOfficeDoors: () => ({}) },
      "@/components/chat/user-profile-popup": { UserProfilePopup: ({ children }) => children },
      "@/components/chat/chat-panel": { TypingDots: () => null, useChatPanel: () => ({ typistsFor: () => [], navigationError: null, open: false }) },
      "@/components/layout/nav-drawer": { useDrawerHidden: () => false },
      "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", reportInCall: () => {} }) },
    };
    const { OfficesSidebar } = loadComponent("src/components/office/offices-sidebar.tsx", { ...React, useEffect: (fn) => { fn(); }, useState: (v) => [v, () => {}] }, {}, stubs);
    const html = renderToStaticMarkup(OfficesSidebar({
      workspace: { id: "w", slug: "w", name: "Work", role: "owner", memberCount, inviteCode: "x" },
      offices, isOwner: true, currentUserId: "me", userName: "Me", userEmail: "me@example.com", userAvatarUrl: null,
    }));
    const meta = html.match(/<p class="[^"]*\bflex-wrap\b[^"]*"[^>]*>(?:(?!<\/p>).)*<\/p>/s);
    assert.ok(meta, "the meta line is a wrapping row");
    return meta[0];
  };
  const busy = render(3, true);
  assert.match(busy, /<span class="whitespace-nowrap">3 members<\/span>/, "the member count is one chunk");
  assert.match(busy, /<span class="[^"]*whitespace-nowrap[^"]*">1 in a room<\/span>/, "so is the room count");
  assert.ok(!busy.includes("·"), "no dot left to dangle at a line end");
  const quiet = render(1, false);
  assert.match(quiet, /<span class="whitespace-nowrap">1 member<\/span>/, "singular for one");
  assert.ok(!quiet.includes("in a room"), "nobody in a room, nothing said about rooms");
});

// The room header, rendered. It used to live inside office-room.tsx, which is
// welded to the call's runtime hooks, so its tests grepped the source instead —
// and one of them passed against source where the fix it guarded was commented
// out. RoomHeader is a pure function of already-computed values, so the suite
// renders it like any other component.
/**
 * Source with `//` comments stripped. A plain grep over source passes against the
 * very line someone commented out — that is exactly how the header's old dismiss
 * test came to guard nothing — so any assertion about what the code *does* reads
 * this instead of the raw file.
 */
function activeSource(relativePath) {
  return readFileSync(path.resolve(relativePath), "utf8")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
}

const bare = ({ children }) => React.createElement(React.Fragment, null, children);
function renderHeader(props = {}) {
  const { RoomHeader, InvitePreviewHeader } = loadComponent("src/components/office/room-header.tsx", React, {}, {
    "./door-glyph": {
      DOOR_LOOK: realDoorLook,
    },
    // The real words, so "yours" vs "just you here" is not a stub's.
    "./room-headcount": loadComponent("src/components/office/room-headcount.ts"),
    "@/components/presence/presence-avatar": { PresenceAvatar: ({ name, seed, avatarUrl }) => React.createElement("i", { "data-logo": name, "data-seed": seed, "data-photo": avatarUrl }) },
    "@/components/ui/popover": { Popover: bare, PopoverTrigger: bare, PopoverContent: ({ children }) => React.createElement("div", { "data-popover": "" }, children) },
  });
  const html = renderToStaticMarkup(React.createElement(props.previewState ? InvitePreviewHeader : RoomHeader, {
    logo: { name: "Alex", seed: "u1", avatarUrl: null }, officeName: "Alex’s Office", officeDescription: null, participantCount: 1, ...props,
  }));
  return { html };
}

/** The room's toolbar, with its tooltips written out and its dialogs reduced to their triggers. */
function renderToolbar(props = {}, stubs = {}) {
  const passThrough = ({ children }) => React.createElement(React.Fragment, null, children);
  const tooltip = { Tooltip: passThrough, TooltipTrigger: passThrough, TooltipContent: ({ children }) => React.createElement("span", { "data-tooltip": "" }, children) };
  const { RoomToolbar } = loadComponent("src/components/office/room-toolbar.tsx", React, {}, {
    "./toolbar-button": loadComponent("src/components/office/toolbar-button.tsx", React, {}, { "@/components/ui/tooltip": tooltip }),
    "./door-menu": { DoorMenu: ({ door }) => React.createElement("button", { "data-door-menu": door.shown }) },
    "./door-control": { useDoor: (officeId, doorState) => ({ shown: doorState, pending: false, error: props.doorError ?? null, choose() {} }) },
    "./invite-member-to-room-dialog": { InviteMemberToRoomDialog: passThrough },
    "./office-settings-dialog": { OfficeSettingsDialog: passThrough },
    ...stubs,
  });
  return renderToStaticMarkup(React.createElement(RoomToolbar, {
    officeName: "Alex’s Office", officeId: "o1", workspaceId: "w1", workspaceSlug: "dev",
    officeUnread: 0, handError: null, handsLine: null, chatOpenHere: false, onOpenChat() {},
    folds: false, unfolded: false, onUnfold() {}, ...props,
  }));
}

// Value: protects=every room action is in one toolbar, an icon whose name is a tooltip and a label, and only the ones
// this person may use; fails_when=an action goes missing or back to a band of its own, an icon loses its name, or
// someone else's door or settings are offered; seam=static markup, dialogs stubbed; no_claim=who is allowed (page test)
test("room toolbar: each action is an icon named on hover, and only yours are there", () => {
  const all = renderToolbar({ liveOwnDoor: "closed", onWallpaper() {}, roomSetup: { office: {}, canDelete: false } });
  assert.match(all, /data-door-menu="closed"/, "your door");
  for (const name of ["Ask someone in", "Chat", "Change wallpaper", "Room settings"]) {
    assert.match(all, new RegExp(`<button[^>]*aria-label="${name}"[^>]*><svg`), `${name} is an icon`);
    assert.ok(all.includes(`<span data-tooltip="">${name}</span>`), `${name} is said on hover`);
    assert.ok(!all.includes(`title="${name}"`), "and not by a second, native tooltip");
  }
  // The two bars stay apart: the call's own buttons are in the bar below, whatever is added here.
  assert.ok(!/icrophone|amera|Leave|data-office-controls/.test(all), "nothing of the call's is in it");
  const bar = activeSource("src/components/office/office-room.tsx").split("data-office-controls")[1];
  for (const control of ["microphone", "camera", "leave"]) assert.ok(bar.includes(`data-call-control="${control}"`), `${control} is in the call bar`);
  assert.ok(!bar.includes("<RoomToolbar"));
  const guest = renderToolbar();
  for (const absent of ["data-door-menu", "Change wallpaper", "Room settings"]) assert.ok(!guest.includes(absent), `no ${absent} for a guest`);
  assert.match(guest, /aria-label="Ask someone in"/);
});

test("room toolbar: recording sits between chat and radio, with space for a visible stop button when folded", () => {
  const html = renderToolbar({ folds: true, recordingLauncherRef() {}, radioLauncherRef() {} });
  const slot = html.match(/<span[^>]*data-recording-launcher[^>]*>/)?.[0];
  assert.ok(slot, "the room toolbar has a recording launcher");
  assert.ok(html.indexOf(slot) > html.indexOf("data-chat-office"));
  assert.ok(!slot.includes("group-data-[folded]/toolbar:hidden"), "Stop stays visible");
  assert.ok(!renderToolbar().includes("data-recording-launcher"), "absent outside the pilot workspace");
});

// Value: protects=on a phone the room's name keeps its place: the toolbar shrinks to the chat and can be opened again;
// fails_when=a folded toolbar hides the chat or has no way back;
// seam=static markup, folding is a class; no_claim=where it stands (browser)
test("room toolbar: it folds where there is no width for it", () => {
  const FOLDS = "group-data-[folded]/toolbar:hidden";
  const shown = (html, name) => !html.includes("data-folded") || !html.match(new RegExp(`<button[^>]*aria-label="${name}[^>]*>`))[0].includes(FOLDS);
  const open = renderToolbar();
  assert.ok(!open.includes("data-folded") && !open.includes("Show room controls"));
  assert.ok(shown(open, "Ask someone in"));
  const folded = renderToolbar({ folds: true });
  assert.match(folded, /data-folded/);
  assert.ok(!shown(folded, "Ask someone in"));
  assert.ok(shown(folded, "Chat"), "a message can still be read");
  assert.match(folded, /aria-label="Show room controls"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*aria-label="Show room controls"/);
  const again = renderToolbar({ folds: true, unfolded: true });
  assert.ok(!again.includes("data-folded") && shown(again, "Ask someone in"));
  assert.match(again, /aria-label="Hide room controls"/);
});

// Value: protects=the room's own line at the top: its picture and name first, the toolbar after them, and what was
// written about the room behind the name; fails_when=the logo or name goes missing, the toolbar leaves the header, or
// the description takes a line of its own; seam=static markup; no_claim=height and sides (browser)
test("room header: logo and name, then the toolbar", () => {
  const { html } = renderHeader({ logo: { name: "Alex", seed: "u1", avatarUrl: "/alex.png" }, liveDoor: "ask", participantCount: 3, children: React.createElement("b", { "data-tools": "" }) });
  assert.match(html, /^<header.*data-logo="Alex" data-seed="u1" data-photo="\/alex\.png".*<h2[^>]*data-room-name[^>]*tabindex="-1".*Alex’s Office.*3 here.*Knock first.*data-tools.*<\/header>$/s);
  assert.match(html, /<header[^>]*class="[^"]*\bsticky\b/, "it stays when a tall room scrolls");
  const described = renderHeader({ officeDescription: "Standup at 10:00\nQuiet after 14:00" }).html;
  assert.match(described, /<h2[^>]*data-room-name[^>]*><button/, "the name opens what was written about the room");
  assert.match(described, /data-popover="">.*Standup at 10:00\nQuiet after 14:00/s);
});

// Value: protects=a raised hand, a failed one and a door that would not change are said over the stage and take no room
// from it; fails_when=they move the video or the live region is only mounted with its first message;
// seam=static markup; no_claim=the two-minute lowering (use-raised-hand)
test("room toolbar: hands and errors stand under the buttons", () => {
  const idle = renderToolbar();
  assert.match(idle, /<p role="status" aria-live="polite" class="[^"]*empty:hidden[^"]*"><\/p>/);
  const up = renderToolbar({ handsLine: "Sam raised a hand" });
  assert.ok(up.indexOf("data-room-notices") > up.lastIndexOf("</button>"), "under the toolbar");
  assert.match(up, /data-room-notices[^>]*class="[^"]*\babsolute\b/);
  const both = renderToolbar({ handsLine: "Sam raised a hand", handError: "Try again." });
  assert.match(both, /role="alert"[^>]*>Try again\.</);
  assert.ok(!both.includes("Sam raised a hand"), "the error takes the hands line's place");
  assert.match(renderToolbar({ liveOwnDoor: "open", doorError: "Could not change your door" }), /role="alert"[^>]*>Could not change your door</);
});

// Value: protects=the room's buttons are always there to press; fails_when=they fade while nobody moves, or fold because
// somebody shares a screen; seam=source, since office-room.tsx cannot be rendered; no_claim=pixels (browser)
test("room toolbar: it neither fades nor folds for a shared screen", () => {
  assert.doesNotMatch(renderToolbar(), /opacity-0/);
  const room = activeSource("src/components/office/office-room.tsx");
  assert.equal(room.match(/useControlsIdle\(/g).length, 1, "only the call bar fades");
  assert.doesNotMatch(room.match(/const folds = .*/)[0], /stageLayout/);
});

// Value: protects=the door is changed from the toolbar, each choice saying what it means, and the button says which it
// is now; fails_when=a door has no explanation, the words drift from DOOR_LOOK, or choosing does nothing;
// seam=menu parts stubbed to plain elements; no_claim=Radix's keyboard handling
test("door menu: three doors, what each means, and the button names yours", () => {
  const chosen = [];
  const plain = (tag) => function Plain({ children, ...props }) { return React.createElement(tag, { "data-value": props.value, "data-tip": props.label, onSelect: props.onSelect }, children); };
  const { DoorMenu } = loadComponent("src/components/office/door-menu.tsx", React, {}, {
    "@/components/ui/dropdown-menu": { DropdownMenu: plain("div"), DropdownMenuTrigger: plain("div"), DropdownMenuContent: plain("div"),
      DropdownMenuLabel: plain("div"), DropdownMenuRadioGroup: plain("div"), DropdownMenuRadioItem: plain("li") },
    "./toolbar-button": { ToolbarButton: plain("button") },
    "./door-control": { DOORS: ["open", "ask", "closed"] },
    "./door-glyph": { DOOR_LOOK: realDoorLook, DoorGlyph: () => null },
  });
  const tree = DoorMenu({ door: { shown: "closed", pending: false, error: null, choose: (door) => chosen.push(door) } });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /data-tip="Your door: Shut"/);
  for (const [door, words] of [["open", "Anyone can walk in"], ["ask", "You hear a knock"], ["closed", "Nobody can walk in or knock"]]) {
    assert.match(html, new RegExp(`data-value="${door}".*${realDoorLook[door].label}.*${words}`, "s"));
  }
  assert.doesNotMatch(readFileSync(path.resolve("src/components/office/door-menu.tsx"), "utf8"), /"(Shut|Knock first|Come in anytime)"/, "no second copy of the door words");
  nodes(tree).find((node) => node.props.value === "ask").props.onSelect();
  assert.deepEqual(chosen, ["ask"]);
});

// Value: protects=the name is never squeezed out by the buttons, and a wide room never hides one;
// fails_when=a phone shows a row of buttons and no name, or a normal window folds; seam=none; no_claim=that it fits (browser)
test("room toolbar: whether it folds depends on the room's width and its buttons", () => {
  const { toolbarFolds } = loadComponent("src/components/office/use-toolbar-folds.ts", React, {}, {});
  assert.equal(toolbarFolds(1100, 6), false);
  assert.equal(toolbarFolds(375, 3), false, "a visitor's three buttons fit a phone");
  assert.equal(toolbarFolds(432, 6), false, "all six fit between the sidebars of a 768px tablet");
  assert.equal(toolbarFolds(375, 6), true);
  assert.equal(toolbarFolds(320, 4), true);
});

// Value: protects=the door is named in visible words in somebody else's room, in the
// annotation voice and the door's own hue, and is NOT said twice in your own office
// where the control already names it; fails_when=the word goes back to a title/sr-only
// pair that touch and the keyboard never reach, the hue is dropped so state is text
// alone, or both the word and the control name the door in one band;
// why_new=the header had only source-grep tests, one of which was vacuous; seam=none;
// no_claim=visual layout and contrast (measured in the browser, not here)
test("room header: somebody else's door is a word on the page; your own is said once", () => {
  const other = renderHeader({ liveDoor: "ask" });
  assert.match(other.html, />Knock first</, "the door is named in visible text");
  const wordClasses = other.html.match(/class="([^"]*)"[^>]*>Knock first</)[1].split(/\s+/);
  for (const needed of ["annot", "font-normal", "text-ask"]) {
    assert.ok(wordClasses.includes(needed), `the door word is ${needed} (got: ${wordClasses.join(" ")})`);
  }
  assert.ok(!other.html.includes("sr-only"), "and not duplicated into a screen-reader-only span");

  const mine = renderHeader({ liveDoor: "closed", liveOwnDoor: "closed" });
  assert.match(mine.html, /<span class="sr-only">, shut<\/span>/, "your own door is named for screen readers");
  assert.ok(!/>Shut</.test(mine.html), "but not a second visible word beside the control");

  const shared = renderHeader({});
  for (const word of Object.values(realDoorLook).map((d) => d.label)) {
    assert.ok(!shared.html.includes(word), `a shared room has no door, so nothing says "${word}"`);
  }
  assert.ok(!shared.html.includes("sr-only"), "and nothing claims one to a screen reader either");
});

// Value: protects=the room you are standing in can tell you a message arrived, capped at
// 99+, and names the chat panel only while that panel is open for this room;
// fails_when=the badge is gated back on the panel being open (it could then never fire),
// the cap is dropped, or aria-controls points at a panel that is not in the page;
// why_new=the badge was structurally unable to fire before this change; seam=none;
// no_claim=the polling itself, covered by use-office-unread's single-feed behaviour
test("room toolbar: the chat badge shows this room's unread, and aria-controls follows the panel", () => {
  assert.ok(!/>0<\/span>/.test(renderToolbar({ officeUnread: 0 })), "nothing to say, no badge");
  assert.match(renderToolbar({ officeUnread: 3 }), />3<\/span>/, "three waiting");
  assert.match(renderToolbar({ officeUnread: 250 }), />99\+<\/span>/, "capped");
  const closed = renderToolbar({ officeUnread: 3, chatOpenHere: false });
  assert.match(closed, /aria-label="Chat, 3 unread"/, "and a screen reader hears it");
  assert.ok(!closed.includes('aria-controls'), "the panel is not in the page, so nothing names it");
  assert.match(renderToolbar({ chatOpenHere: true }), /aria-controls="huddlecafe-chat-panel"/, "open: named");
  // Not while you are reading it: the count covers every unread in the room, but
  // only what reaches the viewport is marked read, so an open and caught-up
  // thread would otherwise sit under a number with no action behind it.
  assert.ok(!/>3<\/span>/.test(renderToolbar({ officeUnread: 3, chatOpenHere: true })),
    "no badge on the button that opens the panel already open on this room");
  // The render above proves the badge draws what it is handed; this proves the room
  // hands it the right number. Without it, rewiring the prop back to the panel's own
  // `officeUnread` — the count that could never fire — would pass every assertion.
  const room = activeSource("src/components/office/office-room.tsx");
  assert.match(room, /useOfficeUnread\(workspaceId\)\[officeId\] \?\? 0/, "the room polls its own unread");
  assert.doesNotMatch(room, /chat\.officeUnread/, "never the chat panel's, which it zeroes unless open");
  // And that the number actually reaches the header. Asserting only that the hook
  // is called left `officeUnread={0}` passing the whole suite — the very bug this
  // branch exists to fix, reinstated, with 550 tests green.
  assert.match(room, /officeUnread=\{officeUnread\}/, "and hands it to the toolbar");
});

// Value: protects=the header's description — on the title row, one line, in your own
// room as well as anyone else's (an admin may have written it), and a button only when
// there is more to open; fails_when=it goes back to its own clamped row under the name,
// the tenant is cut off from an instruction left on their own room, a description that
// fits is announced as a collapsed control that does nothing, or the clipped remainder
// is left to a hover-only title; why_new=the header stacked three rows beside one row of
// controls, and a short description was a dead button; seam=static markup, where no
// ResizeObserver runs, is the unclipped render; no_claim=the overflow measurement itself
// (it needs layout, so it is checked in the browser)
test("invite preview header: the description shares the title row and is a button only when cut off", () => {
  const long = "x".repeat(400);
  const visitor = renderHeader({ officeDescription: long, liveDoor: "open", previewState: "ready" });
  assert.ok(visitor.html.includes(long), "the description is the text you wrote");
  const tag = visitor.html.match(/<(\w+)[^>]*data-office-description[^>]*>/);
  assert.equal(tag[1], "span", "unmeasured (or fitting), it is text, not a control");
  assert.match(tag[0], /truncate/, "held to one line");
  assert.ok(!/line-clamp-2/.test(visitor.html), "the two-line row it used to take is gone");
  assert.ok(!visitor.html.includes(`title="${long}"`), "no hover-only fallback standing in for the toggle");
  // One row: the name, the headcount and the description are siblings in the
  // same wrapping row, not paragraphs stacked under the h2.
  const row = visitor.html.match(/<div class="([^"]*)"><h1/);
  assert.ok(row, "the h1 opens a row of its own");
  for (const needed of ["flex", "flex-wrap", "items-center"]) {
    assert.ok(row[1].split(/\s+/).includes(needed), `the title row is ${needed}`);
  }
  // The band wraps on its own width, not the window's.
  const header = visitor.html.match(/<header[^>]*data-office-header[^>]*class="([^"]*)"/)[1].split(/\s+/);
  assert.ok(header.includes("flex-wrap") && !header.some((c) => c.startsWith("sm:flex-")),
    `the header wraps by its own width (got: ${header.join(" ")})`);
  // In the room itself it is behind the name, in your own room too: `updateOffice` takes anyone's
  // description, so it may be an instruction an admin left for the tenant, not a note they wrote.
  const owner = renderHeader({ officeDescription: long, liveDoor: "open", liveOwnDoor: "open" });
  assert.ok(owner.html.includes(long), "a description on your own room is not hidden from you");

  // Line breaks are flattened by the single line, so a multi-line description is
  // the toggle even when its words fit: rendered, a real button with its state,
  // so Enter and Space reach the layout it was written in. Being cut off by
  // width (measured after layout) takes the same branch.
  const lines = renderHeader({ officeDescription: "Standup at 10:00\nQuiet after 14:00", previewState: "ready" }).html;
  const toggle = lines.match(/<(\w+)[^>]*data-office-description[^>]*>/);
  assert.equal(toggle[1], "button", "a description with line breaks can be opened");
  assert.match(toggle[0], /type="button"/, "as a real button, so Enter and Space reach it");
  assert.match(toggle[0], /aria-expanded="false"/, "that says it is closed");
  assert.match(toggle[0], /truncate/, "and still holds one line until opened");
  const source = activeSource("src/components/office/room-header.tsx");
  assert.match(source, /if \(!clipped && !open && !text\.includes\("\\n"\)\)/, "plain text only while nothing is cut off");
});

// Value: protects=the headcount is told whose room this is, so your own office reads
// "yours" and not the absence report "just you here"; fails_when=isOwnOffice stops being
// passed and every tenant's own room reports itself as a shortfall;
// why_new=the wiring had only a source-regex test; seam=none; no_claim=none
test("room header: your own office is named, not counted", () => {
  assert.match(renderHeader({ liveDoor: "open", liveOwnDoor: "open" }).html, />yours</, "your room is yours");
  assert.match(renderHeader({ liveDoor: "open" }).html, />just you here</, "somebody else's counts you");
});

test('room settings freezes raw nullable field baselines on first edit', async()=>{
 const room={id:'o1',name:'Daniel',description:null,placeWord:null,ownerId:'u1',ownerName:'Daniel',descriptionRevision:0};
 const s=settings(room);
 s.view().description.props.onChange({target:{value:'My draft'}});
 s.setProps({office:{...room,description:'Someone else',descriptionRevision:1}});
 await s.submit();
 assert.deepEqual(s.updates[0][1].baselines,{description:{value:null,revision:0}});
});


test("a saved catalog selection round-trips Add, Remove and revert without server metadata", async () => {
  const catalog=loadComponent("src/lib/room-extensions/catalog.ts");
  const saved={extensionId:"romeo",configVersion:1,config:{},displayName:"Romeo",revision:0,instanceRevision:1,available:true};
  const snapshot={fields:{name:"Room",description:null,placeWord:null},revisions:{name:0,description:0,placeWord:0},extensionsRevision:1,selections:[saved],catalog:catalog.ROOM_EXTENSION_CATALOG,availability:"ready"};
  const s=settings({id:"room",name:"Room",description:null,placeWord:null},undefined,undefined,{snapshot});
  s.view().buttons.find(b=>text(b)==="Choose extensions").props.onClick();
  const edit=label=>{const c=s.view().catalog;nodes(c.type(c.props)).find(n=>n.props["aria-label"]===label).props.onClick();};
  edit("Add Potted plant"); await s.submit();
  assert.deepEqual(s.updates[0][1].extensions.selections,[{extensionId:"romeo",configVersion:1,config:{}},{extensionId:"plant",configVersion:1,config:{}}]);
  edit("Remove Potted plant"); assert.equal(s.view().save.props.disabled,true,"reverting to saved selections is clean");
  edit("Add Field mouse"); edit("Remove Romeo"); await s.submit();
  assert.deepEqual(s.updates[1][1].extensions.selections,[{extensionId:"mouse",configVersion:1,config:{}}]);
});

test("mobile hides the chooser while ordinary settings save without touching selections", async () => {
  const s=settings(offices[0],{success:true},{success:true},{desktop:false});
  assert.equal(s.view().buttons.some(n=>text(n)==="Choose extensions"),false);
  assert.equal(s.view().catalog,undefined);
  assert.match(text(s.view().form), /Extensions/);
  assert.match(text(s.view().form), /widen your window/i, "explain why customization is unavailable rather than making it disappear");
  s.view().description.props.onChange({target:{value:"A mobile edit"}});
  await s.submit();
  assert.equal(s.updates.length,1);
  assert.equal(s.updates[0][1].description,"A mobile edit");
  assert.equal("extensions" in s.updates[0][1],false);
});

test("narrowing a settings draft hides its preview and prevents hidden selection writes", async () => {
  const catalog=loadComponent("src/lib/room-extensions/catalog.ts");
  const options={desktop:true,snapshot:{fields:{name:"Room",description:null,placeWord:null},revisions:{name:0,description:0,placeWord:0},extensionsRevision:0,selections:[],catalog:catalog.ROOM_EXTENSION_CATALOG,availability:"ready"}};
  const s=settings(offices[0],{success:true},{success:true},options);
  s.view().buttons.find(n=>text(n)==="Choose extensions").props.onClick();
  const c=s.view().catalog;
  nodes(c.type(c.props)).find(n=>n.props["aria-label"]==="Add Romeo").props.onClick();
  options.desktop=false;
  s.view(); // render-phase catalog close settles on the next render
  assert.equal(s.view().catalog,undefined);
  assert.equal(s.view().save.props.disabled,true);
  await s.submit();
  assert.equal(s.updates.length,0);
  options.desktop=true;
  assert.equal(s.view().save.props.disabled,false);
  await s.submit();
  assert.deepEqual(s.updates[0][1].extensions.selections,[{extensionId:"romeo",configVersion:1,config:{}}]);
});

test("mobile boundary skips the feed hook and child rendering", () => {
  let desktop=false,reads=0;
  const {RoomExtras}=loadComponent("src/components/office/extensions/room-extras.tsx",React,{}, {
    "./use-desktop":{useDesktopRoomExtras:()=>desktop},
    "./provider":{useRoomExtensions:()=>{reads++;return {data:null,status:"loading"}}},
    "./restore-focus":{restoreRoomFocus(){}},
    "./scene":{ExtensionScene:()=>{throw Error("runtime should not mount")}},
    "./stopwatch":{ExtensionStopwatch:()=>{throw Error("stopwatch should not mount")}},
    "@/components/layout/compact-room-navigation":{setCompactRoomNavigation(){}},
    "next/navigation":{useSearchParams:()=>new URLSearchParams()},
  });
  const render=()=>renderToStaticMarkup(React.createElement(RoomExtras,{officeId:"o1",screenShareCount:0}));
  assert.equal(render(),"");assert.equal(reads,0);
  desktop=true;assert.equal(render(),"");assert.equal(reads,1);
  desktop=false;assert.equal(render(),"");assert.equal(reads,1);
});

test("a narrow window can discard its hidden selection draft and save ordinary edits", async () => {
  const catalog=loadComponent("src/lib/room-extensions/catalog.ts");
  const options={desktop:true,snapshot:{fields:{name:"Room",description:null,placeWord:null},revisions:{name:0,description:0,placeWord:0},extensionsRevision:0,selections:[],catalog:catalog.ROOM_EXTENSION_CATALOG,availability:"ready"}};
  const s=settings(offices[0],{success:true},{success:true},options);
  s.view().description.props.onChange({target:{value:"Keep this description"}});
  s.view().buttons.find(n=>text(n)==="Choose extensions").props.onClick();
  const c=s.view().catalog;
  nodes(c.type(c.props)).find(n=>n.props["aria-label"]==="Add Romeo").props.onClick();
  options.desktop=false;s.view();
  s.view().buttons.find(n=>text(n)==="Discard extension changes").props.onClick();
  assert.equal(s.view().save.props.disabled,false);
  await s.submit();
  assert.equal(s.updates[0][1].description,"Keep this description");
  assert.equal("extensions" in s.updates[0][1],false);
});

test("a narrow conflict view cannot rebase unseen extension choices", async () => {
  const catalog=loadComponent("src/lib/room-extensions/catalog.ts");
  const snapshot={fields:{name:"Room",description:null,placeWord:null},revisions:{name:0,description:0,placeWord:0},extensionsRevision:0,selections:[],catalog:catalog.ROOM_EXTENSION_CATALOG,availability:"ready"};
  const current={...snapshot,extensionsRevision:2,selections:[{extensionId:"mouse",configVersion:1,config:{},displayName:"Field mouse"}]};
  const options={desktop:true,snapshot};
  const s=settings(offices[0],{success:false,code:"conflict",error:"Changed",current},{success:true},options);
  s.view().buttons.find(n=>text(n)==="Choose extensions").props.onClick();
  const c=s.view().catalog;
  nodes(c.type(c.props)).find(n=>n.props["aria-label"]==="Add Romeo").props.onClick();
  await s.submit();assert.equal(s.updates[0][1].extensions.expectedExtensionsRevision,0);
  options.desktop=false;s.view();
  const hiddenReapply=s.view().buttons.find(n=>text(n)==="Reapply my changes");
  assert.equal(hiddenReapply.props.disabled,true);
  hiddenReapply.props.onClick(); // handler also refuses a synthetic/Enter submission
  options.desktop=true;
  assert.equal(s.view().save.props.disabled,true,"comparison must still be reviewed on desktop");
  await s.submit();assert.equal(s.updates.length,1);
  s.view().buttons.find(n=>text(n)==="Reapply my changes").props.onClick();
  await s.submit();assert.equal(s.updates[1][1].extensions.expectedExtensionsRevision,2);
});

test("a narrow unknown-outcome draft can discard extensions after a fresh comparison and retain ordinary edits", async () => {
  const catalog=loadComponent("src/lib/room-extensions/catalog.ts");
  const snapshot={fields:{name:"Room",description:null,placeWord:null},revisions:{name:0,description:0,placeWord:0},extensionsRevision:0,selections:[],catalog:catalog.ROOM_EXTENSION_CATALOG,availability:"ready"};
  let checked={status:"stale",data:null},attempts=0;
  const options={desktop:true,snapshot,feed:{reconcile:async()=>checked,refresh:async()=>checked}};
  const s=settings(offices[0],()=>{if(++attempts===1)throw Error("reply lost");return {success:true}},undefined,options);
  s.view().description.props.onChange({target:{value:"Keep this description"}});
  s.view().buttons.find(n=>text(n)==="Choose extensions").props.onClick();
  const c=s.view().catalog;
  nodes(c.type(c.props)).find(n=>n.props["aria-label"]==="Add Romeo").props.onClick();
  await s.submit();
  options.desktop=false;s.view();
  assert.equal(s.view().buttons.find(n=>text(n)==="Discard extension changes").props.disabled,true,"unresolved outcomes still require a read");
  checked={status:"fresh",data:snapshot};
  await s.view().buttons.find(n=>text(n)==="Check again").props.onClick();
  await new Promise(resolve=>setImmediate(resolve));
  const discard=s.view().buttons.find(n=>text(n)==="Discard extension changes");
  assert.equal(discard.props.disabled,false,"fresh comparison allows partial discard");
  discard.props.onClick();
  assert.equal(s.view().save.props.disabled,true,"ordinary fields still require deliberate review");
  s.view().buttons.find(n=>text(n)==="Reapply my changes").props.onClick();
  await s.submit();
  assert.equal(s.updates.length,2);
  assert.equal(s.updates[1][1].description,"Keep this description");
  assert.equal("extensions" in s.updates[1][1],false);
});

test("catalog failures keep ordinary settings and cancellation available with raw prop baselines", async () => {
  for(const status of ["loading","stale","incompatible"]) {
    const s=settings({id:"room",name:"Room",description:null,placeWord:null,descriptionRevision:4},undefined,undefined,{status});
    assert.equal(s.view().description.props.disabled,false);
    s.view().description.props.onChange({target:{value:"Hello"}});
    assert.equal(s.view().save.props.disabled,false);
    for(const label of ["Cancel","Delete Office"])assert.equal(s.view().buttons.find(b=>text(b)===label).props.disabled,false);
    await s.submit();assert.deepEqual(s.updates[0][1].baselines.description,{value:null,revision:4});
  }
});


test("an unknown save whose selections are present reconciles without issuing another write", async () => {
 const catalog=loadComponent("src/lib/room-extensions/catalog.ts");
 const entry=id=>({extensionId:id,configVersion:1,config:{},displayName:id,revision:0,instanceRevision:1,available:true});
 const snapshot={fields:{name:"Room",description:null,placeWord:null},revisions:{name:0,description:0,placeWord:0},extensionsRevision:1,selections:[entry("romeo")],catalog:catalog.ROOM_EXTENSION_CATALOG,availability:"ready"};
 const current={...snapshot,extensionsRevision:2,selections:[entry("romeo"),entry("plant")]};
 const s=settings({id:"room",name:"Room",description:null,placeWord:null},()=>{throw Error("reply lost")},undefined,{snapshot,feed:{reconcile:async()=>({status:"fresh",data:current})}});
 s.view().buttons.find(b=>text(b)==="Choose extensions").props.onClick();
 const c=s.view().catalog; nodes(c.type(c.props)).find(n=>n.props["aria-label"]==="Add Potted plant").props.onClick();
 await s.submit();assert.equal(s.updates.length,1);assert.equal(s.view().save.props.disabled,true);
 assert.match(s.view().alerts.join(" "),/changes are present/);
});

test("a preview stopwatch never dispatches a real room command", () => {
 let commands=0;
 const runtime=loadComponent("src/lib/room-extensions/stopwatch.ts");
 const p=mount(hooks=>loadComponent("src/components/office/extensions/stopwatch.tsx",hooks,{}, {
  "./restore-focus":{restoreRoomFocus(){}},"@/actions/room-extensions":{commandStopwatch(){commands++;throw Error("preview wrote")}},"@/lib/room-extensions/stopwatch":runtime,"@/lib/room-extensions/feed":{mutationDeadline:p=>p}
 }).ExtensionStopwatch,{preview:true});
 const press=label=>nodes(p.render()).find(n=>n.props.type==="button"&&text(n)===label).props.onClick();
 press("Start");press("Pause");press("Reset");assert.equal(commands,0);
});

test("reverting an ordinary draft lets subsequent saved values flow through", async () => {
 const office={id:'room',name:'Room',description:'Original',placeWord:null};
 const s=settings(office);
 s.view().description.props.onChange({target:{value:'Draft'}});
 s.view().description.props.onChange({target:{value:'Original'}});
 s.setProps({office:{...office,description:'Updated elsewhere',descriptionRevision:1}});
 assert.equal(s.view().description.props.value,'Updated elsewhere');
 assert.equal(s.view().save.props.disabled,true);
 s.view().description.props.onChange({target:{value:'New draft'}});await s.submit();
 assert.deepEqual(s.updates[0][1].baselines.description,{value:'Updated elsewhere',revision:1});
});

test("unknown outcome recognizes the server-cleaned name without another save", async () => {
 const current={fields:{name:'Dev Cave',description:null,placeWord:null},revisions:{name:1,description:0,placeWord:0},selections:[],extensionsRevision:0};
 const s=settings({id:'room',name:'Old Room',description:null,placeWord:null},()=>{throw Error('reply lost')},undefined,{feed:{reconcile:async()=>({status:'fresh',data:current})}});
 s.view().name.props.onChange({target:{value:'Dev  Cave'}});await s.submit();
 assert.match(s.view().alerts.join(' '),/changes are present/);assert.equal(s.updates.length,1);
});

test("growing out of compact navigation closes its open drawer", () => {
 let compact=true;
 const m=mount(hooks=>loadComponent('src/components/layout/nav-drawer.tsx',{...hooks,useCallback:fn=>fn,useSyncExternalStore:()=>false},{},{'next/navigation':{usePathname:()=>'/room'},'@/components/layout/compact-room-navigation':{useCompactRoomNavigation:()=>compact},'./compact-room-navigation':{useCompactRoomNavigation:()=>compact}}).NavDrawerProvider,{children:null});
 m.render().props.value.setOpen(true);assert.equal(m.render().props.value.open,true);
 compact=false;m.render();assert.equal(m.render().props.value.open,false);
});

// Added by a coverage audit.
// Value: protects=an uncertain stopwatch command cannot be repeated until a fresh read is explicitly accepted;
// fails_when=a lost reply unlocks controls or reconciliation automatically resends the command;
// why_new=existing tests exercise preview commands and the feed separately, not live timer recovery;
// seam=none;
// no_claim=real network delivery, React effects or server persistence; transport and feed are stubbed.
test("live stopwatch locks an unknown command until a fresh explicit check without resending", async () => {
  const calls = [];
  let reconciles = 0;
  let current = { status: "stale" };
  const snapshot = {
    officeId: "room", canControl: true, extensionsRevision: 7, serverNowMs: 1000,
    stopwatch: { accumulatedMs: 0, startedAtMs: null, revision: 3 },
  };
  const timer = mount(hooks => loadComponent("src/components/office/extensions/stopwatch.tsx", hooks, {}, {
    "./restore-focus": { restoreRoomFocus() {} },
    "@/actions/room-extensions": { commandStopwatch: async (...args) => { calls.push(args); throw Error("reply lost"); } },
    "@/lib/room-extensions/stopwatch": loadComponent("src/lib/room-extensions/stopwatch.ts"),
    "@/lib/room-extensions/feed": { mutationDeadline: p => p },
  }).ExtensionStopwatch, {
    snapshot, authority: 4,
    feed: { reconcile: async () => { reconciles++; return current; }, refresh: async () => current },
  });
  const button = label => nodes(timer.render()).find(n => n.props.type === "button" && text(n) === label);
  button("Start").props.onClick();
  await tick();
  assert.deepEqual(calls, [["room", { command: "start", expectedExtensionsRevision: 7, expectedStopwatchRevision: 3 }]]);
  assert.equal(reconciles, 1);
  assert.equal(button("Start").props.disabled, true);
  assert.equal(button("Reset").props.disabled, true);
  button("Start").props.onClick(); // Handler also refuses a synthetic press while locked.
  await tick();
  assert.equal(calls.length, 1);
  await button("Check again").props.onClick();
  assert.equal(button("Start").props.disabled, true, "a stale check cannot unlock an uncertain write");
  current = { status: "fresh", data: snapshot };
  await button("Check again").props.onClick();
  assert.equal(button("Start").props.disabled, false);
  assert.equal(calls.length, 1, "reviewing the current timer never resends the command");
});

// VALUE: ordinary room editing must keep separator keystrokes; exercises rendered handlers, not effects or browser caret behavior.
test("room settings preserve a space or newline while appending to saved text", async () => {
  const s = settings(offices[2]);
  s.view().name.props.onChange({target:{value:"Lobby "}});
  assert.equal(s.view().name.props.value,"Lobby ");
  s.view().name.props.onChange({target:{value:"Lobby Two"}});
  s.view().description.props.onChange({target:{value:"Hang out\n"}});
  assert.equal(s.view().description.props.value,"Hang out\n");
  s.view().description.props.onChange({target:{value:"Hang out\nTogether"}});
  await s.submit();
  assert.equal(s.updates[0][1].name,"Lobby Two");
  assert.equal(s.updates[0][1].description,"Hang out\nTogether");
});

test("whitespace drafts retain their original revision through concurrent edits", async () => {
  for (const field of ["name","description"]) {
    const snapshot={fields:{name:"Lobby",description:"Hello",placeWord:null},revisions:{name:0,description:0,placeWord:0},extensionsRevision:0,selections:[],catalog:[],availability:"empty"};
    const s=settings({...offices[2],description:"Hello"},undefined,undefined,{snapshot});
    const original=snapshot.fields[field];
    s.view()[field].props.onChange({target:{value:original+" "}});
    snapshot.fields[field]="Another editor";snapshot.revisions[field]=1;
    await s.submit();
    assert.deepEqual(s.updates[0][1].baselines[field],{value:original,revision:0},"a retained raw draft must reach the server as a conflict, not as an unbased edit");
    s.view()[field].props.onChange({target:{value:original+" continued"}});
    await s.submit();
    assert.deepEqual(s.updates[1][1].baselines[field],{value:original,revision:0},"continuing the draft must never adopt the competing revision");
  }
});

// Value: protects=an owner or admin moves someone by dragging their row onto
// a room, or from their profile's "Move to", and only into rooms that person
// could walk into themselves; members cannot drag anyone; fails_when=anyone
// can drag people, a knock-first or the person's current room takes the drop,
// or the popup offers rooms the server would refuse; why_new=admins move
// people between rooms (plan section 6, decision 4); seam=the sidebar called
// as a function with stubbed hooks; no_claim=the browser's drag events and
// the highlight while dragging (checked in the browser)
test("owners and admins drag someone onto a room they could walk into", () => {
  const jo = { identity: "u9", name: "Jo", isMicOn: false, isCameraOn: false, isScreenSharing: false, handRaisedAt: null, avatarUrl: null };
  const me = { ...jo, identity: "me", name: "Me" };
  const sam = { ...jo, identity: "s1", name: "Sam" };
  const moves = [];
  const sidebar = (role) => {
    const stubs = {
      ...liveUi,
      "next/navigation": { usePathname: () => "/w" },
      "@/components/ui/tooltip": { Tooltip: element("span"), TooltipTrigger: ({ children }) => children, TooltipContent: () => null },
      "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
      "./office-settings-dialog": { OfficeSettingsDialog: ({ children }) => children },
      "./invite-dialog": { InviteDialog: () => null },
      "./voice-panel": { VoicePanel: () => null },
      "./use-room-participants": occupancyStub({ useRoomParticipants: () => ({ "room-o1": [sam], "room-o2": [], "room-o3": [jo, me] }) }),
      "./voice-panel-context": { useVoicePanel: () => ({ state: { connected: false } }) },
      "./use-office-doors": { useOfficeDoors: () => ({}) },
      "@/components/chat/user-profile-popup": { UserProfilePopup: function UserProfilePopup({ children }) { return children; } },
      "@/components/chat/chat-panel": { TypingDots: () => null, useChatPanel: () => ({ typistsFor: () => [], navigationError: null, open: false }) },
      "@/components/layout/nav-drawer": { useDrawerHidden: () => false },
      "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", reportInCall: () => {} }) },
      "@/actions/offices": { moveMemberToOffice: async (userId, officeId) => { moves.push([userId, officeId]); return { success: true }; } },
    };
    const { OfficesSidebar } = loadComponent("src/components/office/offices-sidebar.tsx", { ...React, useEffect: (fn) => { fn(); }, useState: (v) => [v, () => {}] }, {}, stubs);
    const tree = OfficesSidebar({
      workspace: { id: "w", slug: "w", name: "Work", role, memberCount: 3, inviteCode: "x" },
      offices, isOwner: false, currentUserId: "me", userName: "Me", userAvatarUrl: null,
    });
    const all = nodes(tree);
    for (const button of all.filter((node) => node.type === "button" && node.props["aria-label"]?.startsWith("Settings for "))) {
      assert.ok(!button.props.className.split(/\s+/).includes("opacity-0"), "room customization must be discoverable without hovering");
    }
    return {
      row: (identity) => all.find((node) => node.props["data-person-row"] === identity),
      room: (id) => all.find((node) => node.props["data-office-drop"] === id),
      popup: (identity) => all.find((node) => node.type?.name === "UserProfilePopup" && node.props.user.id === identity),
    };
  };
  const dropJo = (room) => room.props.onDrop?.({
    preventDefault() {},
    dataTransfer: { getData: () => JSON.stringify({ userId: "u9", name: "Jo", fromOfficeId: "o3" }) },
  });

  const admin = sidebar("admin");
  assert.equal(admin.row("u9").props.draggable, true, "an admin can pick Jo up");
  assert.notEqual(admin.row("me").props.draggable, true, "but not themselves: they walk");
  // helpdesk-1968: the people listed under a room look like where a person
  // goes, so they are part of the room's drop target, not just its name.
  const o1 = admin.room("o1");
  assert.ok(nodes(o1).some((node) => node.props["data-office-row"] === "o1"), "the room's name row takes the drop");
  assert.ok(nodes(o1).some((node) => node.props["data-person-row"] === "s1"), "and so do the people listed under it");
  dropJo(o1);
  assert.deepEqual(moves, [["u9", "o1"]], "an open door takes Jo");
  dropJo(admin.room("o2"));
  dropJo(admin.room("o3"));
  assert.deepEqual(moves, [["u9", "o1"]], "a knock-first office and Jo's own room do not");

  assert.deepEqual(admin.popup("u9").props.moveTo.rooms, [{ id: "o1", title: "Daniel’s Den" }], "the popup offers the same rooms");
  admin.popup("u9").props.moveTo.onMove("o1");
  assert.deepEqual(moves.at(-1), ["u9", "o1"]);
  assert.equal(admin.popup("me").props.moveTo, undefined, "nothing to move yourself with");

  const member = sidebar("user");
  assert.notEqual(member.row("u9").props.draggable, true, "a member cannot drag people");
  assert.equal(member.room("o1").props.onDrop, undefined);
  assert.equal(member.popup("u9").props.moveTo, undefined);
});


test("room visibility is a draft saved with room settings", async () => {
  const s = settings(offices[0]);
  const control = () => nodes(s.view().form).find(n => n.type === "select" && n.props.name === "occupancyVisibility");
  assert.ok(control(), "room settings exposes visibility");
  assert.equal(control().props.value, "people");
  control().props.onChange({ target: { value: "count" } });
  assert.equal(s.updates.length, 0, "changing the choice waits for Save");
  await s.submit();
  assert.equal(s.updates[0][1].occupancyVisibility, "count");
  assert.deepEqual(s.updates[0][1].baselines.occupancyVisibility, {value:"people",revision:0});
});


test("room settings can be opened by a menu without mounting its dialog inside the menu", () => {
  const s=settings(offices[0]);
  s.setProps({renderTrigger:(open)=>React.createElement("button",{type:"button","data-customize-trigger":true,onClick:open},"Customize your room")});
  const trigger=s.view().buttons.find(n=>n.props["data-customize-trigger"]);
  assert.ok(trigger);
  assert.equal(s.view().open,false);
  trigger.props.onClick();
  assert.equal(s.view().open,true);
});

// Value: protects=closure removes walk-in/knock affordances while preserving room settings and history navigation;
// seam=real floor/card rendering, member state and occupancy edges; no_claim=provider enforcement (integration).
test('a closed workspace floor offers no walk-in or knock target',()=>{
 const stubs={...liveUi,'next/navigation':{useRouter:()=>({push(){}})},'@/components/workspace/workspace-state-store':{useWorkspaceState:()=>({status:'closed'})},'@/components/presence/presence-provider':{usePresence:()=>({statusOf:()=> 'online'})},'./use-room-participants':occupancyStub({useRoomParticipants:()=>({})}),'./use-office-doors':{useOfficeDoors:()=>({})},'./use-knock':{useKnock:()=>({state:{phase:'idle'},knock(){},withdraw(){}})},'./door-control':{DoorControl:()=>null},'./create-office-dialog':{CreateOfficeDialog:({children})=>children}};
 const {RoomDirectory}=loadComponent('src/components/office/room-directory.tsx',React,{},stubs);
 const html=renderToStaticMarkup(React.createElement(RoomDirectory,{workspaceId:'w',workspaceSlug:'w',workspaceName:'Work',offices,canManage:true,currentUserId:'me'}));
 assert.ok(!html.includes('aria-label="Go into'));assert.ok(!html.includes('aria-label="Knock to enter'));assert.ok(html.includes('Rooms closed'));
});

/** The floor, with who is around decided by `statuses` (null: the first poll has not answered). */
function floorWith(statuses, { rooms = {}, headcounts = {}, visibility = {}, list = offices, doors = {} } = {}) {
  const stubs = {
    ...liveUi,
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/components/presence/presence-provider": { usePresence: () => ({ loaded: statuses !== null, statusOf: (id) => statuses?.[id] ?? "offline" }) },
    "./use-room-participants": occupancyStub({ useRoomParticipants: () => rooms }, headcounts, [], visibility),
    "./use-office-doors": { useOfficeDoors: () => doors },
    "./use-knock": { useKnock: () => ({ state: { phase: "idle" }, knock() {}, withdraw() {} }) },
    "./door-control": { DoorControl: () => null },
    "./create-office-dialog": { CreateOfficeDialog: ({ children }) => children },
  };
  const { RoomDirectory } = loadComponent("src/components/office/room-directory.tsx", React, {}, stubs);
  const html = renderToStaticMarkup(React.createElement(RoomDirectory, {
    workspaceId: "w", workspaceSlug: "w", workspaceName: "Work", offices: list, canManage: false, currentUserId: "me",
  }));
  return { html, card: (title) => html.split("<li").slice(1).find((card) => card.includes(`>${title}<`)) };
}

// Value: protects=a knock is only promised to be heard when the person whose door it is can hear
// it, and a message is offered first when they cannot; fails_when=the card says "They'll hear your
// knock" of someone away or offline, or claims away before presence has answered;
// seam=stubbed presence; no_claim=opening the conversation
test("a knock-first room says when nobody would hear the knock, and offers a message instead", () => {
  const here = floorWith({ u2: "online" }).card(titles.o2);
  assert.match(here, /hear your knock/);
  assert.ok(!here.includes("data-message-instead"));
  for (const status of ["offline", "idle"]) {
    const away = floorWith({ u2: status }).card(titles.o2);
    assert.ok(!/They’ll hear your knock/.test(away), status);
    assert.match(away, /Sam is away\. A message may reach them sooner\./);
    assert.match(away, /data-message-instead[^>]*>[\s\S]*?Message Sam/);
    assert.match(away, /data-knock/, "knocking is still possible");
  }
  const unknown = floorWith(null).card(titles.o2);
  assert.ok(!/is away/.test(unknown), "nothing is claimed before the first poll");
});

// Value: protects=the floor says who is around when no room has anyone in it, and never calls a
// colleague who is online "at rest"; fails_when=the words go back to "at rest", or a private
// room's setting is given away by the headline; seam=stubbed presence and occupancy
test("an empty floor names who is around", () => {
  const list = offices.map((office) => ({ ...office, occupancyVisibility: "people" }));
  const one = floorWith({ u1: "online", u2: "idle" }, { list });
  assert.match(one.html, /Nobody is in a room yet/);
  assert.match(one.html, /Daniel is online\./);
  assert.match(one.card(titles.o1), /data-annot="Online"/);
  assert.match(one.card(titles.o2), /data-annot="away"/);
  assert.match(floorWith({ u1: "online", u2: "online" }, { list }).html, /Daniel and Sam are online\./);
  assert.match(floorWith({ u1: "dnd" }, { list }).card(titles.o1), /data-annot="Do not disturb"/);
  assert.match(floorWith(null, { list }).card(titles.o1), /data-annot="empty"/);
  assert.ok(!/at rest/.test(one.html + floorWith(null, { list }).html));
  // A room that shows presence only keeps the neutral headline.
  const quiet = floorWith({ u1: "online" }, { list, visibility: { "room-o1": "presence" } });
  assert.match(quiet.html, /Choose a room/);
  assert.ok(!/Daniel is online\. Walk/.test(quiet.html));
});

// Value: protects=a room looks like itself on the floor: its picture, and the card in the picture's
// colour; fails_when=a photo, pattern or upload is not drawn, the full-size file is loaded for a
// card, a plain wall is tinted, or a change waits for a reload; seam=static markup with a stubbed
// door feed; no_claim=colours as painted (tests/mood-contrast.test.mjs, the browser)
test("a floor card wears its room's wallpaper and takes its mood", () => {
  const dressed = (wallpaper, extra = {}) => floorWith({ u1: "online" }, { list: offices.map((office) => ({ ...office, occupancyVisibility: "people", wallpaper })), ...extra });
  const photo = dressed("photo:lake").card(titles.o1);
  assert.match(photo, /<img[^>]*src="\/wallpapers\/lake-card\.webp"/);
  assert.match(photo, /<img[^>]*loading="lazy"/);
  assert.match(photo, /<img[^>]*alt=""/);
  assert.match(photo, /class="[^"]*\bmood\b/);
  assert.match(photo, /--mood-h:121;--mood-c:0\.09/);
  const upload = dressed("upload:v1:210.64").card(titles.o1);
  assert.match(upload, /src="\/api\/offices\/o1\/wallpaper\?v=v1&amp;size=card"/);
  assert.match(upload, /--mood-h:210;--mood-c:0\.064/);
  for (const card of [photo, upload]) {
    assert.match(card, /<div aria-hidden="true" class="[^"]*\bblur-[^"]*"><img/, "only the background picture is blurred");
  }
  const occupied = dressed("photo:lake", { rooms: { "room-o1": [{ identity: "u9", name: "Visitor" }] } }).card(titles.o1);
  assert.match(occupied, /<img[^>]*lake-card\.webp[^>]*><\/div><div data-in-room/, "faces sit outside the filtered layer");
  assert.match(dressed("motion:tide").card(titles.o1), /data-pattern-still="tide"/);
  // Nobody measured it: the picture, on the theme's own surface.
  const unmeasured = dressed("upload:v1").card(titles.o1);
  assert.match(unmeasured, /size=card/);
  assert.doesNotMatch(unmeasured, /--mood-h/);
  for (const plain of [null, undefined, "photo:gone"]) {
    const card = dressed(plain).card(titles.o1);
    assert.match(card, /data-room-drawing/, "a plain wall shows the room's drawing");
    assert.doesNotMatch(card, /--mood-h|<img|blur-/);
  }
  // The poll's wallpaper wins, taking one down included.
  const live = dressed("photo:lake", { doors: { o1: { doorState: "open", wallpaper: "photo:beach" }, o2: { doorState: "ask", wallpaper: null } } });
  assert.match(live.card(titles.o1), /beach-card/);
  assert.doesNotMatch(live.card(titles.o2), /lake-card/);
});

// Value: protects=an absent person's room has its lights off, and a private room never looks empty
// or occupied; fails_when=away keeps full colour, or presence-only differs with people inside;
// seam=stubbed presence and occupancy
test("lights go off when the tenant is away, and a private wall gives nothing away", () => {
  const list = offices.map((office) => ({ ...office, occupancyVisibility: "people", wallpaper: "photo:lake" }));
  const on = floorWith({ u1: "online" }, { list }).card(titles.o1);
  const off = floorWith({ u1: "offline" }, { list }).card(titles.o1);
  assert.match(on, /data-lights="on"/);
  assert.match(off, /data-lights="off"/);
  assert.match(off, /--mood-c:0\.036/, "and the card's colour fades with it");
  const priv = (rooms) => floorWith({ u1: "online" }, { list, rooms, visibility: { "room-o1": "presence" } }).card(titles.o1);
  assert.equal(priv({}), priv({ "room-o1": [{ identity: "u9", name: "Visitor", avatarUrl: null }] }));
  assert.doesNotMatch(priv({}), /data-in-room/);
});

// Value: protects=trying one pattern after another gives each one's graphics context back, of which
// a browser allows only a few; fails_when=a pattern change or leaving the room keeps the old
// renderer, or reuses a canvas whose context was given back (which draws nothing);
// seam=recorded effect with stand-in DOM and renderer; no_claim=WebGL itself (the browser)
test("a moving wallpaper gives its graphics back when it goes", () => {
  const live = new Set();
  const used = [];
  const canvases = [];
  const quiet = { addEventListener() {}, removeEventListener() {} };
  const frame = { clientWidth: 300, clientHeight: 150, append: (canvas) => canvases.push(canvas) };
  const effects = [];
  const react = { ...React, useRef: (value) => ({ current: value ?? frame }), useMemo: (make) => make(), useEffect: (effect) => { effects.push(effect); }, useState: (value) => [value, () => {}] };
  const catalogue = loadComponent("src/lib/wallpapers.ts");
  const { WallpaperLayer } = loadComponent("src/components/office/wallpaper-layer.tsx", react, {
    document: { ...quiet, visibilityState: "visible", createElement: () => { const canvas = { ...quiet, style: {}, remove() { canvases.splice(canvases.indexOf(canvas), 1); } }; return canvas; } },
    window: { matchMedia: () => ({ ...quiet, matches: true }), setInterval, clearInterval },
    ResizeObserver: class { observe() {} disconnect() {} },
  }, {
    "@/lib/wallpapers": catalogue,
    "@/lib/wallpaper-shader": { patternColors: ({ colors }) => colors, motionRenderer: (canvas) => { live.add(canvas); used.push(canvas); return { draw() {}, dispose: () => live.delete(canvas) }; } },
  });
  const show = (value) => {
    const moving = nodes(WallpaperLayer({ value, officeId: "o1" })).find((node) => node.type?.name === "MovingPattern");
    moving.type(moving.props);
    return effects.at(-1)();
  };
  const leaveTide = show("motion:tide");
  assert.equal(live.size, 1);
  leaveTide();
  assert.equal(live.size, 0, "the first pattern's graphics are given back");
  const leaveInk = show("motion:ink");
  assert.equal(live.size, 1);
  assert.equal(new Set(used).size, 2, "the next one draws on a canvas of its own");
  assert.equal(canvases.length, 1, "and the old canvas is gone");
  leaveInk();
  assert.equal(live.size + canvases.length, 0);
});

// Value: protects=the three rooms every new workspace starts with look like what they are;
// fails_when=one falls back to the plain room; seam=none
test("the starter rooms have drawings of their own", () => {
  const { hasDrawing } = loadComponent("src/components/office/room-drawing.tsx", React, {}, { "./door-glyph": { DOOR_LOOK: realDoorLook } });
  for (const name of ["Common Room", "Theater", "Focus"]) assert.ok(hasDrawing(name), name);
});

/** The picker, called as a function so its handlers can be used; `open` draws it whole. */
function wallpaperPicker(props = {}, globals = {}) {
  const Part = ({ children }) => React.createElement("div", null, children);
  const react = { ...React, useState: (value) => [value, () => {}], useRef: (value) => ({ current: value }), useEffect() {} };
  const make = (which) => loadComponent("src/components/office/wallpaper-dialog.tsx", which, globals, {
    "@/actions/offices": { setRoomWallpaper: props.setRoomWallpaper },
    "@/components/ui/dialog": { Dialog: Part, DialogContent: Part, DialogDescription: Part, DialogHeader: Part, DialogTitle: Part },
    "@/lib/wallpaper-image": { shrinkWallpaper: async () => ({ blob: new Blob(["big"]), card: new Blob(["small"]), mood: { hue: 10, chroma: 0.05 } }) },
    "./pattern-still": { PatternStill: () => null },
    "./wallpaper-layer": { patternGround: () => ({}) },
  }).WallpaperDialog;
  const all = { open: true, officeId: "o1", current: null, draft: null, onDraft() {}, onSaved() {}, onClose() {}, ...props };
  return { tree: () => nodes(make(react)(all)), html: () => renderToStaticMarkup(React.createElement(make(React), all)) };
}

// Value: protects=a picture somebody only tried on never reaches the server, so there is nothing to
// delete when they cancel; fails_when=picking a file sends it, or cancelling keeps it;
// seam=stubbed hooks, fetch and image shrinking; no_claim=files on disk (tests/wallpapers.test.mjs)
test("a picture is sent on Save and at no other time", async () => {
  const sent = [];
  const drafts = [];
  let closed = 0;
  const globals = {
    fetch: async (url, init) => { sent.push([url, init.method]); return { ok: true, json: async () => ({ wallpaper: "upload:new" }) }; },
    URL: { createObjectURL: () => "blob:1", revokeObjectURL() {} },
  };
  const props = { onDraft: (draft) => drafts.push(draft), onClose: () => { closed += 1; } };
  const button = (tree, label) => tree.find((node) => text(node) === label && node.props.onClick);
  wallpaperPicker(props, globals).tree().find((node) => node.props.type === "file").props.onChange({ target: { files: [{ size: 10 }], value: "x" } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(drafts.at(-1).local.url, "blob:1", "it is on the wall, for them alone");
  assert.deepEqual(sent, []);
  const trying = wallpaperPicker({ ...props, draft: drafts.at(-1) }, globals).tree();
  button(trying, "Cancel").props.onClick();
  assert.equal(drafts.at(-1), null);
  assert.equal(closed, 1);
  assert.deepEqual(sent, [], "cancelled: nothing was sent");
  button(trying, "Save").props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(sent, [["/api/offices/o1/wallpaper", "POST"]]);
});

// Value: protects=a floor full of moving wallpapers, each in its own colour, opens without freezing: starting the
// graphics is the slow part, so one start draws them all; fails_when=each still starts its own, or the last one is kept
// for good; seam=stubbed graphics and hooks; no_claim=the time it takes (measured in a browser)
test("a floor's stills are all drawn with one start of the graphics, which is given back", async () => {
  let started = 0, live = 0;
  const drawn = [];
  const canvas = () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }) });
  const { PatternStill } = loadComponent("src/components/office/pattern-still.tsx", { ...React, useRef: () => ({ current: canvas() }), useEffect: (run) => { run(); } }, { document: { createElement: canvas } }, {
    "@/lib/wallpaper-shader": { motionRenderer: () => { started += 1; live += 1; return { draw: (_pattern, { hue }) => drawn.push(hue), dispose: () => { live -= 1; } }; } },
    "@/lib/wallpapers": loadComponent("src/lib/wallpapers.ts"),
    "./wallpaper-layer": { STILL_CLOCK: 40 },
  });
  const { MOTION_DEFAULTS, MOTION_PATTERNS } = loadComponent("src/lib/wallpapers.ts");
  const card = (hue) => PatternStill({ pattern: MOTION_PATTERNS[0], settings: { ...MOTION_DEFAULTS, hue }, width: 160, height: 64 });
  for (let hue = 1; hue <= 50; hue++) card(hue);
  assert.equal(new Set(drawn).size, 50);
  assert.equal(started, 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(live, 0, "a browser keeps only a handful");
  card(1);
  assert.equal(started, 1, "already drawn");
  card(51);
  assert.equal(started, 2, "a new one starts them again");
  assert.equal(drawn.at(-1), 51);
});

// Value: protects=every setting of a moving wallpaper has a labelled slider that tries it on in the
// room; fails_when=a control has none, a photo is offered them, or moving one saves;
// seam=stubbed hooks; no_claim=what each does to the picture (the browser)
test("a moving wallpaper has a slider for every setting", () => {
  const { MOTION_CONTROLS, MOTION_DEFAULTS, motionWallpaper } = loadComponent("src/lib/wallpapers.ts");
  const drafts = [];
  const setRoomWallpaper = () => assert.fail("moving a slider must not save");
  const sliders = (tree) => tree.filter((node) => node.props.type === "range");
  const picker = (props) => wallpaperPicker({ onDraft: (draft) => drafts.push(draft), setRoomWallpaper, ...props });
  const flat = (tree) => tree.flatMap((node) => typeof node.type === "function" && node.type.name === "MotionSliders" ? nodes(node.type(node.props)) : [node]);
  const shown = flat(picker({ current: "motion:tide" }).tree());
  assert.deepEqual(sliders(shown).map((node) => node.props["aria-label"]), MOTION_CONTROLS.map(({ label }) => label));
  sliders(shown).find((node) => node.props["aria-label"] === "Speed").props.onChange({ target: { value: "0.05" } });
  const slow = motionWallpaper("tide", { ...MOTION_DEFAULTS, speed: 0.05 });
  assert.deepEqual(drafts.at(-1), { value: slow });
  // Tuned: the tile stays chosen, and there is a way back.
  const tuned = flat(picker({ current: "motion:tide", draft: { value: slow } }).tree());
  assert.match(picker({ current: slow }).html(), /aria-label="Tide" aria-pressed="true"/);
  tuned.find((node) => text(node) === "Reset" && node.props.onClick).props.onClick();
  assert.equal(drafts.at(-1), null, "back to what hangs there");
  assert.equal(sliders(flat(picker({ current: "photo:lake" }).tree())).length, 0);
});

/** The alone screen, with the real drawing and door words. */
function aloneScreen(props = {}) {
  const drawing = loadComponent("src/components/office/room-drawing.tsx", React, {}, { "./door-glyph": { DOOR_LOOK: realDoorLook } });
  const { AloneInRoom } = loadComponent("src/components/office/alone-in-room.tsx", React, {}, { "./room-drawing": drawing });
  return renderToStaticMarkup(React.createElement(AloneInRoom, {
    sign: "Garage", door: "open", cameraOn: false, self: React.createElement("b", { "data-self": "" }), hasWallpaper: false, ...props,
  }));
}

// Value: protects=alone in a room you see the room and yourself, and no panel: the toolbar has every action, asking
// someone in included; fails_when=a panel or button comes back over the room; seam=none; no_claim=layout (browser)
test("alone in a room: the room and you, and nothing else", () => {
  const html = aloneScreen({ door: "closed" });
  assert.match(html, /data-room-drawing="Garage"/);
  assert.match(html, /data-self/);
  assert.doesNotMatch(html, /<button|<section|<h3|[Yy]our door|wallpaper|Around now/);
});

// Value: protects=a wallpaper takes the drawing's place; fails_when=both are drawn over each other; seam=none
test("alone in a room: a wallpaper replaces the drawing", () => {
  assert.ok(!aloneScreen({ hasWallpaper: true }).includes("data-room-drawing"));
});

// Value: protects=every sign in the picker has a room of its own, and a named room shows its
// name; fails_when=a sign is added without a drawing; seam=none; no_claim=how it looks
test("every sign on the picker is drawn, and a room with its own name wears it", () => {
  const { undrawnSigns } = loadComponent("src/components/office/room-drawing.tsx", React, {}, { "./door-glyph": { DOOR_LOOK: realDoorLook } });
  assert.deepEqual(undrawnSigns(), []);
  const lobby = aloneScreen({ sign: "Lobby", door: undefined });
  assert.match(lobby, /data-room-drawing="plain"/);
  assert.match(lobby, />Lobby<\/text>/);
});
