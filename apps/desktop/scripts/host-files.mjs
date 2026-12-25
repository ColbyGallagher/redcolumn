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
 * Loads that are known never to reach outside the bundle, each as it is written there: the whole
 * expression, whether the name in it is written out or worked out at run time. Changing the code
 * around one makes it a failure again, to be looked at.
 */
const ALLOWED = new Set([
  // The server's thread for reading PDFs: pdfWorker.mjs beside the bundle (services/server/src/pdfJob.ts).
  'new Worker(workerUrl)',
  // pino looking for a log transport's module. Only for the `transport` option, which the server
  // does not set (services/server/src/logger.ts).
  'createRequire(filePath === "node:repl" ? process.cwd() + sep : filePath).resolve(origin)',
  // pino's thread for a log transport (thread-stream), for the same option. Only a worker's file is
  // listed, not the options it is given.
  'new Worker(("__bundlerPathsOverrides" in globalThis ? globalThis.__bundlerPathsOverrides : {})["thread-stream-worker"] || join(__dirname, "lib", "worker.js"))',
]);

/** Calls `visit` on every node of a parsed tree. */
function walk(node, visit) {
  if (Array.isArray(node)) return node.forEach((child) => walk(child, visit));
  if (typeof node?.type === 'string') visit(node);
  if (node && typeof node === 'object') Object.values(node).forEach((child) => walk(child, visit));
}

const keyOf = (node) => node?.name ?? node?.value;

/** What `(x)` and `(0, x)` stand for. */
function unwrap(node) {
  if (node?.type === 'ParenthesizedExpression') return unwrap(node.expression);
  return node?.type === 'SequenceExpression' ? unwrap(node.expressions.at(-1)) : node;
}

/**
 * The names `code` loads or resolves that are neither relative nor part of Node: Node would look for
 * each in every folder above the install. Where a name is worked out at run time, the whole
 * expression is listed. Names are followed across the whole file, whatever their scope, and a loading
 * function that is handed on as an argument or a property is not. `parse` is Vite's `parseAst`.
 */
export function bareImports(code, parse, allowed = ALLOWED) {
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
    if (node.type === 'VariableDeclarator') [to, from] = [node.id, unwrap(node.init)];
    if (node.type === 'AssignmentExpression') [to, from] = [node.left, unwrap(node.right)];
    // `const { resolve } = require` and `= import.meta`.
    if (to?.type === 'ObjectPattern' && (isLoader(from) || from?.type === 'MetaProperty')) {
      for (const property of to.properties) if (keyOf(property.key) === 'resolve') loaders.add(property.value.name);
    }
    if (!to?.name || !from) return;
    if (isFactory(from)) factories.add(to.name);
    else if (isLoader(from)) loaders.add(to.name);
  });

  const found = new Set();
  walk(tree, (node) => {
    let source;
    if (/^(Import|Export\w*)Declaration$|^ImportExpression$/.test(node.type)) source = node.source;
    else if (node.type === 'NewExpression') {
      const callee = unwrap(node.callee);
      if ((callee.name ?? keyOf(callee.property)) === 'Worker') source = node.arguments[0];
    } else if (node.type === 'CallExpression') {
      const callee = unwrap(node.callee);
      const method = callee.type === 'MemberExpression' ? keyOf(callee.property) : undefined;
      const resolves = method === 'resolve' && (isLoader(callee.object) || callee.object.type === 'MetaProperty');
      // `module.require` and `Module._load`, however they are reached.
      if (isLoader(callee) || resolves || method === 'require' || method === '_load') source = node.arguments[0];
      else if (method === 'dlopen') source = node.arguments[1];
      else if ((method === 'call' || method === 'apply') && (isLoader(callee.object) || keyOf(callee.object.property) === 'require')) {
        source = node.arguments[1];
        if (method === 'apply' && source?.type === 'ArrayExpression') source = source.elements[0];
      }
    }
    if (!source) return;
    const name = source.type === 'TemplateLiteral' && !source.expressions.length ? source.quasis[0].value.cooked : source.value;
    if (typeof name === 'string' && (/^(node:|\.\.?\/)/.test(name) || builtinModules.includes(name))) return;
    const text = (part) => code.slice(part.start, part.end);
    const expression = node.type === 'NewExpression' ? `new Worker(${text(source)})` : text(node);
    if (!allowed.has(expression)) found.add(typeof name === 'string' ? name : expression);
  });
  return [...found];
}

/** The names of the DLLs a 64-bit Windows executable or DLL imports, including delay-loaded ones. */
export function peImports(bytes) {
  const pe = bytes.readUInt32LE(0x3c);
  if (bytes.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('Not a Windows executable or library.');
  const sections = bytes.readUInt16LE(pe + 6);
  const optional = pe + 24;
  if (bytes.readUInt16LE(optional) !== 0x20b) throw new Error('Not a 64-bit executable or library.');
  const table = optional + bytes.readUInt16LE(pe + 20);
  const map = [];
  for (let i = 0; i < sections; i++) {
    const s = table + i * 40;
    map.push({ address: bytes.readUInt32LE(s + 12), size: Math.max(bytes.readUInt32LE(s + 8), bytes.readUInt32LE(s + 16)), offset: bytes.readUInt32LE(s + 20) });
  }
  const offsetOf = (rva) => {
    const s = map.find((x) => rva >= x.address && rva < x.address + x.size);
    if (!s) throw new Error('The import table points outside the file.');
    return rva - s.address + s.offset;
  };
  const names = [];
  // Data directory 1 is the import table (20-byte entries, name at 12); 13 is the delay-load table.
  for (const [index, stride, nameAt] of [[1, 20, 12], [13, 32, 4]]) {
    const rva = bytes.readUInt32LE(optional + 112 + index * 8);
    if (!rva) continue;
    for (let at = offsetOf(rva); ; at += stride) {
      const name = bytes.readUInt32LE(at + nameAt);
      if (!name) break;
      const start = offsetOf(name);
      names.push(bytes.toString('latin1', start, bytes.indexOf(0, start)).toLowerCase());
    }
  }
  return names;
}

/**
 * What a native file of the Windows x64 bundle may import. First, what every Windows 10 and 11 has,
 * with the Universal CRT (api-ms-win-*): a list on purpose. Then node.exe, the process that loads it.
 * Last, the two Visual C++ runtime files that argon2 needs and a clean PC may lack. They are not
 * shipped here: the PostgreSQL package downloaded when hosting is set up has them in its `bin`, and
 * hosting never runs without it. So whatever starts the server or an admin task must put that folder
 * first on PATH and make it the working folder: the working folder is searched before PATH, and a
 * `;` in the folder's name breaks a PATH entry.
 */
const IMPORTABLE = /^((advapi32|bcryptprimitives|kernel32|ntdll)\.dll|(api|ext)-ms-win-.*|node\.exe|vcruntime140(_1)?\.dll)$/;

/** Fails if a native file under `dir` imports anything else. */
export function checkNativeImports(dir) {
  for (const file of readdirSync(dir, { recursive: true }).filter((name) => /\.(node|dll)$/i.test(name))) {
    const others = peImports(readFileSync(join(dir, file))).filter((name) => !IMPORTABLE.test(name));
    if (others.length) throw new Error(`${file} imports ${others.join(', ')}, which a PC may lack (host-files.mjs).`);
  }
}
