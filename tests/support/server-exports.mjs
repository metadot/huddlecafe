import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// The server actions and route handlers in src/, read with the TypeScript
// parser so formatting cannot hide one. tests/action-auth.test.mjs checks each
// one asks who is calling; tests/status-walk.test.mjs walks each one through
// every workspace state.

const SIGNS_IN = new Set(["getCurrentUser", "getCurrentSession"]);

export const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
// Route segment config Next reads from a route file; not handlers.
export const ROUTE_CONFIG = new Set(["runtime", "dynamic", "revalidate", "fetchCache", "preferredRegion", "maxDuration"]);

export function files(dir, pattern) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) found.push(...files(file, pattern));
    else if (pattern.test(name)) found.push(path.relative(process.cwd(), file));
  }
  return found.sort();
}

const isExported = (node) => ts.getModifiers?.(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
const isAsync = (node) => ts.getModifiers?.(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;

// The names of the functions a body calls directly.
function calledNames(body) {
  const names = new Set();
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) names.add(node.expression.text);
    ts.forEachChild(node, visit);
  };
  if (body) visit(body);
  return names;
}

// Every export of a source file: its functions with what they call, and the
// names of anything else exported (constants, re-exports, defaults).
export function exportsOf(file) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const functions = new Map();
  const local = new Map();
  const other = [];
  for (const node of source.statements) {
    if (ts.isFunctionDeclaration(node) && !node.name && isExported(node)) {
      other.push("an anonymous default export");
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      const entry = { async: isAsync(node), calls: calledNames(node.body) };
      local.set(node.name.text, entry);
      if (isExported(node)) functions.set(node.name.text, entry);
    } else if (ts.isVariableStatement(node) && isExported(node)) {
      for (const declaration of node.declarationList.declarations) other.push(declaration.name.getText(source));
    } else if ((ts.isExportDeclaration(node) && !node.isTypeOnly) || ts.isExportAssignment(node)) {
      other.push(node.getText(source).slice(0, 60));
    }
  }
  return { functions, local, other, source };
}

// A "use server" directive, read from the parsed file so a licence comment
// above it does not hide the file: at the top of the file, or at the top of
// any function body (an inline server action).
export function serverDirectives(file) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const isDirective = (statement) => ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression)
    && statement.expression.text === "use server";
  const prologue = (statements) => {
    for (const statement of statements) {
      if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) return false;
      if (isDirective(statement)) return true;
    }
    return false;
  };
  let inline = 0;
  const visit = (node) => {
    if (ts.isFunctionLike(node) && node.body && ts.isBlock(node.body) && prologue(node.body.statements)) inline++;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { file: prologue(source.statements), inline };
}

// Whether a function signs the caller in, itself or through a function in the
// same file that does (resolveWorkspace asks getWorkspace).
export function signsIn(name, local, seen = new Set()) {
  if (seen.has(name)) return false;
  seen.add(name);
  const entry = local.get(name);
  if (!entry) return false;
  for (const called of entry.calls) {
    if (SIGNS_IN.has(called)) return true;
    if (local.has(called) && signsIn(called, local, seen)) return true;
  }
  return false;
}

/** Every "use server" file under src/, as repo-relative paths. */
export function actionFiles(root = process.cwd()) {
  return files(path.join(root, "src"), /\.(ts|tsx)$/).filter((file) => serverDirectives(file).file);
}

/** Every route handler file under src/app, as repo-relative paths. */
export function routeFiles(root = process.cwd()) {
  return files(path.join(root, "src/app"), /^route\.(ts|tsx)$/);
}

/**
 * Every exported action by name, and every route handler as "<METHOD> <route>",
 * the route being its directory under src/app/api (or under src/app outside it).
 */
export function serverEntryPoints(root = process.cwd()) {
  const actions = actionFiles(root).flatMap((file) => [...exportsOf(file).functions.keys()]);
  const routes = routeFiles(root).flatMap((file) => {
    const route = path.relative(path.join(root, "src/app"), path.dirname(path.resolve(root, file))).replace(/^api\//, "");
    return [...exportsOf(file).functions.keys()].filter((name) => HTTP_METHODS.has(name)).map((name) => `${name} ${route}`);
  });
  return { actions, routes };
}
