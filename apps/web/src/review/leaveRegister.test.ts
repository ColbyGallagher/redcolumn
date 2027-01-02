import assert from 'node:assert/strict';
import test from 'node:test';
import { leaveQuestion, mayExport, trySaves } from './leaveRegister.ts';

const saved = () => Promise.resolve(true);
const refused = () => Promise.resolve(false);
const never = () => new Promise<boolean>(() => {});

test('leaving waits for a save no longer than it is told, and says which way each went', async () => {
  assert.deepEqual(await trySaves([saved, saved], 20), { failed: false, waiting: false });
  assert.deepEqual(await trySaves([saved, refused], 20), { failed: true, waiting: false });
  assert.deepEqual(await trySaves([saved, never], 20), { failed: false, waiting: true });
  assert.deepEqual(await trySaves([refused, never, () => Promise.reject(new Error('gone'))], 20), { failed: true, waiting: true });
});

test('what is queued on an open document is not called lost', () => {
  assert.equal(leaveQuestion({ failed: false, waiting: false }, false), null);
  const queued = leaveQuestion({ failed: false, waiting: true }, true)!;
  assert.match(queued.text, /will be sent when the connection is back/);
  assert.equal(queued.discard, 'Leave');
  assert.doesNotMatch(leaveQuestion({ failed: false, waiting: true }, false)!.text, /will be sent/);
  assert.equal(leaveQuestion({ failed: true, waiting: false }, false)!.discard, 'Discard');
});

test('exporting waits no longer than leaving does, and offers to export without what is not saved', async () => {
  const asked: { text: string; discard: string }[] = [];
  const answer = (choice: boolean) => async (question: { text: string; discard: string }) => {
    asked.push(question);
    return choice;
  };
  assert.equal(await mayExport([saved], () => false, answer(false), 20), 'saved');
  assert.equal(asked.length, 0);
  assert.equal(await mayExport([never], () => false, answer(false), 20), 'stay');
  assert.equal(await mayExport([never], () => true, answer(true), 20), 'without');
  assert.equal(await mayExport([refused], () => false, answer(true), 20), 'without');
  assert.deepEqual(asked.map((q) => q.discard), ['Export without it', 'Export without it', 'Export without it']);
  assert.match(asked[1]!.text, /will be sent when the connection is back/);
  assert.match(asked[2]!.text, /could not be saved/);
});
