import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The script writes THIRD_PARTY_NOTICES.md when run, so it is only parsed here.
test('third-party-notices.mjs parses', () => {
  const script = fileURLToPath(new URL('./third-party-notices.mjs', import.meta.url));
  const { status, stderr } = spawnSync(process.execPath, ['--check', script], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
});
