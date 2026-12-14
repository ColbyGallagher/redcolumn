#!/usr/bin/env node
// Proves Glean can be taken out of redcolumn by deleting its folders and two lines: copies the
// repository to a temporary folder, deletes everything Glean (apps/web/src/glean,
// apps/desktop/src/glean, the glean-* e2e specs and help pages, their table-of-contents entries,
// and the one registration line in each app), then typechecks the web app, the desktop app and
// the e2e tests, and builds the web app there. The checkout itself is not touched.
//
//   pnpm check:glean-removable
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'glean-removable-'));

/** The one line in each app that registers Glean. */
const REGISTRATIONS = ['apps/web/src/main.tsx', 'apps/desktop/src/main.ts'];
const REGISTRATION = /^import '\.\/glean\/register';.*\n/m;

function run(label, cmd, args, cwd) {
  console.log(`\n▶ ${label}`);
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, FORCE_COLOR: '0' } });
  if (result.status !== 0) throw new Error(`${label} failed (exit ${result.status ?? result.signal}).`);
}

try {
  // Every file git knows about or would add (not node_modules, not build output).
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (listed.status !== 0) throw new Error('git ls-files failed.');
  const files = listed.stdout.split('\0').filter(Boolean);
  for (const file of files) {
    const from = path.join(root, file);
    if (!fs.existsSync(from)) continue; // deleted in the working tree
    fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
    fs.cpSync(from, path.join(tmp, file), { verbatimSymlinks: true });
  }
  // Installed packages are shared with the checkout, not copied.
  const workspaces = ['.', ...['apps', 'packages', 'services'].flatMap((dir) => (fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir)).map((name) => `${dir}/${name}`) : [])), 'e2e'];
  for (const ws of workspaces) {
    const modules = path.join(root, ws, 'node_modules');
    if (fs.existsSync(modules) && fs.existsSync(path.join(tmp, ws))) fs.symlinkSync(modules, path.join(tmp, ws, 'node_modules'), 'dir');
  }

  // Take Glean out.
  const removed = ['apps/web/src/glean', 'apps/desktop/src/glean'];
  for (const dir of ['e2e/specs', 'apps/web/public/help/pages']) {
    for (const name of fs.readdirSync(path.join(tmp, dir))) if (name.startsWith('glean-')) removed.push(`${dir}/${name}`);
  }
  for (const item of removed) {
    if (!fs.existsSync(path.join(tmp, item))) throw new Error(`${item} is missing: has Glean moved?`);
    fs.rmSync(path.join(tmp, item), { recursive: true });
  }
  for (const file of REGISTRATIONS) {
    const full = path.join(tmp, file);
    const text = fs.readFileSync(full, 'utf8');
    if (!REGISTRATION.test(text)) throw new Error(`${file} has no Glean registration line.`);
    fs.writeFileSync(full, text.replace(REGISTRATION, ''));
  }
  const toc = path.join(tmp, 'apps/web/public/help/toc.js');
  fs.writeFileSync(toc, fs.readFileSync(toc, 'utf8').replace(/^.*id: 'glean-[^']*'.*\n/gm, ''));
  console.log(`Removed: ${[...removed, ...REGISTRATIONS.map((f) => `${f} (registration line)`)].join(', ')}`);

  // Nothing left may import from the Glean folders.
  const leftovers = [];
  const scan = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(full);
      else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && /(from |import\(|import )['"][^'"]*\/glean\//.test(fs.readFileSync(full, 'utf8'))) leftovers.push(path.relative(tmp, full));
    }
  };
  for (const dir of ['apps/web/src', 'apps/desktop/src', 'e2e']) scan(path.join(tmp, dir));
  if (leftovers.length) throw new Error(`Still importing from a Glean folder: ${leftovers.join(', ')}`);

  // Each workspace's own tools, as `pnpm --filter <it> typecheck` and `build` would run them.
  const bin = (ws, name) => path.join(root, ws, 'node_modules', '.bin', name);
  run('Typecheck the web app', bin('apps/web', 'tsc'), ['-p', '.'], path.join(tmp, 'apps/web'));
  run('Typecheck the desktop app', bin('apps/desktop', 'tsc'), ['-p', '.', '--noEmit'], path.join(tmp, 'apps/desktop'));
  run('Typecheck the e2e tests', bin('e2e', 'tsc'), ['-p', '.'], path.join(tmp, 'e2e'));
  run('Build the web app', bin('apps/web', 'vite'), ['build', '--logLevel', 'warn'], path.join(tmp, 'apps/web'));
  console.log('\n✔ redcolumn builds without Glean.');
} catch (err) {
  console.error(`\n✖ ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
