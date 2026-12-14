#!/usr/bin/env node
// Bans code patterns that have caused security bugs, in favour of one safe helper each:
//
//   temp files      os.tmpdir(), a '/tmp' path          makeTempDir() (scripts/lib/safe-node.mjs; apps/desktop/src/safe.ts)
//   regex building  new RegExp(<a value>)               escapeRegExp() around every interpolated part
//                                                       (defined only in HELPERS.regexp, so it cannot drift)
//   HTML sinks      .innerHTML/.outerHTML/.srcdoc =, insertAdjacentHTML, dangerouslySetInnerHTML, document.write
//                                                       build DOM nodes or React elements
//   processes       child_process exec/execSync (a shell command string), a `shell:` option that is not false
//                                                       execFile/spawn with an argument array
//   code from data  eval(), new Function()              none
//   decompression   zlib inflate/gunzip/unzip/brotli without maxOutputLength, new DecompressionStream,
//                   pdf-lib's decodePDFRawStream, fflate, pako
//                                                       inflateBounded/decodePdfStream (@nb/markup/inflate), inflateZlib (@nb/model3d)
//
// Two stages, so the check stays fast but exact: a cheap regex finds the files, and the places in
// them, that could hold a finding; tree-sitter parses only those files, and each place is judged from
// the syntax tree around it (a real call, construction or assignment, with the callee resolved through
// its import), so a word in a comment or a string is never a finding.
//
// A use that is safe for a reason the scanner cannot see is marked on its line or the line above:
//   // unsafe-ok: <why this one is safe>
// The reason is required, and a marker that covers no finding fails too, so the list stays honest.
// Every finding and every exception is printed; any unmarked finding exits 1.
//
//   pnpm check:unsafe
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Language, Parser } from 'web-tree-sitter';
import { escapeRegExp } from './lib/safe-node.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);

/** Source files the scanner reads; files under these folders are skipped. */
export const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
export const SKIP = /(^|\/)(node_modules|dist|dist-electron|generated|fixtures)\//;

/** The files that are the safe helper for a rule, so may do the raw thing. */
export const HELPERS = {
  tmp: ['scripts/lib/safe-node.mjs', 'apps/desktop/src/safe.ts'],
  // the only places escapeRegExp may be defined (one per environment the import rules separate)
  regexp: ['scripts/lib/safe-node.mjs', 'apps/desktop/src/safe.ts', 'packages/i18n/src/escapeRegExp.ts', 'packages/sheets/src/escapeRegExp.ts'],
  decompress: ['packages/markup/src/inflateBounded.ts', 'packages/model3d/src/inflate.ts'],
};


const MARK = /^(?:\/\/|\/\*)\s*unsafe-ok:(.*?)(?:\*\/)?$/s;
const ZLIB_DECOMPRESS = new Set([
  'inflate', 'inflateSync', 'inflateRaw', 'inflateRawSync', 'gunzip', 'gunzipSync', 'unzip', 'unzipSync',
  'brotliDecompress', 'brotliDecompressSync', 'createInflate', 'createInflateRaw', 'createGunzip', 'createUnzip', 'createBrotliDecompress',
]);

let parsers;
/** Loads the TypeScript and TSX grammars once. TSX also parses plain JavaScript and JSX. */
export async function loadParsers() {
  if (parsers) return parsers;
  await Parser.init();
  const load = async (name) => {
    const p = new Parser();
    p.setLanguage(await Language.load(require.resolve(`tree-sitter-typescript/${name}.wasm`)));
    return p;
  };
  parsers = { ts: await load('tree-sitter-typescript'), tsx: await load('tree-sitter-tsx') };
  return parsers;
}

/** The text a string literal holds (quotes dropped, escapes left as written). */
const stringValue = (node) => node.text.slice(1, -1);
const unparen = (node) => {
  while (node && /^(parenthesized_expression|non_null_expression|as_expression|satisfies_expression)$/.test(node.type)) node = node.namedChildren[0];
  return node;
};
const propName = (node) => (node?.type === 'member_expression' ? node.childForFieldName('property')?.text : undefined);

/**
 * Names that a module is bound to in this file: `ns` (import * as x, import x, x = require(...)) and
 * `named` (local name → exported name, from import { a as b } or const { a: b } = require(...)).
 */
