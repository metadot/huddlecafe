import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loader } from "./support/source-loader.mjs";

test("the invitation preview keeps its join control while pending, names the old call and focuses its heading", (t) => {
  const previous = globalThis.window; globalThis.window = { setTimeout: () => 1, clearTimeout() {} }; t.after(() => { globalThis.window = previous; });
  let focused = 0, joins = 0;
  const react = { ...React, useEffect: (fn) => { fn(); }, useRef: () => ({ current: { focus() { focused++; } } }), useState: (v) => [typeof v === "function" ? v() : v, () => {}] };
  const { InviteRoomPreview } = loader({ react,
    "@/components/office/use-room-participants": { useRoomOccupancy: () => ({ people: { "office-common": [] }, visibility: { "office-common": "people" }, headcounts: {}, staleRooms: new Set() }) },
    "@/components/office/room-header": { InvitePreviewHeader: (props) => React.createElement(HeaderPlaceholder, props) },
  })("src/components/office/invite-room-preview.tsx");
  function HeaderPlaceholder() { return null; }
  const props = { officeId: "common", officeName: "Common Room", officeDescription: null, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team", currentRoom: "Focus", joining: false, reason: null, onJoin: () => { joins++; } };
  const walk = (node) => !React.isValidElement(node) ? [] : [node, ...React.Children.toArray(node.props.children).flatMap(walk)];
  const tree = InviteRoomPreview(props);
  assert.equal(focused, 1);
  assert.match(renderToStaticMarkup(tree), /You’re in Focus/);
  assert.match(renderToStaticMarkup(tree), /Back to Team/);
  walk(tree).find((n) => n.type === "button").props.onClick(); assert.equal(joins, 1);
  const pending = InviteRoomPreview({ ...props, joining: true });
  const button = walk(pending).find((n) => n.type === "button");
  assert.equal(button.props["aria-disabled"], true); button.props.onClick(); assert.equal(joins, 1);
  assert.match(renderToStaticMarkup(pending), /Joining…/);
});
