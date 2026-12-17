import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLoader } from './lazyLoader.ts';

test('concurrent preloads share one load', async () => {
  let calls = 0;
  const loader = createLoader(async () => (++calls, 'mod'));
  const [a, b] = await Promise.all([loader.preload(), loader.preload()]);
  assert.equal(calls, 1);
  assert.equal(a, 'mod');
  assert.equal(b, 'mod');
});

test('a loaded module is cached and readable without waiting', async () => {
  let calls = 0;
  const loader = createLoader(async () => (++calls, 'mod'));
  assert.equal(loader.loaded(), null);
  await loader.preload();
  assert.equal(loader.loaded(), 'mod');
  await loader.preload();
  assert.equal(calls, 1);
});

test('a rejected load clears the in-flight state so a later call retries', async () => {
  let calls = 0;
  const loader = createLoader(async () => {
    if (++calls === 1) throw new Error('offline');
    return 'mod';
  });
  await assert.rejects(loader.preload(), /offline/);
  assert.equal(loader.loaded(), null);
  assert.equal(await loader.preload(), 'mod');
  assert.equal(calls, 2);
});

test('attempt resolves null on failure instead of rejecting, and a later attempt retries', async () => {
  let calls = 0;
  const loader = createLoader(async () => {
    if (++calls === 1) throw new Error('offline');
    return 'mod';
  });
  const log = console.error;
  console.error = () => {};
  try {
    assert.equal(await loader.attempt(), null);
  } finally {
    console.error = log;
  }
  assert.equal(await loader.attempt(), 'mod');
});

test('attempt resolves null on failure instead of rejecting, and a later attempt retries', async () => {
  let calls = 0;
  const loader = createLoader(async () => {
    if (++calls === 1) throw new Error('offline');
    return 'mod';
  });
  const log = console.error;
  console.error = () => {};
  try {
    assert.equal(await loader.attempt(), null);
  } finally {
    console.error = log;
  }
  assert.equal(await loader.attempt(), 'mod');
});
