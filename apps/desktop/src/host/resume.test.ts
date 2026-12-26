import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import { createResumeMarker, RESUME_LIMIT_MS } from './resume';

test('hosting is resumed once, after an update that came soon enough', async () => {
  const dir = makeTempDir('rc-resume-');
  try {
    const file = path.join(dir, 'resume-hosting');
    let now = 1_000_000;
    const marker = createResumeMarker(file, () => now);
    assert.equal(await marker.take(), false);
    await marker.set();
    now += RESUME_LIMIT_MS - 1;
    assert.equal(await marker.take(), true);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(await marker.take(), false);
    await marker.set();
    now += RESUME_LIMIT_MS;
    assert.equal(await marker.take(), false);
    assert.deepEqual(readdirSync(dir), []);
    // A note from the future (the clock was put back) is not one to act on.
    await marker.set();
    now -= 1;
    assert.equal(await marker.take(), false);
    assert.deepEqual(readdirSync(dir), []);
    await marker.set();
    await marker.clear();
    assert.equal(await marker.take(), false);
    await writeFile(file, 'not a time');
    assert.equal(await marker.take(), false);
    await marker.clear();
  } finally {
    removeTempDir(dir);
  }
});
