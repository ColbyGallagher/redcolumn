import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { holdsUnsaved, holdUnsaved, mayLeave, unlessUnsaved, watchUnsaved } from './unsavedProcess.ts';

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('leaving the Process page with edits not saved', () => {
  it('goes at once with nothing to lose', () => {
    let went = 0;
    unlessUnsaved(() => went++);
    assert.equal(went, 1);
  });

  it('goes only when the person agrees, and asks once on the way', async () => {
    let answer = false;
    let asked = 0;
    const release = holdUnsaved({ mayLeave: async () => (asked++, answer) });
    let went = 0;
    const go = () => unlessUnsaved(() => went++);
    go();
    await settled();
    assert.deepEqual([asked, went, holdsUnsaved()], [1, 0, true]);
    answer = true;
    // What leaving passes through does not ask again, and the page is still held until it goes.
    unlessUnsaved(go);
    await settled();
    assert.deepEqual([asked, went, holdsUnsaved()], [2, 1, true]);
    release();
    assert.equal(holdsUnsaved(), false);
  });

  it('refuses a second request while the question is up', async () => {
    let answer!: (may: boolean) => void;
    const release = holdUnsaved({ mayLeave: () => new Promise<boolean>((resolve) => (answer = resolve)) });
    const first = mayLeave();
    assert.equal(await mayLeave(), false);
    answer(true);
    assert.equal(await first, true);
    release();
  });

  it('tells those watching, and an old release leaves a newer page held', () => {
    let told = 0;
    const off = watchUnsaved(() => told++);
    const unsaved = { mayLeave: async () => true };
    const old = holdUnsaved(unsaved);
    const newer = holdUnsaved({ ...unsaved });
    old();
    assert.equal(holdsUnsaved(), true);
    newer();
    assert.deepEqual([holdsUnsaved(), told], [false, 3]);
    off();
  });
});