function bindings(imports, declarations, sources) {
  const ns = new Set();
  const named = new Map();
  for (const node of imports) {
    const source = node.childForFieldName('source');
    if (!source || !sources.test(stringValue(source))) continue;
    const clause = node.namedChildren.find((c) => c.type === 'import_clause');
    for (const c of clause?.namedChildren ?? []) {
      if (c.type === 'identifier') ns.add(c.text);
      else if (c.type === 'namespace_import') ns.add(c.namedChildren.find((x) => x.type === 'identifier')?.text);
      else if (c.type === 'named_imports') {
        for (const spec of c.namedChildren.filter((x) => x.type === 'import_specifier')) {
          const name = spec.childForFieldName('name')?.text;
          named.set(spec.childForFieldName('alias')?.text ?? name, name);
        }
      }
    }
  }
  for (const decl of declarations) {
    let value = unparen(decl.childForFieldName('value'));
    if (value?.type === 'await_expression') value = unparen(value.namedChildren[0]);
    if (value?.type !== 'call_expression') continue;
    const fn = value.childForFieldName('function');
    if (!fn || (fn.text !== 'require' && fn.type !== 'import')) continue;
    const arg = value.childForFieldName('arguments')?.namedChildren[0];
    if (arg?.type !== 'string' || !sources.test(stringValue(arg))) continue;
    const name = decl.childForFieldName('name');
    if (name?.type === 'identifier') ns.add(name.text);
    else if (name?.type === 'object_pattern') {
      for (const p of name.namedChildren) {
        if (p.type === 'shorthand_property_identifier_pattern') named.set(p.text, p.text);
        else if (p.type === 'pair_pattern') named.set(p.childForFieldName('value')?.text, p.childForFieldName('key')?.text);
      }
    }
  }
  return { ns, named };
}

/** The exported name a callee stands for when it comes from the bound module, else undefined. */
function resolveCallee(fn, { ns, named }) {
  fn = unparen(fn);
  if (fn?.type === 'identifier') return named.get(fn.text);
  if (fn?.type === 'member_expression') {
    const obj = unparen(fn.childForFieldName('object'));
    if (obj?.type === 'identifier' && ns.has(obj.text)) return propName(fn);
  }
  return undefined;
}

/** The value a `const NAME = ...` in this file was given, or undefined (not found, or not a const). */
function constValue(root, src, name) {
  for (const m of src.matchAll(new RegExp(`\\bconst\\s+${escapeRegExp(name)}\\b`, 'g'))) {
    const id = root.descendantForIndex(m.index + m[0].length - name.length, m.index + m[0].length);
    const decl = id.parent;
    if (decl?.type === 'variable_declarator' && same(decl.childForFieldName('name'), id)) return decl.childForFieldName('value');
  }
  return undefined;
}

/** A number: a numeric literal, a `.length`, or arithmetic on numbers. */
function numeric(node) {
  node = unparen(node);
  if (!node) return false;
  if (node.type === 'number') return true;
  if (node.type === 'member_expression') return propName(node) === 'length';
  if (node.type === 'unary_expression') return numeric(node.namedChildren[0]);
  if (node.type === 'binary_expression') {
    return /^[-+*/%]$/.test(node.childForFieldName('operator')?.text ?? '') && numeric(node.childForFieldName('left')) && numeric(node.childForFieldName('right'));
  }
  return false;
}

/**
 * True when an expression is safe inside a RegExp pattern: a literal; a number; escapeRegExp(...);
 * another pattern's `.source`; a `const` in this file whose value is itself safe; or `+`, `??`, `||`,
 * `a ? b : c`, templates, String.raw and [...].join() built only from those. `ctx` is { root, src } of the file.
 */
