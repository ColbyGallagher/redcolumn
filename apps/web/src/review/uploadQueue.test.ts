import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AddItem } from './multiAdd.ts';
import { createUploadQueue, type Sending } from './uploadQueue.ts';

const item = (name: string): AddItem => ({
  key: name,
  file: { name, size: 10, type: 'application/pdf', lastModified: 1 } as File,
  documentId: null,
  match: null,
  number: name,
  title: name,
  label: '1',
});

/** Uploads that end when the test says. */
function held() {
  const sends = new Map<string, { end: (error?: Error) => void; how: Sending }>();
  const started: string[] = [];
  const queue = createUploadQueue(
    (i, how) =>
      new Promise<void>((resolve, reject) => {
        started.push(i.file.name);
        sends.set(i.file.name, { how, end: (error) => (error ? reject(error) : resolve()) });
      }),
  );
  const end = async (name: string, error?: Error) => {
    sends.get(name)!.end(error);
    await new Promise((r) => setImmediate(r));
  };
  const states = () => queue.state.get().map((e) => `${e.item.file.name}:${e.status}`);
  return { queue, sends, started, end, states };
}

describe('the queue of files being added', () => {
  it('sends two at once, and goes on after one fails', async () => {
    const { queue, started, end, states } = held();
    queue.add(['a', 'b', 'c', 'd'].map(item));
    assert.deepEqual(started, ['a', 'b']);
    await end('a', new Error('no'));
    assert.deepEqual(started, ['a', 'b', 'c']);
    await end('b');
    await end('c');
    await end('d');
    assert.deepEqual(states(), ['a:failed', 'b:done', 'c:done', 'd:done']);
  });

  it('tries again only what failed and may be, with what was kept from the first try', async () => {
    const { queue, sends, started, end, states } = held();
    queue.add(['a', 'b', 'c'].map(item));
    sends.get('a')!.how.attempt.uploadId = 'kept';
    await end('a', new Error('dropped'));
    await end('b', new Error('refused'));
    await end('c');
    queue.retry((error) => (error as Error).message === 'dropped');
    assert.deepEqual(started, ['a', 'b', 'c', 'a']);
    assert.equal(sends.get('a')!.how.attempt.uploadId, 'kept');
    await end('a');
    assert.deepEqual(states(), ['a:done', 'b:failed', 'c:done']);
  });

  it('cancels what is on the way and what is waiting, and says of one already in that it is', async () => {
    const { queue, sends, started, end, states } = held();
    queue.add(['a', 'b', 'c'].map(item));
    queue.cancel();
    assert.equal(sends.get('a')!.how.signal.aborted, true);
    await end('a', new Error('aborted'));
    await end('b');
    assert.deepEqual(started, ['a', 'b']);
    assert.deepEqual(states(), ['a:cancelled', 'b:done', 'c:cancelled']);
    queue.dismiss();
    assert.deepEqual(states(), []);
  });
});

describe('what a file is sent with', () => {
  it('is what stood when it was added or tried again, not when its turn came', async () => {
    let signIn = 'first';
    const sent: [string, unknown][] = [];
    const ends: ((error?: Error) => void)[] = [];
    const queue = createUploadQueue(
      (i, how) =>
        new Promise<void>((resolve, reject) => {
          sent.push([i.file.name, how.context]);
          ends.push((error) => (error ? reject(error) : resolve()));
        }),
      () => signIn,
    );
    const settle = () => new Promise((r) => setImmediate(r));
    queue.add([item('a'), item('b'), item('c')]);
    signIn = 'second';
    ends[0]!(new Error('no'));
    await settle();
    assert.deepEqual(sent, [['a', 'first'], ['b', 'first'], ['c', 'first']]);
    ends[1]!();
    queue.retry(() => true);
    await settle();
    assert.deepEqual(sent.at(-1), ['a', 'second']);
  });
});
