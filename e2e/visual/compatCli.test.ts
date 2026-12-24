import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

test('a second PDF is refused, not ignored', () => {
  const script = fileURLToPath(new URL('../../scripts/compat.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [script, 'one.pdf', 'two.pdf'], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /one PDF at a time/);
});
