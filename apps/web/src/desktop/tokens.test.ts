import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileLocation, noteLocation } from './tokens.ts';

/** The desktop preload's bridge, or none: the web app. */
function host(bridge: Record<string, unknown> | null) {
  const scope = globalThis as { window?: unknown };
  delete scope.window;
  if (bridge) scope.window = { redcolumn: { isDesktop: true, ...bridge } };
}

test('copying a path asks the desktop app with the document token and passes its answer on', async () => {
  const asked: string[] = [];
  let found = true;
  host({ copyFilePath: async (token: string) => (asked.push(token), found) });
  noteLocation('doc', 'token-1');
  assert.equal(await copyFileLocation('doc'), true);
  found = false;
  assert.equal(await copyFileLocation('doc'), false);
  assert.deepEqual(asked, ['token-1', 'token-1']);
  // A document with no file on disk is never asked about.
  assert.equal(await copyFileLocation('other'), false);
  assert.equal(asked.length, 2);
  noteLocation('doc', null);
  host(null);
});

test('copying a path answers false in the web app and in desktop apps from before it', async () => {
  noteLocation('doc', 'token-1');
  host(null);
  assert.equal(await copyFileLocation('doc'), false);
  host({});
  assert.equal(await copyFileLocation('doc'), false);
  noteLocation('doc', null);
  host(null);
});
