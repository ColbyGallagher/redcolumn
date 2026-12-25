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
 * The names `code` imports or requires that are neither relative nor part of Node: Node would look for
 * each in every folder above the install. A name worked out at run time is not seen. `parse` is
 * Vite's `parseAst`.
 */
export function bareImports(code, parse) {
  const found = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node?.type !== 'string') return;
    let source;
    if (/^(Import|Export\w*)Declaration$|^ImportExpression$/.test(node.type)) source = node.source;
    else if (node.type === 'CallExpression') {
      const { callee } = node;
      const loads = ['require', '__require'].includes(callee.name) || callee.callee?.name === 'createRequire';
      if (loads) source = node.arguments[0];
    }
    const name = source?.type === 'TemplateLiteral' && !source.expressions.length ? source.quasis[0].value.cooked : source?.value;
    if (typeof name === 'string' && !/^(node:|\.\.?\/)/.test(name) && !builtinModules.includes(name)) found.add(name);
    Object.values(node).forEach(visit);
  };
  visit(parse(code));
  return [...found];
}
