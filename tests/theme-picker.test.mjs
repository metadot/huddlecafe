import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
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

function themePickerTree() {
  const themes = loadSource("src/lib/themes.ts");
  const { ThemePicker } = loadSource("src/components/workspace/theme-picker.tsx", {
    react: {
      ...React,
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
      useTransition: () => [false, () => {}],
    },
    "next/navigation": { useRouter: () => ({ refresh: () => {} }) },
    "@/lib/themes": themes,
    "@/actions/workspaces": {
      updateMyTheme: async () => ({ success: true }),
      updateWorkspaceTheme: async () => ({ success: true }),
    },
    "@/lib/utils": { cn: (...parts) => parts.flat().filter(Boolean).join(" ") },
    "lucide-react": { Check: () => null, Loader2: () => null },
  });
  return ThemePicker({
    workspaceId: "ws",
    current: null,
    workspaceTheme: "catppuccin-mocha",
  });
}

test("the workspace-default choice shows the default theme's full name without truncation", () => {
  const all = nodes(themePickerTree());
  const button = all.find(
    (node) => node.type === "button" && textOf(node).join(" ").includes("Use workspace default")
  );
  assert.ok(button, "workspace-default button renders");
  assert.ok(
    textOf(button).join(" ").includes("Catppuccin Mocha"),
    "the default theme's name is part of the label"
  );
  // `truncate` forces one line with an ellipsis, which hid the name in the
  // narrow settings column: no label inside the button may carry it.
  const truncated = nodes(button).filter((node) =>
    String(node.props.className ?? "").split(/\s+/).includes("truncate")
  );
  assert.deepEqual(
    truncated.map((node) => textOf(node).join(" ")),
    [],
    "the workspace-default label must be allowed to wrap instead of ellipsizing"
  );
});
