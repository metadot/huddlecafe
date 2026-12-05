import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";

// Load the real source tree under Node's test runner, with only the named
// modules stubbed. A stub applies however a module is reached ("@/lib/x" or a
// relative path), so stubbing the database or the network leaves no way round.

const root = process.cwd();
const compiled = new Map();

function compile(filename) {
  if (!compiled.has(filename)) {
    compiled.set(filename, ts.transpileModule(readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
    }).outputText);
  }
  return compiled.get(filename);
}

function resolveFile(base) {
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), base]) {
    if (/\.(ts|tsx|mjs|js)$/.test(candidate) && existsSync(candidate)) return candidate;
  }
  return null;
}

// Loads the real source tree with only the edges stubbed: the database,
// Next's request helpers and the network (LiveKit, push).
export function loader(stubs) {
  const modules = new Map();
  const load = (filename) => {
    if (modules.has(filename)) return modules.get(filename).exports;
    const sourceModule = { exports: {} };
    modules.set(filename, sourceModule);
    const nodeRequire = createRequire(filename);
    const localRequire = (name) => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      const base = name.startsWith("@/") ? path.join(root, "src", name.slice(2))
        : name.startsWith(".") ? path.resolve(path.dirname(filename), name) : null;
      const file = base && resolveFile(base);
      // A stub applies however the module is reached, relative paths included.
      const alias = file && `@/${path.relative(path.join(root, "src"), file).replace(/(\/index)?\.tsx?$/, "")}`;
      if (alias && Object.hasOwn(stubs, alias)) return stubs[alias];
      if (file && /\.tsx?$/.test(file)) return load(file);
      return nodeRequire(file ?? name);
    };
    new Function("require", "module", "exports", compile(filename))(localRequire, sourceModule, sourceModule.exports);
    return sourceModule.exports;
  };
  return (relativePath) => load(path.join(root, relativePath));
}

