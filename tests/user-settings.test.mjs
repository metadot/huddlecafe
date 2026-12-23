import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import ts from "typescript";

const root = process.cwd();

function loadComponent(relativePath, dependencies) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : name === "@/lib/workspace-pages" ? { resolveWorkspaceForPage: dependencies["@/actions/workspaces"].resolveWorkspace } : name === "@/components/workspace/workspace-state-notice" ? { WorkspaceStateNotice: () => null } : require(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : name === "@/lib/workspace-pages" ? { resolveWorkspaceForPage: dependencies["@/actions/workspaces"].resolveWorkspace } : name === "@/components/workspace/workspace-state-notice" ? { WorkspaceStateNotice: () => null } : require(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

/** Invoke function components until only host/stub elements remain. */
function expand(tree) {
  if (Array.isArray(tree)) return tree.map(expand);
  if (!React.isValidElement(tree)) return tree;
  if (typeof tree.type === "function") return expand(tree.type(tree.props));
  return { ...tree, props: { ...tree.props, children: expand(tree.props.children) } };
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}

function textOf(tree) {
  if (Array.isArray(tree)) return tree.flatMap(textOf);
  if (typeof tree === "string") return [tree];
  if (!React.isValidElement(tree)) return [];
  return textOf(tree.props.children);
}

const element = (tag) => function TestElement({ children, ...props }) {
  return React.createElement(tag, props, children);
};

const slugLib = loadSource("src/lib/slug.ts");

function RoomSetupDialog({children, ...props}) { return React.createElement("room-setup-dialog", props, children); }

function renderNav(pathname, calls = [], props = {}) {
  const { UserSettingsNav } = loadComponent("src/components/workspace/user-settings-nav.tsx", {
    "@/components/office/office-settings-dialog": {OfficeSettingsDialog:RoomSetupDialog},
    "next/link": element("a"),
    "next/navigation": { usePathname: () => pathname },
    "@/lib/slug": slugLib,
    "@/lib/utils": { cn: (...parts) => parts.flat(Infinity).filter(Boolean).join(" ") },
    "@/actions/auth": { signOut: async () => { calls.push("signOut"); } },
    "@/lib/push/client": { releasePush: async () => { calls.push("releasePush"); } },
    "lucide-react": new Proxy({}, { get: () => () => null }),
  });
  return UserSettingsNav({ workspaceSlug: "design-team", sourceCodeUrl: "https://source.example/huddlecafe", buildLabel: "0.2.0 · e023a13", ...props });
}

test("the user settings nav is Profile, Appearance, Chat sounds and Notifications, in that order", () => {
  // The section links; the source link and the version at the foot are tested below.
  const links = nodes(expand(renderNav("/workspace/design-team/user-settings/sounds"))).filter(
    (node) => node.type === "a" && !/^https?:/.test(node.props.href) && node.props["data-build"] === undefined
  );
  assert.deepEqual(
    links.map((link) => link.props.href),
    [
      "/workspace/design-team/user-settings/profile",
      "/workspace/design-team/user-settings/appearance",
      "/workspace/design-team/user-settings/sounds",
      "/workspace/design-team/user-settings/notifications",
    ]
  );
  assert.deepEqual(
    links.map((link) => textOf(link).join("")),
    ["Profile", "Appearance", "Chat sounds", "Notifications"]
  );
  // The page being read is the current one.
  assert.equal(links[2].props["aria-current"], "page");
  assert.equal(links[0].props["aria-current"], undefined);
});

test("sign out sits at the bottom of the user settings nav and signs out", async () => {
  const calls = [];
  const tree = expand(renderNav("/workspace/design-team/user-settings/appearance", calls));
  const all = nodes(tree);
  const button = all.find((node) => node.type === "button" && textOf(node).join("") === "Sign out");
  assert.ok(button, "a Sign out button is rendered");
  // Below every section link, not among them, after the source link.
  const lastLink = all.filter((node) => node.type === "a" && node.props["data-build"] === undefined).at(-1);
  assert.equal(lastLink.props.href, "https://source.example/huddlecafe", "the source link comes last among the links");
  assert.ok(all.indexOf(button) > all.indexOf(lastLink), "sign out comes after the last link");
  // The source link and sign out share a group: its own row on a phone, pinned to the bottom of the column on wider screens.
  const group = all.find((node) => node.type === "div" && nodes(node).includes(lastLink) && nodes(node).includes(button));
  assert.ok(group, "the source link and sign out sit in one group");
  assert.match(group.props.className, /sm:mt-auto/, "the group is pinned to the bottom of the nav");
  const list = all.find((node) => node.type === "ul");
  assert.match(list.props.className, /overflow-x-auto/, "only the section list scrolls sideways on a phone");
  assert.equal(nodes(list).includes(lastLink), false, "the source link is not in the scrolling row, so it is always in view");
  assert.doesNotMatch(all[0].props.className, /overflow-x-auto/, "the nav itself does not scroll the group out of view");
  // The build this server runs is the last line, under Sign out, and in view with it.
  const build = all.find((node) => node.props?.["data-build"] !== undefined);
  assert.equal(textOf(build).join("").replace(/\s+/g, " ").trim(), "Version 0.2.0 · e023a13");
  assert.equal(build.type, "a", "the version is a link");
  assert.equal(build.props.href, "/changelog", "it leads to what changed in each release");
  assert.ok(all.indexOf(build) > all.indexOf(button) && nodes(group).includes(build), "the version is under Sign out, in the same group");
  await button.props.onClick();
  assert.deepEqual(calls, ["releasePush", "signOut"], "push is released, then the session ends");
});

// Value: protects=the version people read out is the one package.json and the image name, in full where known and said
// to be unknown otherwise; fails_when=it is hard-coded, shows a whole commit, or shows text that is not a commit;
// why_new=people need to know which build they run; seam=APP_COMMIT as the image sets it; no_claim=the image's own value
test("the build label is the package version and the image's short commit", (t) => {
  const saved = { commit: process.env.APP_COMMIT, mode: process.env.NODE_ENV };
  t.after(() => { for (const [key, value] of [["APP_COMMIT", saved.commit], ["NODE_ENV", saved.mode]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const { buildLabel } = loadSource("src/lib/build-info.ts");
  const label = (commit, mode = "production") => { if (commit === undefined) delete process.env.APP_COMMIT; else process.env.APP_COMMIT = commit; process.env.NODE_ENV = mode; return buildLabel(); };
  assert.equal(label("e023a1302e1bc08bed27ee1ed591ea0f0345b363"), `${version} · e023a13`);
  for (const none of [undefined, "", "unknown", "<b>not-a-commit</b>"]) {
    assert.equal(label(none), `${version} · unknown build`);
    assert.equal(label(none, "development"), `${version} · development build`);
  }
});

// Added by a coverage audit.
// Value: protects=Instance settings is offered, from the settings nav and the empty home, to instance admins only; fails_when=a
// member sees the link, an admin loses it, or the home asks about someone else; why_new=the links are new; seam=none;
// no_claim=the account menu's dropdown (Radix) and the page's own 404
test("Instance settings is offered to instance admins only, in the settings nav and on the empty home", async () => {
  const adminLink = (tree) => nodes(expand(tree)).find((node) => node.type === "a" && node.props.href === "/admin");
  const nav = adminLink(renderNav("/workspace/design-team/user-settings/profile", [], { instanceAdmin: true }));
  assert.equal(textOf(nav).join(""), "Instance settings");
  assert.equal(adminLink(renderNav("/workspace/design-team/user-settings/profile")), undefined, "a member has no link");

  const signedIn = { id: "u1", name: "Sam" };
  let admin = false;
  const asked = [];
  const { default: HomePage } = loadComponent("src/app/(main)/page.tsx", {
    "@/lib/auth": { getCurrentUser: async () => signedIn },
    "@/actions/workspaces": { getMyWorkspaces: async () => [] },
    "next/navigation": { redirect: () => { throw new Error("redirected"); } },
    "next/link": element("a"),
    "@/components/workspace/create-workspace-dialog": { CreateWorkspaceForm: element("form") },
    "@/lib/slug": slugLib,
    "@/components/source-code-link": { SourceCodeLink: () => null },
    "@/lib/db": { db: {} },
    "@/lib/workspace-creation": { offersWorkspaceCreation: () => false },
    "@/lib/instance-admins": { isInstanceAdmin: (user) => { asked.push(user); return admin; } },
  });
  assert.equal(adminLink(await HomePage()), undefined, "a member's empty home has no link");
  admin = true;
  const home = adminLink(await HomePage());
  assert.equal(textOf(home).join(""), "Instance settings");
  assert.deepEqual(asked, [signedIn, signedIn], "the signed-in account is the one asked about");
});

test("the chat sounds switch flips the browser preference", () => {
  const calls = [];
  let muted = false;
  const { ChatSoundsSetting } = loadComponent("src/components/workspace/user-settings-controls.tsx", {
    react: {
      ...React,
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    },
    "@/lib/audio/chat-sounds": {
      chatSoundsMuted: () => muted,
      setChatSoundsMuted: (value) => { calls.push(value); muted = value; },
      subscribeToChatSounds: () => () => {},
    },
    "@/lib/push/client": { enablePush: async () => null, disablePush: async () => null },
    "@/components/push/push-prompt": { usePushState: () => "off" },
    "@/actions/push": { sendTestNotification: async () => ({ success: true, data: { attempted: 0, delivered: 0 } }) },
    "@/lib/utils": { cn: (...parts) => parts.flat(Infinity).filter(Boolean).join(" ") },
  });
  const tree = expand(ChatSoundsSetting());
  const toggle = nodes(tree).find((node) => node.props.role === "switch");
  assert.ok(toggle, "a switch is rendered");
  assert.equal(toggle.props["aria-checked"], true, "sounds start on");
  toggle.props.onClick();
  assert.deepEqual(calls, [true], "clicking turns sounds off (muted)");
});

test("the notifications switch asks the browser to enable push", async () => {
  const calls = [];
  const { NotificationsSetting } = loadComponent("src/components/workspace/user-settings-controls.tsx", {
    react: {
      ...React,
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    },
    "@/lib/audio/chat-sounds": {
      chatSoundsMuted: () => false,
      setChatSoundsMuted: () => {},
      subscribeToChatSounds: () => () => {},
    },
    "@/lib/push/client": {
      enablePush: async () => { calls.push("enable"); return null; },
      disablePush: async () => { calls.push("disable"); return null; },
    },
    "@/components/push/push-prompt": { usePushState: () => "off" },
    "@/actions/push": { sendTestNotification: async () => ({ success: true, data: { attempted: 0, delivered: 0 } }) },
    "@/lib/utils": { cn: (...parts) => parts.flat(Infinity).filter(Boolean).join(" ") },
  });
  const tree = expand(NotificationsSetting());
  const toggle = nodes(tree).find((node) => node.props.role === "switch");
  assert.ok(toggle, "a switch is rendered");
  assert.equal(toggle.props["aria-checked"], false);
  await toggle.props.onClick();
  assert.deepEqual(calls, ["enable"]);
});

test("with notifications on, a test button sends a test push", async () => {
  const calls = [];
  const { NotificationsSetting } = loadComponent("src/components/workspace/user-settings-controls.tsx", {
    react: {
      ...React,
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    },
    "@/lib/audio/chat-sounds": {
      chatSoundsMuted: () => false,
      setChatSoundsMuted: () => {},
      subscribeToChatSounds: () => () => {},
    },
    "@/lib/push/client": { enablePush: async () => null, disablePush: async () => null },
    "@/components/push/push-prompt": { usePushState: () => "on" },
    "@/actions/push": {
      sendTestNotification: async () => { calls.push("test"); return { success: true, data: { attempted: 1, delivered: 1 } }; },
    },
    "@/lib/utils": { cn: (...parts) => parts.flat(Infinity).filter(Boolean).join(" ") },
  });
  const tree = expand(NotificationsSetting());
  const button = nodes(tree).find((node) => node.type === "button" && textOf(node).join("").includes("Send test notification"));
  assert.ok(button, "a test button is rendered while notifications are on");
  await button.props.onClick();
  assert.deepEqual(calls, ["test"]);
});

test("user settings routes exist and the old settings/appearance route is gone", () => {
  for (const route of [
    "src/app/(main)/workspace/[workspaceSlug]/user-settings/layout.tsx",
    "src/app/(main)/workspace/[workspaceSlug]/user-settings/page.tsx",
    "src/app/(main)/workspace/[workspaceSlug]/user-settings/profile/page.tsx",
    "src/app/(main)/workspace/[workspaceSlug]/user-settings/appearance/page.tsx",
    "src/app/(main)/workspace/[workspaceSlug]/user-settings/sounds/page.tsx",
    "src/app/(main)/workspace/[workspaceSlug]/user-settings/notifications/page.tsx",
  ]) {
    assert.equal(existsSync(path.join(root, route)), true, route);
  }
  assert.equal(
    existsSync(path.join(root, "src/app/(main)/workspace/[workspaceSlug]/settings/appearance/page.tsx")),
    false,
    "appearance lives under user settings now, not the admin settings"
  );
});

test("the settings views reuse the room list's user avatar bar and menu", () => {
  // The room list's bottom-left bar (VoicePanel) is the one user bar: avatar,
  // presence menu, mic/deafen and the cog. The settings views are siblings of
  // the floor, so without this they fall back to the rail's different menu.
  for (const layout of [
    "src/app/(main)/workspace/[workspaceSlug]/settings/layout.tsx",
    "src/app/(main)/workspace/[workspaceSlug]/user-settings/layout.tsx",
  ]) {
    const source = readFileSync(path.join(root, layout), "utf8");
    assert.match(source, /import \{ VoicePanel \} from "@\/components\/office\/voice-panel"/, `${layout} reuses VoicePanel`);
    assert.match(source, /<VoicePanel/, `${layout} renders the bar`);
    assert.match(source, /userId=\{user\.id\}/, `${layout} passes the signed-in user id`);
    assert.match(source, /userName=\{user\.name\}/, `${layout} passes the signed-in user name`);
    assert.match(source, /userAvatarUrl=\{resolvedAvatarUrl\(user\)\}/, `${layout} passes the resolved avatar like the floor does`);
    assert.match(
      source,
      /userSettingsHref=\{workspacePath\(workspace\.slug, "user-settings"\)\}/,
      `${layout} points the cog at user settings, like the room list`
    );
    assert.doesNotMatch(source, /UserMenuContent|PresenceAvatar/, `${layout} grows no avatar bar or menu of its own`);
  }

  const sidebar = readFileSync(path.join(root, "src/components/office/offices-sidebar.tsx"), "utf8");
  assert.match(sidebar, /<VoicePanel/, "the room list still renders the same bar the settings views reuse");
});

test("the chat views reuse the room list's user avatar bar and menu", () => {
  // Messages is a sibling of the floor, so without this it falls back to the
  // rail's different avatar menu and the badge click means something else.
  for (const layout of [
    "src/app/(main)/workspace/[workspaceSlug]/chat/layout.tsx",
    "src/app/(main)/chat/layout.tsx",
  ]) {
    const source = readFileSync(path.join(root, layout), "utf8");
    assert.match(source, /import \{ VoicePanel \} from "@\/components\/office\/voice-panel"/, `${layout} reuses VoicePanel`);
    assert.match(source, /<VoicePanel/, `${layout} renders the bar`);
    assert.match(source, /userId=\{user\.id\}/, `${layout} passes the signed-in user id`);
    assert.match(source, /userName=\{user\.name\}/, `${layout} passes the signed-in user name`);
    assert.match(source, /userAvatarUrl=\{resolvedAvatarUrl\(user\)\}/, `${layout} passes the resolved avatar like the floor does`);
  }
  const workspaceChat = readFileSync(
    path.join(root, "src/app/(main)/workspace/[workspaceSlug]/chat/layout.tsx"),
    "utf8"
  );
  assert.match(
    workspaceChat,
    /userSettingsHref=\{workspacePath\(workspace\.slug, "user-settings"\)\}/,
    "the workspace chat cog points at that workspace's user settings"
  );
});

test("the bottom-left user bar has a cog to user settings, not a 3-dot account menu", () => {
  const panel = readFileSync(path.join(root, "src/components/office/voice-panel.tsx"), "utf8");
  assert.doesNotMatch(panel, /EllipsisVertical/, "the 3-dot trigger is gone");
  assert.doesNotMatch(panel, /UserMenuContent/, "the account dropdown is gone from the user bar");
  assert.match(panel, /userSettingsHref/, "the cog links where the caller says user settings live");
  assert.match(panel, /aria-label="User settings"/);

  const sidebar = readFileSync(path.join(root, "src/components/office/offices-sidebar.tsx"), "utf8");
  assert.match(sidebar, /userSettingsHref=\{workspacePath\(workspace\.slug, "user-settings"\)\}/);
});


test("Your room setup opens the existing settings dialog for your own room", () => {
  const ownOffice={id:"mine",ownerId:"me",name:"Me",workspaceId:"w"};
  const tree=nodes(renderNav("/workspace/design-team/user-settings/profile",[],{ownOffice}));
  const dialog=tree.find(node=>node.type===RoomSetupDialog);
  assert.ok(dialog,"personal room settings are reachable from your settings");
  assert.equal(dialog.props.office,ownOffice);
  assert.equal(dialog.props.workspaceSlug,"design-team");
  assert.equal(dialog.props.canDelete,false);
  assert.equal(textOf(dialog.props.children).join(""),"Your room setup");
  assert.equal(nodes(renderNav("/workspace/design-team/user-settings/profile")).some(node=>node.type===RoomSetupDialog),false,"visitors are not offered another person's room");
});

test("your settings layout selects your personal office in the current workspace", async () => {
  const mine={id:"mine",ownerId:"me"},other={id:"other",ownerId:"someone-else"};
  const Nav=()=>null;
  const asked=[];
  const {default:Layout}=loadComponent("src/app/(main)/workspace/[workspaceSlug]/user-settings/layout.tsx",{
    "@/lib/auth":{getCurrentUser:async()=>({id:"me",name:"Me"})},
    "@/actions/workspaces":{resolveWorkspace:async()=>({success:true,data:{id:"w",slug:"design-team",name:"Design",role:"user"}})},
    "@/actions/offices":{getOffices:async(id)=>{asked.push(id);return [other,mine];}},
    "@/components/workspace/theme-sync":{ThemeSync:()=>null},
    "@/lib/effective-theme":{effectiveTheme:()=>"paper"},
    "next/navigation":{redirect:()=>{throw Error("unexpected redirect")}},
    "@/components/workspace/user-settings-nav":{UserSettingsNav:Nav},
    "lucide-react":{ArrowLeft:()=>null},
    "@/lib/slug":slugLib,
    "@/lib/gravatar":{resolvedAvatarUrl:()=>null},
    "@/components/office/voice-panel":{VoicePanel:()=>null},
    "next/link":element("a"),
  });
  const tree=await Layout({params:Promise.resolve({workspaceSlug:"design-team"}),children:null});
  assert.deepEqual(asked,["w"]);
  assert.equal(nodes(tree).find(node=>node.type===Nav).props.ownOffice,mine);
});


test("room header customization is offered only in your own room or shared rooms you manage", async () => {
  for (const [ownerId,role,expected] of [["me","user",true],["other","admin",false],[null,"user",false],[null,"admin",true],[null,"owner",true]]) {
    const Room=()=>null;
    const office={id:"o",workspaceId:"w",ownerId,name:"Room",ownerName:"Owner",doorState:"open"};
    const {default:Page}=loadComponent("src/app/(main)/workspace/[workspaceSlug]/(floor)/office/[officeId]/page.tsx",{
      "@/lib/auth":{getCurrentUser:async()=>({id:"me"})},
      "@/actions/workspaces":{resolveWorkspace:async()=>({success:true,data:{id:"w",slug:"design-team",name:"Design",role,isOwner:role==="owner",canonical:true}})},
      "@/actions/offices":{getOffice:async()=>({success:true,data:office})},
      "next/navigation":{redirect:()=>{throw Error("unexpected redirect")}},
      "@/components/office/office-room":{OfficeRoom:Room},
      "@/components/office/floor-transition":{FloorTransition:element("div")},
      "@/lib/slug":slugLib,
      "@/lib/place-words":{officeTitle:()=>"Room",placeWordOf:()=>"Office"},
    });
    const tree=await Page({params:Promise.resolve({workspaceSlug:"design-team",officeId:"o"})});
    const setup=nodes(tree).find(node=>node.type===Room).props.roomSetup;
    assert.equal(Boolean(setup),expected,`owner=${ownerId} role=${role}`);
    if(expected) assert.equal(setup.office,office);
    // The wallpaper has a wider rule than the settings: the one the server keeps
    // (canControlRoom), which lets whoever runs the workspace decorate any room.
    assert.equal(nodes(tree).find(node=>node.type===Room).props.canSetWallpaper,ownerId==="me"||role!=="user",`wallpaper: owner=${ownerId} role=${role}`);
  }
});

// Value: protects=every signed-in person can reach this copy's source from Your settings, which AGPL
// section 13 asks of anyone running a modified copy over a network, and the link opens safely in a
// new tab; fails_when=the link disappears, ignores the URL the server passes (SOURCE_CODE_URL), or
// opens without noopener; why_new=the switch to AGPL-3.0; seam=the nav rendered with stubs and the
// source-code module with a stubbed env; no_claim=what the operator's source page holds
test("Your settings links to this copy's source code, from SOURCE_CODE_URL or the public repository", async () => {
  const all = nodes(expand(renderNav("/workspace/design-team/user-settings/profile")));
  const link = all.find((node) => node.type === "a" && textOf(node).join("") === "Source code");
  assert.ok(link, "a Source code link is rendered");
  assert.equal(link.props.href, "https://source.example/huddlecafe");
  assert.equal(link.props.target, "_blank");
  assert.match(link.props.rel, /noopener/);

  const sourceModule = await import("../src/lib/source-code.ts");
  const { sourceCodeUrl, PUBLIC_SOURCE_CODE_URL } = sourceModule.sourceCodeUrl ? sourceModule : sourceModule.default;
  const previous = process.env.SOURCE_CODE_URL;
  try {
    delete process.env.SOURCE_CODE_URL;
    assert.equal(sourceCodeUrl(), PUBLIC_SOURCE_CODE_URL);
    assert.equal(PUBLIC_SOURCE_CODE_URL, "https://github.com/metadot/huddlecafe");
    process.env.SOURCE_CODE_URL = " https://git.example.org/team/huddlecafe ";
    assert.equal(sourceCodeUrl(), "https://git.example.org/team/huddlecafe");
    for (const unsafe of ["javascript:alert(1)", "not a url", "  ", "https://oauth2:secret@git.example.org/private/source", "https://user@git.example.org/x",
      "https://git.example.org/private/source?private_token=abc123", "https://git.example.org/src#access_token=abc",
      "https://git.example.org/src#access_token%3Dsecret", "https://git.example.org/src#ghp_abc123def456"]) {
      process.env.SOURCE_CODE_URL = unsafe;
      assert.equal(sourceCodeUrl(), PUBLIC_SOURCE_CODE_URL, unsafe);
    }
  } finally {
    if (previous === undefined) delete process.env.SOURCE_CODE_URL;
    else process.env.SOURCE_CODE_URL = previous;
  }
});

// Value: protects=the source link signed-out visitors see on the sign-in, invite and magic-link pages
// really renders, with the server's URL; fails_when=SourceCodeFooter or a layout stops rendering an
// anchor (returns null, the tag is commented out), or the shared shell stops leaving room for it so it
// covers the last button; why_new=found in review, the earlier check only searched the source text;
// seam=the components rendered with the source-code module stubbed; no_claim=CSS layout in a browser
test("the sign-in, invite and magic-link pages render their source link in document flow", () => {
  const sourceModule = { sourceCodeUrl: () => "https://source.example/huddlecafe" };
  const { SourceCodeFooter, SourceCodeLink } = loadComponent("src/components/source-code-link.tsx", { "@/lib/source-code": sourceModule });
  const anchorIn = (tree) => nodes(expand(tree)).find((node) => node.type === "a" && textOf(node).join("") === "Source code");
  for (const rendered of [React.createElement(SourceCodeLink), React.createElement(SourceCodeFooter)]) {
    const link = anchorIn(rendered);
    assert.ok(link);
    assert.equal(link.props.href, "https://source.example/huddlecafe");
    assert.match(link.props.rel, /noopener/);
  }
  for (const file of ["src/app/login/layout.tsx", "src/app/join/layout.tsx", "src/app/auth/verify/layout.tsx"]) {
    const { default: Layout } = loadComponent(file, {
      "./login.css": {},
      "@/components/source-code-link": { SourceCodeFooter, SourceCodeLink },
    });
    const tree = expand(Layout({ children: React.createElement("main", null, "page") }));
    assert.ok(anchorIn(tree), `${file} renders the source link`);
    assert.ok(nodes(tree).some((node) => node.type === "main"), `${file} still renders its page`);
  }
  const { AuthShell } = loadComponent("src/components/auth-shell.tsx", {});
  assert.match(AuthShell({ children: null }).props.className, /\bflex-1\b/, "the shell shares document height with the footer");
  assert.doesNotMatch(SourceCodeFooter({}).props.className, /\bfixed\b/, "the footer scrolls above the software keyboard rather than covering controls");
});

// Value: protects=a slow workspace creation cannot be submitted twice by reopening the dialog;
// fails_when=dismissal unmounts a pending form or a refused request prevents another try;
// why_new=an inline form cannot exercise dialog dismissal; seam=workspace action and router
test("workspace creation keeps the dialog open while saving and allows a retry after refusal", async () => {
  const changes = [];
  const routes = [];
  const first = Promise.withResolvers();
  let attempt = 0;
  const { CreateWorkspaceDialog } = loadComponent("src/components/workspace/create-workspace-dialog.tsx", {
    react: {
      ...React, useId: () => "workspace", useState: (value) => [value, (next) => changes.push(next)],
      useRef: (current) => ({ current }), useActionState: (action, initial) => [initial, (data) => action(initial, data), false],
    },
    "next/navigation": { useRouter: () => ({ push: (route) => routes.push(route) }) },
    "@/actions/workspaces": { createWorkspace: async () => {
      if (++attempt === 1) return first.promise;
      if (attempt === 2) throw new Error("connection lost");
      return { success: true, data: { slug: "studio" } };
    } },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/input": { Input: element("input") },
    "@/components/ui/dialog": new Proxy({}, { get: (_, key) => element(key) }),
    "@/lib/slug": slugLib,
  });
  const dialog = expand(CreateWorkspaceDialog({ children: "New workspace" }));
  const submit = nodes(dialog).find((node) => node.type === "form").props.action;
  const data = new FormData();
  data.set("name", "Studio");
  const saving = submit(data);
  dialog.props.onOpenChange(false);
  assert.deepEqual(changes, [], "Escape, outside click and the close button must not discard a pending submission");
  first.resolve({ success: false, error: "Choose another name" });
  assert.equal(await saving, "Choose another name");
  assert.match(await submit(data), /Reload the page to check/);
  assert.deepEqual(changes, []);
  assert.deepEqual(routes, []);
  assert.equal(await submit(data), null);
  assert.deepEqual(changes, [false]);
  assert.deepEqual(routes, ["/workspace/studio"]);
});

// Value: protects=the home of someone with no workspace still renders the source link;
// fails_when=the page stops rendering it or hides it behind workspace creation permission;
// why_new=direct render coverage; seam=session and workspace lookup; no_claim=layout
test("the home with no workspace explains the starter rooms, offers inline setup when allowed, and keeps the source link", async () => {
  const sourceModule = { sourceCodeUrl: () => "https://source.example/huddlecafe" };
  const links = loadComponent("src/components/source-code-link.tsx", { "@/lib/source-code": sourceModule });
  const sourceIn = (tree) => nodes(expand(tree)).find((node) => node.type === "a" && textOf(node).join("") === "Source code");
  // Added by a coverage audit: the database and the creation rule are stubbed, so the page renders
  // the same on a fresh checkout (no ./data database) as on a developer's machine.
  // Value: protects=the home with no workspace offers the create button only when the install lets this
  // account create one, and otherwise says how to get in; fails_when=the admins-only branch shows the
  // button, drops the explanation or the source link, or the page asks about someone else;
  // why_new=the branch is new and only the rule was tested (tests/instance.test.mjs); seam=none;
  // no_claim=the rule itself (stubbed here) and server-side creation (tests/instance.test.mjs)
  const fakeDb = { name: "the app database" };
  const signedIn = { id: "u1", name: "Sam" };
  let offers = true;
  const asked = [];
  const created = [];
  const routes = [];
  let pending = false;
  const form = loadComponent("src/components/workspace/create-workspace-dialog.tsx", {
    react: {
      ...React, useId: () => "workspace", useState: (value) => [value, () => {}], useRef: (current) => ({ current }),
      useActionState: (action, initial) => [initial, (data) => action(initial, data), pending],
    },
    "next/navigation": { useRouter: () => ({ push: (route) => routes.push(route) }) },
    "@/actions/workspaces": { createWorkspace: async (data) => {
      created.push(data.get("name"));
      return { success: true, data: { slug: "studio-2" } };
    } },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/input": { Input: element("input") },
    "@/components/ui/dialog": {},
    "@/lib/slug": slugLib,
  });
  const { default: HomePage } = loadComponent("src/app/(main)/page.tsx", {
    "@/lib/auth": { getCurrentUser: async () => signedIn },
    "@/actions/workspaces": { getMyWorkspaces: async () => [] },
    "next/navigation": { redirect: () => { throw new Error("redirected"); } },
    "@/components/workspace/create-workspace-dialog": form,
    "@/lib/slug": slugLib,
    "@/components/source-code-link": links,
    "@/lib/db": { db: fakeDb },
    "@/lib/workspace-creation": { offersWorkspaceCreation: (store, user) => { asked.push([store, user]); return offers; } },
  });
  const open = expand(await HomePage());
  assert.equal(sourceIn(open)?.props.href, "https://source.example/huddlecafe", "the home with no workspace shows the source link");
  const intro = textOf(open).join("");
  assert.match(intro, /virtual office/);
  assert.match(intro, /voice or video/);
  assert.match(intro, /Sam’s Office/);
  assert.match(intro, /Common Room/);
  assert.match(intro, /link to invite/);
  const input = nodes(open).find((node) => node.type === "input" && node.props.name === "name");
  assert.ok(input?.props.required);
  assert.equal(input.props.maxLength, 50);
  assert.ok(nodes(open).some((node) => node.type === "label" && node.props.htmlFor === input.props.id && textOf(node).join("") === "Workspace name"));
  assert.deepEqual(created, [], "opening setup never creates a workspace");
  const data = new FormData();
  data.set("name", "Studio");
  const submit = nodes(open).find((node) => node.type === "form").props.action;
  await submit(data);
  await submit(data);
  assert.deepEqual(created, ["Studio"], "a second queued submission does not create another workspace");
  assert.deepEqual(routes, ["/workspace/studio-2"], "use the server's chosen slug");
  assert.deepEqual(asked, [[fakeDb, signedIn]], "the rule is asked about the signed-in account");

  pending = true;
  const saving = nodes(expand(form.CreateWorkspaceForm({})));
  assert.equal(saving.find((node) => node.type === "input").props.disabled, true, "keep the name stable during creation");
  assert.equal(saving.find((node) => node.type === "button" && node.props.type === "submit").props.disabled, true, "disable repeat submissions while pending");

  offers = false;
  const closed = expand(await HomePage());
  assert.ok(!nodes(closed).some((node) => node.type === "form"), "admins-only: no create form");
  assert.doesNotMatch(textOf(closed).join(""), /Create a workspace|Common Room|Sam’s Office/);
  assert.match(textOf(closed).join(""), /Ask your administrator to add you to a workspace, or open an invite link\./);
  assert.equal(sourceIn(closed)?.props.href, "https://source.example/huddlecafe", "and the source link stays");
});

// Value: protects=the app's link and the production checks apply one rule to SOURCE_CODE_URL;
// fails_when=either copy of the rule (lib/source-code.ts, scripts/check-production-env.mjs) accepts
// an address the other refuses; why_new=found in review, the two copies had drifted once; seam=both
// validators fed one list; no_claim=what the address serves
test("the app and the production checks accept and refuse the same SOURCE_CODE_URL values", async () => {
  const sourceModule = await import("../src/lib/source-code.ts");
  const { sourceCodeUrl, PUBLIC_SOURCE_CODE_URL } = sourceModule.sourceCodeUrl ? sourceModule : sourceModule.default;
  const { isSourceCodeUrl } = await import("../scripts/check-production-env.mjs");
  const accepted = ["https://git.example.org/team/huddlecafe/tree/v1.2.0", "http://intranet/huddlecafe", " https://git.example.org/x "];
  const refused = [
    "https://git.example.org/team/huddlecafe#readme", "https://git.example.org/src#access_token=abc",
    "https://git.example.org/src#access_token%3Dsecret", "https://git.example.org/src#ghp_abc123def456",
    "https://git.example.org/src?private_token=abc", "https://user:secret@git.example.org/src", "https://user@git.example.org/src",
    "github.com/team/huddlecafe", "git@github.com:team/huddlecafe.git", "javascript:alert(1)", "ftp://git.example.org/src",
  ];
  const previous = process.env.SOURCE_CODE_URL;
  try {
    for (const value of accepted) {
      process.env.SOURCE_CODE_URL = value;
      assert.equal(isSourceCodeUrl(value), true, `the check accepts ${value}`);
      assert.notEqual(sourceCodeUrl(), PUBLIC_SOURCE_CODE_URL, `the app uses ${value}`);
    }
    for (const value of refused) {
      process.env.SOURCE_CODE_URL = value;
      assert.equal(isSourceCodeUrl(value), false, `the check refuses ${value}`);
      assert.equal(sourceCodeUrl(), PUBLIC_SOURCE_CODE_URL, `the app refuses ${value}`);
    }
  } finally {
    if (previous === undefined) delete process.env.SOURCE_CODE_URL;
    else process.env.SOURCE_CODE_URL = previous;
  }
});

// Added by a coverage audit.
// Value: protects=the account menu offers Instance settings, linking /admin, only when told the user is an instance admin,
// and the settings layout asks isInstanceAdmin about the signed-in user and hands its answer to the nav; fails_when=the menu
// item shows to everyone or no one, links elsewhere, or the layout stops passing (or hard-codes) instanceAdmin;
// why_new=the menu item and the layout's wiring had no test; seam=none; no_claim=Radix's dropdown behaviour, the rail's own
// pass-through (workspaces-sidebar)
test("the account menu and the settings layout offer Instance settings to instance admins only", async () => {
  const menuItem = element("menu-item");
  const { UserMenuContent } = loadComponent("src/components/workspace/user-menu-content.tsx", {
    react: { ...React, useState: (value) => [value, () => {}], useSyncExternalStore: (_subscribe, snapshot) => snapshot() },
    "@/components/ui/dropdown-menu": {
      DropdownMenuCheckboxItem: element("checkbox-item"),
      DropdownMenuContent: element("menu"),
      DropdownMenuItem: menuItem,
      DropdownMenuLabel: element("label"),
      DropdownMenuSeparator: element("hr"),
    },
    "@/actions/auth": { signOut: async () => {} },
    "@/lib/audio/chat-sounds": { chatSoundsMuted: () => false, setChatSoundsMuted: () => {}, subscribeToChatSounds: () => () => {} },
    "@/lib/push/client": { disablePush: async () => null, enablePush: async () => null, releasePush: async () => {} },
    "@/components/push/push-prompt": { usePushState: () => "unsupported" },
    "next/link": element("a"),
    "lucide-react": new Proxy({}, { get: () => () => null }),
  });
  const adminLinks = (props) => nodes(expand(UserMenuContent({ name: "Sam", email: "sam@example.com", ...props })))
    .filter((node) => node.type === "a" && node.props.href === "/admin");
  assert.deepEqual(adminLinks({}).length, 0, "a member's menu has no Instance settings");
  assert.deepEqual(adminLinks({ instanceAdmin: false }).length, 0);
  const [link] = adminLinks({ instanceAdmin: true });
  assert.equal(textOf(link).join(""), "Instance settings");
  const items = nodes(expand(UserMenuContent({ name: "Sam", email: "sam@example.com", instanceAdmin: true })))
    .filter((node) => node.type === "menu-item");
  assert.deepEqual(items.map((node) => textOf(node).join("")), ["Instance settings", "Sign out"], "a menu item, above Sign out");
  assert.equal(items[0].props.asChild, true, "the item is the link, so the menu navigates");

  const Nav = () => null;
  const signedIn = { id: "me", name: "Me", email: "me@example.com" };
  let admin = false;
  const asked = [];
  const { default: Layout } = loadComponent("src/app/(main)/workspace/[workspaceSlug]/user-settings/layout.tsx", {
    "@/lib/auth": { getCurrentUser: async () => signedIn },
    "@/actions/workspaces": { resolveWorkspace: async () => ({ success: true, data: { id: "w", slug: "design-team", name: "Design", role: "user" } }) },
    "@/actions/offices": { getOffices: async () => [] },
    "@/components/workspace/theme-sync": { ThemeSync: () => null },
    "@/lib/effective-theme": { effectiveTheme: () => "paper" },
    "next/navigation": { redirect: () => { throw Error("unexpected redirect"); } },
    "@/components/workspace/user-settings-nav": { UserSettingsNav: Nav },
    "lucide-react": { ArrowLeft: () => null },
    "@/lib/slug": slugLib,
    "@/lib/gravatar": { resolvedAvatarUrl: () => null },
    "@/components/office/voice-panel": { VoicePanel: () => null },
    "next/link": element("a"),
    "@/lib/instance-admins": { isInstanceAdmin: (user) => { asked.push(user); return admin; } },
    "@/lib/build-info": { buildLabel: () => "0.2.0 · e023a13" },
  });
  const navProps = async () => nodes(await Layout({ params: Promise.resolve({ workspaceSlug: "design-team" }), children: null }))
    .find((node) => node.type === Nav).props;
  assert.equal((await navProps()).instanceAdmin, false);
  assert.equal((await navProps()).buildLabel, "0.2.0 · e023a13", "Your settings is given the running build");
  asked.length = 1;
  admin = true;
  assert.equal((await navProps()).instanceAdmin, true);
  assert.deepEqual(asked, [signedIn, signedIn], "the signed-in account is the one asked about");
});
