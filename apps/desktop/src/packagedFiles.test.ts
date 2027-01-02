// What electron-builder.yml puts in the Windows app: the compiled files of src/host and the bundled
// server, which scripts/build-host.mjs writes. Matched with electron-builder's own matcher.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { BUNDLE_DIR } from '../scripts/host-files.mjs';

const desktop = resolve(import.meta.dirname, '..');
// electron-builder's own dependencies, which the app does not name.
const fromBuilder = createRequire(createRequire(import.meta.url).resolve('electron-builder/package.json'));
const fromAppBuilder = createRequire(fromBuilder.resolve('app-builder-lib/package.json'));
const { load } = fromAppBuilder('js-yaml') as { load: (text: string) => unknown };
const { FileMatcher } = fromAppBuilder('./out/fileMatcher') as {
  FileMatcher: new (
    from: string,
    to: string,
    expand: (pattern: string) => string,
    patterns: string[],
  ) => { createFilter: () => (file: string, stat: { isDirectory: () => boolean }) => boolean };
};

const config = load(readFileSync(join(desktop, 'electron-builder.yml'), 'utf8')) as {
  files: string[];
  win: { extraResources: { from: string; to: string }[] };
};

test('the app has the compiled src/host files', () => {
  const included = new FileMatcher(desktop, desktop, (pattern) => pattern, config.files).createFilter();
  const compiled = readdirSync(join(desktop, 'src', 'host'))
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => `dist/host/${name.replace(/ts$/, 'js')}`);
  assert.ok(compiled.length);
  for (const file of compiled) assert.ok(included(join(desktop, file), { isDirectory: () => false }), file);
});

test('the Windows app has the bundled server and virtual-drag addon, outside the asar', () => {
  assert.ok(!readdirSync(join(desktop, 'src')).includes(BUNDLE_DIR), `tsc writes to dist/${BUNDLE_DIR}`);
  assert.deepEqual(config.win.extraResources, [
    { from: 'dist/win-dragout.node', to: 'win-dragout.node' },
    { from: `dist/${BUNDLE_DIR}`, to: 'host' },
    { from: `dist/${BUNDLE_DIR}/node_modules`, to: 'host/node_modules' },
  ]);
  // Outside the asar only, or they would be packed twice.
  const included = new FileMatcher(desktop, desktop, (pattern) => pattern, config.files).createFilter();
  assert.ok(!included(join(desktop, 'dist', 'win-dragout.node'), { isDirectory: () => false }));
  assert.ok(!included(join(desktop, 'dist', BUNDLE_DIR, 'dist', 'hosted.mjs'), { isDirectory: () => false }));
});