export function safePattern(node, ctx, seen = new Map()) {
  node = unparen(node);
  if (!node) return true;
  const safe = (n) => safePattern(n, ctx, seen);
  switch (node.type) {
    case 'string':
    case 'regex':
    case 'number':
      return true;
    case 'template_string':
      return node.namedChildren.filter((c) => c.type === 'template_substitution').every((t) => safe(t.namedChildren[0]));
    case 'binary_expression': {
      const op = node.childForFieldName('operator')?.text;
      // a + b joins two safe parts; a ?? b and a || b give one of them
      return numeric(node) || (/^(\+|\?\?|\|\|)$/.test(op ?? '') && safe(node.childForFieldName('left')) && safe(node.childForFieldName('right')));
    }
    case 'ternary_expression':
      return safe(node.childForFieldName('consequence')) && safe(node.childForFieldName('alternative'));
    case 'identifier': {
      if (!ctx) return false;
      // seen: name -> verdict (false while it is being worked out, so a cycle is unsafe)
      if (!seen.has(node.text)) {
        seen.set(node.text, false);
        const value = constValue(ctx.root, ctx.src, node.text);
        seen.set(node.text, value != null && safe(value));
      }
      return seen.get(node.text);
    }
    case 'new_expression':
    case 'call_expression': {
      const fn = unparen(node.childForFieldName(node.type === 'new_expression' ? 'constructor' : 'function'));
      const args = node.childForFieldName('arguments');
      if (fn?.text === 'escapeRegExp' || propName(fn) === 'escapeRegExp') return true;
      // RegExp(<safe>) is a safe pattern too (for its .source)
      if (fn?.text === 'RegExp') return safe(args?.namedChildren[0]);
      // String.raw`...` whose every substitution is safe
      if (fn?.text === 'String.raw') return safe(args);
      // [...].join('|') of safe parts, or xs.map(escapeRegExp).join('|') (any map whose callback returns a safe part)
      if (propName(fn) === 'join') {
        const list = unparen(fn.childForFieldName('object'));
        const sep = args?.namedChildren[0];
        if (sep && !safe(sep)) return false;
        if (list?.type === 'array') return list.namedChildren.every(safe);
        if (list?.type === 'call_expression' && propName(unparen(list.childForFieldName('function'))) === 'map') {
          const cb = unparen(list.childForFieldName('arguments')?.namedChildren[0]);
          if (cb?.text === 'escapeRegExp') return true;
          const body = cb?.type === 'arrow_function' ? cb.childForFieldName('body') : null;
          return !!body && body.type !== 'statement_block' && safe(body);
        }
        return false;
      }
      return false;
    }
    case 'member_expression':
      if (propName(node) === 'length') return true;
      // `<a pattern>.source`: a regex literal, or a const holding one
      return propName(node) === 'source' && safe(node.childForFieldName('object'));
    default:
      return false;
  }
}

/**
 * Where to look: every word a rule is about, every '/tmp' string start, every module name a rule
 * resolves callees through, and every marker. Each hit is then checked against the syntax tree, so a
 * word in a comment or a string is never a finding, and nothing else in the file is visited.
 */
