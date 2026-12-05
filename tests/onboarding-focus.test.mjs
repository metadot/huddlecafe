import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

test("removing invite help or a notice returns focus only when its own control held focus", () => {
  const source = readFileSync("src/components/workspace/onboarding-provider.tsx", "utf8");
  const ast = ts.createSourceFile("provider.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const node = ast.statements.find((item) => ts.isFunctionDeclaration(item) && item.name?.text === "useRemovalFocus");
  assert.ok(node, "help and notice removal share the focus rule");
  const compiled = ts.transpileModule(node.getText(ast), {}).outputText;
  let effect, focused = 0;
  const active = {}, elsewhere = {};
  const element = { contains: (target) => target === active };
  const heading = { hasAttribute: () => false, focus: () => { focused++; } };
  let rows = [];
  const document = { activeElement: elsewhere, querySelectorAll: () => rows, querySelector: () => heading };
  const window = { location: { pathname: "/workspace/team" } };
  const hook = new Function("useRef", "useLayoutEffect", "usePathname", "document", "window", `${compiled}; return useRemovalFocus;`)(() => ({ current: element }), (callback) => { effect = callback; }, () => "/workspace/team", document, window);
  hook(true); let cleanup = effect(); cleanup(); assert.equal(focused, 0);
  document.activeElement = active;
  hook(true); cleanup = effect(); cleanup(); assert.equal(focused, 1); assert.equal(heading.tabIndex, -1);
  let nextFocused = 0;
  rows = [element, { querySelector: () => ({ hasAttribute: () => false, focus() { nextFocused++; } }) }];
  hook(true); effect()();
  assert.equal(nextFocused, 1, "a removed notice passes focus to the next qualifying notice");
  assert.equal(focused, 1, "the main heading remains the fallback, not the first choice for a notice");
  window.location.pathname="/admin";hook(true);effect()();assert.equal(nextFocused,1,"navigation owns focus on the incoming page");
});
