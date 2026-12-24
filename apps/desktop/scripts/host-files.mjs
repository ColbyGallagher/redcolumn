// Parts of build-host.mjs that have tests of their own (services/server/src/hostBundle.test.ts).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';

/** The folder in dist/ the bundle is written to. Not one tsc writes: src/host compiles to dist/host. */
export const BUNDLE_DIR = 'host-server';

/** Copies the .sql files with LF line endings. */
export function copyMigrations(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from).filter((f) => f.endsWith('.sql'))) {
    // The server accepts either line ending, but the app should ship the same files wherever it is
    // built.
    const sql = readFileSync(join(from, name), 'utf8').replaceAll('\r\n', '\n');
    writeFileSync(join(to, name), sql);
  }
}

/**
 * Loads by a name worked out at run time that are known never to reach outside the bundle, each as
 * it is written there. Changing the code around one makes it a failure again, to be looked at.
 */
const COMPUTED_ALLOWED = new Set([
  // pino looking for a log transport's module. Only for the `transport` option, which the server
  // does not set (services/server/src/logger.ts).
  'createRequire(filePath === "node:repl" ? process.cwd() + sep : filePath).resolve(origin)',
]);

/** Calls `visit` on every node of a parsed tree. */
function walk(node, visit) {
  if (Array.isArray(node)) return node.forEach((child) => walk(child, visit));
  if (typeof node?.type === 'string') visit(node);
  if (node && typeof node === 'object') Object.values(node).forEach((child) => walk(child, visit));
}

const keyOf = (node) => node?.name ?? node?.value;

/**
 * The names `code` loads or resolves that are neither relative nor part of Node: Node would look for
 * each in every folder above the install. Where a name is worked out at run time, the whole
 * expression is listed. A loading function that is handed on as a value is not followed. `parse` is
 * Vite's `parseAst`.
 */
export function bareImports(code, parse) {
  const tree = parse(code);
  // `createRequire` and `require` under every name the code gives them.
  const factories = new Set(['createRequire']);
  const loaders = new Set(['require', '__require']);
  const isFactory = (node) => factories.has(node?.name ?? keyOf(node?.property));
  const isLoader = (node) => loaders.has(node?.name) || (node?.type === 'CallExpression' && isFactory(node.callee));
  walk(tree, (node) => {
    if (node.type === 'ImportSpecifier' && keyOf(node.imported) === 'createRequire') factories.add(node.local.name);
    if (node.type === 'Property' && keyOf(node.key) === 'createRequire') factories.add(node.value.name);
    let to, from;
    if (node.type === 'VariableDeclarator') [to, from] = [node.id, node.init];
    if (node.type === 'AssignmentExpression') [to, from] = [node.left, node.right];
    if (!to?.name || !from) return;
    if (isFactory(from)) factories.add(to.name);
    else if (isLoader(from)) loaders.add(to.name);
  });

  const found = new Set();
  walk(tree, (node) => {
    let source;
    if (/^(Import|Export\w*)Declaration$|^ImportExpression$/.test(node.type)) source = node.source;
    else if (node.type === 'CallExpression') {
      const { callee } = node;
      const method = callee.type === 'MemberExpression' ? keyOf(callee.property) : undefined;
      const resolves = method === 'resolve' && (isLoader(callee.object) || callee.object.type === 'MetaProperty');
      // `module.require` and `Module._load`, however they are reached.
      if (isLoader(callee) || resolves || method === 'require' || method === '_load') source = node.arguments[0];
    }
    if (!source) return;
    const name = source.type === 'TemplateLiteral' && !source.expressions.length ? source.quasis[0].value.cooked : source.value;
    if (typeof name !== 'string') {
      const expression = code.slice(node.start, node.end);
      if (!COMPUTED_ALLOWED.has(expression)) found.add(expression);
    } else if (!/^(node:|\.\.?\/)/.test(name) && !builtinModules.includes(name)) found.add(name);
  });
  return [...found];
}