const HIT = /\b(RegExp|escapeRegExp|eval|Function|tmpdir|exec|execSync|insertAdjacentHTML|write|writeln|DecompressionStream|decodePDFRawStream|innerHTML|outerHTML|srcdoc|dangerouslySetInnerHTML|shell|inflate|inflateSync|inflateRaw|inflateRawSync|gunzip|gunzipSync|unzip|unzipSync|brotliDecompress|brotliDecompressSync|createInflate|createInflateRaw|createGunzip|createUnzip|createBrotliDecompress)\b|['"`]\/tmp\b|['"](?:node:)?(?:child_process|zlib|os)['"]|['"]pdf-lib['"]|['"](?:fflate|pako)[/'"]|unsafe-ok/g;

/** Stage 1: a file that matches none of these cannot hold a finding or a marker, and is not parsed. */
const CANDIDATE = /\bRegExp\s*\(|escapeRegExp|\beval\s*\(|\bFunction\s*\(|tmpdir|\/tmp\b|innerHTML|outerHTML|srcdoc|insertAdjacentHTML|dangerouslySetInnerHTML|document\s*\.\s*write|DecompressionStream|decodePDFRawStream|\bshell\b\s*[:,}]|\bzlib\b|fflate|pako|unsafe-ok|child_process/;
export const isCandidate = (src) => CANDIDATE.test(src);

const same = (a, b) => a && b && a.id === b.id;

/** The import_statement or `x = require(...)` / `x = await import(...)` declarator around a module-name string. */
function importOf(str) {
  const p = str.parent;
  if (p?.type === 'import_statement') return { imp: p };
  if (p?.type !== 'arguments') return {};
  let up = p.parent; // call_expression
  while (up && (up.type === 'call_expression' || up.type === 'await_expression' || up.type === 'parenthesized_expression')) up = up.parent;
  return up?.type === 'variable_declarator' ? { decl: up } : {};
}

/**
 * Findings in one parsed file, [{ rule, line, message }] before markers apply, and its unsafe-ok
 * markers [{ line, reason }]. `file` is the repository-relative path, for the helper allow-list.
 */
export function scanTree(file, src, tree) {
  const found = [];
  const marks = [];
  const flag = (rule, node, message) => {
    if (!(HELPERS[rule] ?? []).includes(file)) found.push({ rule, line: node.startPosition.row + 1, message });
  };
  const words = [];
  const imports = [];
  const declarations = [];
  const root = tree.rootNode;
  for (const m of src.matchAll(HIT)) {
    const node = root.descendantForIndex(m.index, m.index + m[0].length);
    if (m[0] === 'unsafe-ok') {
      if (node.type === 'comment' && node.startIndex <= m.index) {
        const mark = MARK.exec(node.text.trim());
        if (mark) marks.push({ line: node.startPosition.row + 1, reason: mark[1].trim() });
      }
    } else if (m[1]) {
      words.push({ word: node, name: m[1] });
    } else {
      // a string: '/tmp...', or a module name
      const str = node.type === 'string_fragment' ? node.parent : node;
      if (str?.type !== 'string' && str?.type !== 'template_string') continue;
      if (str.startIndex !== m.index) continue;
      const value = stringValue(str);
      if (/^\/tmp(\/|$)/.test(value)) {
        flag('tmp', str, "a '/tmp' path: use makeTempDir() for a private folder with a unique name");
        continue;
      }
      const { imp, decl } = importOf(str);
      if (imp) imports.push(imp);
      if (decl) declarations.push(decl);
      const loader = str.parent?.type === 'arguments' && /^(require|import)$/.test(str.parent.parent?.childForFieldName('function')?.text ?? '');
      if ((imp || decl || loader) && /^(fflate|pako)(\/|$)/.test(value)) {
        flag('decompress', imp ?? decl ?? str, 'fflate/pako inflate without a size limit: use inflateBounded() from @nb/markup/inflate');
      }
    }
  }
  const bound = (sources) => bindings(imports, declarations, sources);
  const processes = bound(/^(node:)?child_process$/);
  const zlib = bound(/^(node:)?zlib$/);
  const pdfLib = bound(/^pdf-lib$/);
  const os = bound(/^(node:)?os$/);

  // A callee imported under another name (import { exec as run }) is found by its local name.
  for (const b of [processes, zlib, pdfLib, os]) {
    for (const [local, name] of b.named) {
      if (!local || local === name) continue;
      for (const m of src.matchAll(new RegExp(`(?<![\\w$])${escapeRegExp(local)}(?![\\w$])`, 'g'))) {
        words.push({ word: root.descendantForIndex(m.index, m.index + local.length), name });
      }
    }
  }

  for (const { word, name } of words) {
    const parent = word.parent;
    if (!parent) continue;
    // `name` as an object key or a JSX attribute
    const spawns = processes.ns.size > 0 || processes.named.size > 0;
    if (word.type === 'shorthand_property_identifier' && name === 'shell' && spawns) {
      flag('exec', word, 'shell option: run the program with an argument array and no shell');
      continue;
    }
    if (parent.type === 'pair' && same(parent.childForFieldName('key'), word)) {
      if (name === 'dangerouslySetInnerHTML') flag('html', parent, 'dangerouslySetInnerHTML: render React elements instead');
      if (name === 'shell' && spawns && parent.childForFieldName('value')?.text !== 'false') {
        flag('exec', parent, 'shell option: run the program with an argument array and no shell');
      }
      continue;
    }
    if (parent.type === 'jsx_attribute' && name === 'dangerouslySetInnerHTML') {
      flag('html', parent, 'dangerouslySetInnerHTML: render React elements instead');
      continue;
    }
    if (word.type !== 'identifier' && word.type !== 'property_identifier') continue;
    if (name === 'escapeRegExp' && /^(function_declaration|variable_declarator|method_definition)$/.test(parent.type) && same(parent.childForFieldName('name'), word)) {
      flag('regexp', parent, 'escapeRegExp defined here: import the shared one (see HELPERS.regexp in scripts/check-unsafe.mjs)');
      continue;
    }
    // the callee: `name` itself, or the member expression `x.name`
    const callee = parent.type === 'member_expression' && same(parent.childForFieldName('property'), word) ? parent : word;
    let outer = callee.parent;
    while (outer?.type === 'parenthesized_expression') outer = outer.parent;
    if (!outer) continue;
    if ((outer.type === 'assignment_expression' || outer.type === 'augmented_assignment_expression') && callee !== word) {
      if (same(outer.childForFieldName('left'), callee) && /^(innerHTML|outerHTML|srcdoc)$/.test(name)) {
        flag('html', outer, `.${name} assignment: build DOM nodes (textContent, createElement) instead`);
      }
      continue;
    }
    const isNew = outer.type === 'new_expression';
    if (!isNew && outer.type !== 'call_expression') continue;
    if (!same(unparen(outer.childForFieldName(isNew ? 'constructor' : 'function')), callee)) continue;
    const call = outer;
    const args = call.childForFieldName('arguments');
    const plain = callee === word;
    if (name === 'RegExp' && (plain || callee.text === 'globalThis.RegExp')) {
      if (!safePattern(args?.namedChildren[0], { root, src })) flag('regexp', call, 'RegExp built from a value: wrap each interpolated part in escapeRegExp()');
    } else if (name === 'eval' && plain && !isNew) {
      flag('eval', call, 'eval(): never run code built from data');
    } else if (name === 'Function' && plain) {
      flag('eval', call, 'Function(): never run code built from data');
    } else if (name === 'tmpdir' && (!plain || resolveCallee(callee, os) === 'tmpdir')) {
      flag('tmp', call, 'os.tmpdir(): use makeTempDir() for a private folder with a unique name');
    } else if (name === 'insertAdjacentHTML' && !plain) {
      flag('html', call, 'insertAdjacentHTML: build DOM nodes instead');
    } else if ((name === 'write' || name === 'writeln') && !plain && /(^|\.)document$/.test(callee.childForFieldName('object')?.text ?? '')) {
      flag('html', call, 'document.write: build DOM nodes instead');
    } else if (name === 'DecompressionStream' && isNew) {
      flag('decompress', call, 'DecompressionStream has no size limit: use inflateBounded() from @nb/markup/inflate');
    } else if (name === 'exec' || name === 'execSync') {
      if (resolveCallee(callee, processes) === name) flag('exec', call, `${name}() runs a shell command string: use execFile/spawn with an argument array`);
    } else if (name === 'decodePDFRawStream') {
      if (resolveCallee(callee, pdfLib) === name) flag('decompress', call, 'decodePDFRawStream: use decodePdfStream() from @nb/markup/inflate, which is size-limited');
    } else if (ZLIB_DECOMPRESS.has(name)) {
      if (resolveCallee(callee, zlib) === name && !/\bmaxOutputLength\b/.test(args?.text ?? '')) {
        flag('decompress', call, `zlib ${name}() without maxOutputLength: pass one, or use inflateBounded() from @nb/markup/inflate`);
      }
    }
  }
  return { found: found.sort((a, b) => a.line - b.line), marks };
}

/**
 * Applies the markers. Returns { findings, exceptions, problems }: unmarked findings, marked ones
 * with their reason, and markers with no reason or that cover no finding.
 */
export function applyMarks({ found, marks }) {
  const byLine = new Map(marks.map((m) => [m.line, { ...m, used: false }]));
  const findings = [];
  const exceptions = [];
  for (const f of found) {
    const mark = byLine.get(f.line) ?? byLine.get(f.line - 1);
    if (mark) mark.used = true;
    if (mark?.reason) exceptions.push({ ...f, reason: mark.reason });
    else findings.push(f);
  }
  const problems = [];
  for (const m of byLine.values()) {
    if (!m.reason) problems.push({ line: m.line, message: 'unsafe-ok marker without a reason' });
    else if (!m.used) problems.push({ line: m.line, message: 'unsafe-ok marker that covers no finding: remove it' });
  }
  return { findings, exceptions, problems };
}

/** Scans one file's text, both stages. `file` is its repository-relative path. */
export async function check(file, src) {
  if (!isCandidate(src)) return { findings: [], exceptions: [], problems: [] };
  const { ts, tsx } = await loadParsers();
  const tree = (/\.(ts|mts|cts)$/.test(file) ? ts : tsx).parse(src);
  try {
    return applyMarks(scanTree(file, src, tree));
  } finally {
    tree.delete();
  }
}

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter((f) => SOURCE.test(f) && !SKIP.test(f));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const started = performance.now();
  let bad = 0;
  let parsed = 0;
  const kept = [];
  const files = trackedFiles();
  for (const file of files) {
    let src;
    try {
      src = readFileSync(join(root, file), 'utf8');
    } catch {
      continue; // deleted in the working tree
    }
    if (isCandidate(src)) parsed++;
    const { findings, exceptions, problems } = await check(file, src);
    const lines = src.split('\n');
    for (const f of findings) console.error(`${file}:${f.line}  [${f.rule}] ${f.message}\n    ${lines[f.line - 1].trim().slice(0, 160)}`);
    for (const p of problems) console.error(`${file}:${p.line}  ${p.message}`);
    for (const e of exceptions) kept.push(`${file}:${e.line}  [${e.rule}] ${e.reason}`);
    bad += findings.length + problems.length;
  }
  console.log(`Exceptions (${kept.length}), each marked // unsafe-ok: <reason>:`);
  for (const k of kept) console.log(`  ${k}`);
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`${files.length} files, ${parsed} parsed with tree-sitter, ${seconds} s.`);
  if (bad) {
    console.error(`\n${bad} unsafe pattern(s). Use the safe helper (see the top of scripts/check-unsafe.mjs), or mark a use that is safe with // unsafe-ok: <reason>.`);
    process.exit(1);
  }
  console.log('No unmarked unsafe patterns.');
}
