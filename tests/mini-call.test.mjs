import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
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
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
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

/**
 * Render MiniCall with slot-based hooks (a setter re-renders, as in
 * tests/workspace-users.test.mjs), effects left unrun, and the card ref
 * pointed at a fake node so the drag handlers have something to measure.
 */
function renderMiniCall() {
  const hooks = [];
  let cursor = 0;
  let tree = null;
  let render = () => {};

  const reactStub = {
    ...React,
    useState: (initial) => {
      const here = cursor++;
      if (!(here in hooks)) hooks[here] = typeof initial === "function" ? initial() : initial;
      return [hooks[here], (next) => {
        hooks[here] = typeof next === "function" ? next(hooks[here]) : next;
        render();
      }];
    },
    useRef: (initial) => {
      const here = cursor++;
      if (!(here in hooks)) hooks[here] = { current: initial };
      return hooks[here];
    },
    useEffect: () => {},
  };

  globalThis.window = {
    innerWidth: 1000,
    innerHeight: 800,
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false }),
  };

  const { MiniCall } = loadComponent("src/components/office/mini-call.tsx", {
    react: reactStub,
    "./extensions/use-room-path": { useRoomPath: () => (slug, suffix) => `/workspace/${slug}/office/${suffix}` },
    "next/link": function TestLink({ children, ...props }) {
      return React.createElement("a", props, children);
    },
    "@livekit/components-react": {
      useParticipants: () => [{ identity: "p1", name: "Alex", isLocal: false }],
      useTracks: () => [],
      VideoTrack: () => null,
    },
    "livekit-client": { Track: { Source: { ScreenShare: "screen", Camera: "camera" } } },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/lib/mini-call-position": loadSource("src/lib/mini-call-position.ts"),
    "@/components/ui/tooltip": {
      Tooltip: ({ children }) => children,
      TooltipTrigger: ({ children }) => children,
      TooltipContent: () => null,
    },
    "./media-tones": { MEDIA_TONE: { idle: "", on: "", off: "" } },
    "./room-radio": { MiniRadio: () => null },
    "./call-provider": {
      useCall: () => ({
        joined: { id: "o1", name: "joanna's Office", workspaceSlug: "design" },
        floorOnScreen: false,
      }),
    },
    "./voice-panel-context": {
      useVoicePanel: () => ({
        mediaError: null,
        reportMediaError: () => {},
        state: { micEnabled: false, cameraEnabled: false },
        toggleMicrophone: () => {},
        toggleCamera: () => {},
        disconnect: () => {},
      }),
    },
    "@/lib/avatar": { avatarTint: () => ({}), initials: (name) => name.slice(0, 1) },
    "@/lib/slug": loadSource("src/lib/slug.ts"),
    "@/lib/utils": { cn: (...parts) => parts.flat(Infinity).filter(Boolean).join(" ") },
  });

  render = () => {
    cursor = 0;
    tree = MiniCall();
    return tree;
  };
  render();
  // Point the card ref at a measured node and put the card in its corner:
  // hook slots are corner(0), pos(1), dragging(2), drag(3), suppress(4), card(5).
  hooks[5].current = {
    offsetWidth: 240,
    offsetHeight: 150,
    getBoundingClientRect: () => ({ top: 584 }),
  };
  hooks[1] = { x: 744, y: 584 };
  render();
  return { tree: () => tree, hooks };
}

const pointerEvent = (captures, overrides = {}) => ({
  button: 0,
  pointerType: "mouse",
  pointerId: 7,
  clientX: 800,
  clientY: 650,
  currentTarget: { setPointerCapture: (id) => captures.push(id) },
  ...overrides,
});

test("the popped-out video links back to the room, and a plain press does not capture the pointer", () => {
  const { tree } = renderMiniCall();
  const all = nodes(expand(tree()));
  const link = all.find((node) => node.type === "a");
  assert.ok(link, "the video is a link");
  assert.equal(link.props.href, "/workspace/design/office/o1");
  assert.match(link.props["aria-label"], /Back to/);

  // Capturing on press retargets the click to the drag handle, so the link
  // never fires and the click goes nowhere. Capture may only begin once
  // the pointer has actually started dragging.
  const dragHandle = all.find((node) => typeof node.props.onPointerDown === "function");
  assert.ok(dragHandle, "the drag handle is rendered");
  const captures = [];
  dragHandle.props.onPointerDown(pointerEvent(captures));
  assert.deepEqual(captures, [], "a press that may be a click captures nothing");

  dragHandle.props.onPointerMove(pointerEvent(captures, { clientX: 802, clientY: 652 }));
  assert.deepEqual(captures, [], "a wobble under the drag threshold captures nothing");

  dragHandle.props.onPointerMove(pointerEvent(captures, { clientX: 700, clientY: 600 }));
  assert.deepEqual(captures, [7], "crossing the threshold starts the drag and captures");
});

test("the conversation composer is not lifted off the bottom by the popout", () => {
  const styles = readFileSync(path.join(root, "src/app/globals.css"), "utf8");
  // The popped-out video used to pad the whole conversation up by its own
  // height, leaving the composer floating with dead space under it. The
  // popout is draggable; the composer sticks to the bottom of the view.
  assert.doesNotMatch(
    styles,
    /\[data-standalone-chat\]\s*\{\s*padding-bottom:\s*calc\(0\.5rem \+ var\(--mini-call-height/,
    "nothing pads the conversation up for the popout"
  );
});

test("the popped-out video's only media button is hang up", () => {
  const { tree } = renderMiniCall();
  const labels = nodes(expand(tree()))
    .filter((node) => node.type === "button")
    .map((node) => node.props["aria-label"]);
  // The drag grip and hang up; no mic or camera controls down here.
  assert.ok(labels.some((label) => /^Leave /.test(label)), `hang up is present: ${labels}`);
  assert.deepEqual(
    labels.filter((label) => /microphone|camera/i.test(label)),
    [],
    `no mic or camera controls: ${labels}`
  );
});
