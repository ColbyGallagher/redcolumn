#!/usr/bin/env node
// Ratchet on undocumented commands: every command in apps/web/src/commands/appCommands.ts should be
// named in the help (apps/web/public/help/pages), outside the machine-written command list.
//
// A command counts as documented when its menu label appears in a help page in one of the ways the
// help writes it: in bold (**Stapler…**), or at the end of a menu path ({{File > Stapler…}}).
// scripts/help-coverage-baseline.json lists the commands that were not documented when this check
// was added. A command that is undocumented and not in that list (a new command) fails the check:
// write it up in a help page. When a listed command gets documented, delete it from the list too,
// so the list only shrinks. The check also fails when a help page is missing from toc.js, or toc.js
// names a page that does not exist.
//
//   pnpm check:help-coverage
//   pnpm check:help-coverage --base <ref>   also fail if the list gained an id since <ref> (CI, on PRs)
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const LIST = 'scripts/help-coverage-baseline.json';
const HELP = join(root, 'apps/web/public/help');
/** Pages written from the command table, which name every command and so say nothing. */
const GENERATED = new Set(['mcp-command-list']);

/** [{ id, label }] for each `cmd('id', 'Group', msg('Label'), ...)` in appCommands.ts. */
export function parseCommands(source) {
  const out = [];
  const re = /\bcmd\(\s*'([\w.]+)'\s*,\s*'[^']*'\s*,\s*msg\(\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g;
  for (let m; (m = re.exec(source)); ) out.push({ id: m[1], label: (m[2] ?? m[3]).replace(/\\(.)/g, '$1') });
  return out;
}

/** The label as the help would write it: no ellipsis, no "(Experimental)" tag. */
export function helpName(label) {
  return label.replace(/\s*\(Experimental\)\s*$/, '').replace(/[….]+$/, '').trim();
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * True when `pages` (Markdown) names the command by its label: in bold, as one of several in a bold
 * run (**Same Width / Same Height**), or at the end of a menu path.
 */
export function isDocumented(label, pages) {
  const name = helpName(label).toLowerCase();
  const menu = new RegExp(String.raw`>\s*${escape(name)}(?:…|\.\.\.)?\s*\}\}`, 'i');
  if (menu.test(pages)) return true;
  for (const m of pages.matchAll(/\*\*([^*\n]+)\*\*/g)) {
    for (const part of m[1].split(/\s+\/\s+|,\s*/)) if (helpName(part).toLowerCase() === name) return true;
  }
  return false;
}

/** Ids of the pages in toc.js, and of the Markdown files: each should be in both. */
export function tocIds(toc) {
  return [...toc.matchAll(/\bid:\s*'([\w-]+)'/g)].map((m) => m[1]);
}

/** What changed against the baseline: new undocumented commands (fail) and listed ones now documented (fail: tidy the list). */
export function compareBaseline(undocumented, baseline) {
  const listed = new Set(baseline);
  const now = new Set(undocumented);
  return {
    added: undocumented.filter((id) => !listed.has(id)).sort(),
    resolved: baseline.filter((id) => !now.has(id)).sort(),
  };
}

/** Ids in `baseline` that the base branch's list does not have: someone refilled it. */
export function refilled(baseline, baseBaseline) {
  const before = new Set(baseBaseline);
  return baseline.filter((id) => !before.has(id)).sort();
}

/** The base branch's list, or null if it has none yet. Throws if `ref` cannot be read. */
function listAt(ref) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('rev-parse', '--verify', `${ref}^{commit}`);
  if (!git('ls-tree', '--name-only', ref, '--', LIST).trim()) return null;
  return JSON.parse(git('show', `${ref}:${LIST}`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const commands = parseCommands(readFileSync(join(root, 'apps/web/src/commands/appCommands.ts'), 'utf8'));
  const files = readdirSync(join(HELP, 'pages')).filter((f) => f.endsWith('.md'));
  const pages = files
    .filter((f) => !GENERATED.has(f.replace(/\.md$/, '')))
    .map((f) => readFileSync(join(HELP, 'pages', f), 'utf8'))
    .join('\n');
  const undocumented = commands.filter((c) => !isDocumented(c.label, pages)).map((c) => c.id);
  const baseline = JSON.parse(readFileSync(join(root, LIST), 'utf8'));
  const { added, resolved } = compareBaseline(undocumented, baseline);
  let failed = false;
  const at = process.argv.indexOf('--base');
  if (at !== -1) {
    const before = listAt(process.argv[at + 1]);
    const grown = before ? refilled(baseline, before) : [];
    if (grown.length) {
      failed = true;
      console.error(`Commands added to ${LIST}, which may only shrink:`);
      for (const id of grown) console.error(`  ${id}`);
    }
  }
  if (added.length) {
    failed = true;
    console.error(`Commands with no help page text (name them in bold, or as {{Menu > Name}}, in apps/web/public/help/pages):`);
    for (const id of added) console.error(`  ${id}`);
    console.error('');
  }
  if (resolved.length) {
    failed = true;
    console.error(`Commands in ${LIST} that the help now names: delete them from that file.`);
    for (const id of resolved) console.error(`  ${id}`);
  }
  const inToc = new Set(tocIds(readFileSync(join(HELP, 'toc.js'), 'utf8')));
  const onDisk = new Set(files.map((f) => f.replace(/\.md$/, '')));
  const orphans = [...onDisk].filter((id) => !inToc.has(id)).sort();
  const dangling = [...inToc].filter((id) => !onDisk.has(id)).sort();
  if (orphans.length) {
    failed = true;
    console.error(`Help pages that toc.js does not list: ${orphans.join(', ')}`);
  }
  if (dangling.length) {
    failed = true;
    console.error(`toc.js lists pages that do not exist: ${dangling.join(', ')}`);
  }
  if (failed) process.exit(1);
  console.log(`${baseline.length} of ${commands.length} commands still undocumented, none new.`);
}
