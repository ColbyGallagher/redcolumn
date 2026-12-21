import { test } from 'node:test';
import assert from 'node:assert/strict';
import { abortError, estimateLeft, formatEta, isAbort, JobQueue, type JobContext } from './jobQueue.ts';

/** A promise and the functions that settle it. */
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every pending promise callback run. */
const settle = () => new Promise((r) => setImmediate(r));

test('a job shows while it runs and goes when it finishes', async () => {
  const q = new JobQueue();
  const gate = deferred<number>();
  const result = q.run('OCR · a.pdf', () => gate.promise, { kind: 'ocr' });
  assert.deepEqual(
    q.list().map((j) => [j.label, j.kind, j.state]),
    [['OCR · a.pdf', 'ocr', 'running']],
  );
  gate.resolve(42);
  assert.equal(await result, 42);
  assert.deepEqual(q.list(), []);
});

test('jobs in one lane run one at a time, in order; other jobs do not wait', async () => {
  const q = new JobQueue();
  const started: string[] = [];
  const gates = { a: deferred(), b: deferred(), c: deferred() };
  const job = (name: keyof typeof gates, lane?: string) =>
    q.run(
      name,
      async () => {
        started.push(name);
        await gates[name].promise;
        return name;
      },
      lane ? { lane } : {},
    );
  const a = job('a', 'heavy');
  const b = job('b', 'heavy');
  const c = job('c');
  await settle();
  assert.deepEqual(started, ['a', 'c']);
  assert.deepEqual(
    q.list().map((j) => [j.label, j.state]),
    [
      ['a', 'running'],
      ['b', 'queued'],
      ['c', 'running'],
    ],
  );
  assert.equal(q.list()[1]!.status, 'Waiting…');
  gates.a.resolve();
  assert.equal(await a, 'a');
  await settle();
  assert.deepEqual(started, ['a', 'c', 'b']);
  gates.b.resolve();
  gates.c.resolve();
  assert.deepEqual(await Promise.all([b, c]), ['b', 'c']);
});

test('a failed job does not stop the next in its lane', async () => {
  const q = new JobQueue();
  const first = q.run('first', async () => {
    throw new Error('broken file');
  }, { lane: 'heavy' });
  const second = q.run('second', async () => 'ran', { lane: 'heavy' });
  await assert.rejects(first, /broken file/);
  assert.equal(await second, 'ran');
});

test('cancelling a waiting job removes it without running its work', async () => {
  const q = new JobQueue();
  const gate = deferred();
  const running = q.run('running', () => gate.promise, { lane: 'heavy' });
  let ran = false;
  const waiting = q.run(
    'waiting',
    async () => {
      ran = true;
    },
    { lane: 'heavy' },
  );
  q.list()[1]!.cancel!();
  assert.deepEqual(
    q.list().map((j) => j.label),
    ['running'],
  );
  await assert.rejects(waiting, (err) => isAbort(err));
  gate.resolve();
  await running;
  assert.equal(ran, false);
});

test('a job queued behind a cancelled waiting job still waits for the one running', async () => {
  const q = new JobQueue();
  const gate = deferred();
  const started: string[] = [];
  const a = q.run('a', async () => {
    started.push('a');
    await gate.promise;
  }, { lane: 'heavy' });
  const b = q.run('b', async () => {
    started.push('b');
  }, { lane: 'heavy' });
  const c = q.run('c', async () => {
    started.push('c');
  }, { lane: 'heavy' });
  q.list().find((j) => j.label === 'b')!.cancel!();
  await assert.rejects(b, (err) => isAbort(err));
  await settle();
  assert.deepEqual(started, ['a']);
  gate.resolve();
  await Promise.all([a, c]);
  assert.deepEqual(started, ['a', 'c']);
});

test('cancelling a running job aborts its signal and shows Cancelling until its work stops', async () => {
  const q = new JobQueue();
  const gate = deferred();
  let ctx!: JobContext;
  const result = q.run('Compare', async (c) => {
    ctx = c;
    await gate.promise;
    if (c.signal.aborted) throw abortError();
    return 'finished';
  });
  q.list()[0]!.cancel!();
  assert.equal(ctx.signal.aborted, true);
  assert.deepEqual(
    q.list().map((j) => [j.state, j.status]),
    [['cancelling', 'Cancelling…']],
  );
  // Progress reported after Cancel does not overwrite it.
  ctx.progress(3, 10, 'Page 3');
  assert.equal(q.list()[0]!.status, 'Cancelling…');
  gate.resolve();
  await assert.rejects(result, (err) => isAbort(err));
  assert.deepEqual(q.list(), []);
});

test('work that finishes in spite of Cancel keeps its result', async () => {
  const q = new JobQueue();
  const gate = deferred();
  const result = q.run('Save', async () => {
    await gate.promise;
    return 'saved';
  });
  q.list()[0]!.cancel!();
  gate.resolve();
  assert.equal(await result, 'saved');
});

test('a job that cannot be cancelled has no Cancel', async () => {
  const q = new JobQueue();
  const job = q.start('Publish', { cancellable: false });
  assert.equal(q.list()[0]!.cancel, null);
  job.end();
  assert.deepEqual(q.list(), []);
});

test('cancelAll cancels running and waiting jobs that can be cancelled', async () => {
  const q = new JobQueue();
  const kept = q.start('Publish', { cancellable: false });
  const a = q.run('a', (c) => new Promise((_, reject) => c.signal.addEventListener('abort', () => reject(abortError()))), { lane: 'heavy' });
  const b = q.run('b', async () => 'never', { lane: 'heavy' });
  q.cancelAll();
  await assert.rejects(a, (err) => isAbort(err));
  await assert.rejects(b, (err) => isAbort(err));
  assert.deepEqual(
    q.list().map((j) => j.label),
    ['Publish'],
  );
  kept.end();
});

test('progress gives done, total, status and the time left at the rate so far', async () => {
  let now = 1000;
  const q = new JobQueue(() => now);
  const job = q.start('OCR');
  // Nothing done yet: no rate, so no estimate.
  job.progress(0, 8, 'Page 1');
  assert.equal(q.list()[0]!.eta, null);
  // 2 of 8 pages in 4 s: 2 s a page, 6 pages to go = 12 s.
  now = 5000;
  job.progress(2, 8, 'Page 3');
  assert.deepEqual(
    (({ done, total, status, eta }) => ({ done, total, status, eta }))(q.list()[0]!),
    { done: 2, total: 8, status: 'Page 3', eta: 12000 },
  );
  // A status left out keeps the last one.
  now = 9000;
  job.progress(4, 8);
  assert.equal(q.list()[0]!.status, 'Page 3');
  assert.equal(q.list()[0]!.eta, 8000);
  job.end();
});

test('the time left counts from when a queued job started running, not from when it was queued', async () => {
  let now = 0;
  const q = new JobQueue(() => now);
  const gate = deferred();
  const first = q.run('first', () => gate.promise, { lane: 'heavy' });
  let ctx!: JobContext;
  const started = deferred();
  const finish = deferred();
  const second = q.run('second', async (c) => {
    ctx = c;
    started.resolve();
    await finish.promise;
  }, { lane: 'heavy' });
  assert.equal(q.list()[1]!.startedAt, null);
  now = 60_000;
  gate.resolve();
  await first;
  await started.promise;
  assert.equal(q.list()[0]!.startedAt, 60_000);
  // 1 of 3 in 10 s since it started: 20 s left (from when queued it would be 140 s).
  now = 70_000;
  ctx.progress(1, 3);
  assert.equal(q.list()[0]!.eta, 20_000);
  finish.resolve();
  await second;
});

test('estimateLeft and formatEta', () => {
  assert.equal(estimateLeft(0, 10, 5000), null);
  assert.equal(estimateLeft(10, 10, 5000), null);
  assert.equal(estimateLeft(5, 10, 0), null);
  assert.equal(estimateLeft(1, 4, 3000), 9000);
  assert.equal(formatEta(400), 'about 1 s left');
  assert.equal(formatEta(42_000), 'about 42 s left');
  assert.equal(formatEta(150_000), 'about 3 min left');
  assert.equal(formatEta(2 * 3600_000 + 5 * 60_000), 'about 2 h 5 min left');
});

test('an outside signal cancels the job as its Cancel would, waiting or running', async () => {
  const q = new JobQueue();
  const dialog = new AbortController();
  let seen!: AbortSignal;
  const running = q.run('Sequence', (c) => {
    seen = c.signal;
    return new Promise((_, reject) => c.signal.addEventListener('abort', () => reject(abortError())));
  }, { lane: 'heavy', signal: dialog.signal });
  let ran = false;
  const waiting = q.run('Next', async () => {
    ran = true;
  }, { lane: 'heavy', signal: dialog.signal });
  dialog.abort();
  assert.equal(seen.aborted, true);
  await assert.rejects(running, (err) => isAbort(err));
  await assert.rejects(waiting, (err) => isAbort(err));
  assert.equal(ran, false);
  // Already aborted: the work never starts.
  let late = false;
  await assert.rejects(
    q.run('Late', async () => {
      late = true;
    }, { signal: dialog.signal }),
    (err) => isAbort(err),
  );
  assert.equal(late, false);
  assert.deepEqual(q.list(), []);
});

test('listeners hear every change, and stop when unsubscribed', async () => {
  const q = new JobQueue();
  let heard = 0;
  const off = q.subscribe(() => heard++);
  const job = q.start('a');
  job.progress(1, 2);
  job.end();
  assert.equal(heard, 3);
  off();
  q.start('b').end();
  assert.equal(heard, 3);
});

test('an outside signal is let go of when the job ends, however it ends', async () => {
  const q = new JobQueue();
  const long = new AbortController();
  let added = 0;
  let removed = 0;
  const add = long.signal.addEventListener.bind(long.signal);
  const remove = long.signal.removeEventListener.bind(long.signal);
  long.signal.addEventListener = ((...a: Parameters<typeof add>) => (added++, add(...a))) as typeof add;
  long.signal.removeEventListener = ((...a: Parameters<typeof remove>) => (removed++, remove(...a))) as typeof remove;
  await q.run('a', async () => 1, { signal: long.signal });
  await assert.rejects(q.run('b', async () => { throw new Error('x'); }, { signal: long.signal }));
  assert.equal(added, 2);
  assert.equal(removed, 2);
  // Aborting later reaches no finished job.
  long.abort();
  assert.deepEqual(q.list(), []);
});

test('work that cannot stop part-way can be cancelled while it waits, not once it runs', async () => {
  const q = new JobQueue();
  const gate = deferred();
  const first = q.run('first', () => gate.promise, { lane: 'heavy' });
  let ran = false;
  const waiting = q.run('Publish', async () => { ran = true; }, { lane: 'heavy', cancellable: false });
  const second = q.run('Publish 2', async () => 'done', { lane: 'heavy', cancellable: false });
  assert.equal(typeof q.list()[1]!.cancel, 'function');
  q.list()[1]!.cancel!();
  await assert.rejects(waiting, (err) => isAbort(err));
  assert.equal(ran, false);
  gate.resolve();
  await first;
  await settle();
  assert.equal(await second, 'done');
  // Once running it has no Cancel.
  const hold = deferred();
  const running = q.run('Publish 3', () => hold.promise, { lane: 'heavy', cancellable: false });
  assert.equal(q.list()[0]!.state, 'running');
  assert.equal(q.list()[0]!.cancel, null);
  hold.resolve();
  await running;
});

test('a job that waited and cannot stop part-way loses its Cancel when it starts', async () => {
  const q = new JobQueue();
  const gate = deferred();
  const first = q.run('first', () => gate.promise, { lane: 'heavy' });
  const hold = deferred();
  const second = q.run('Publish', () => hold.promise, { lane: 'heavy', cancellable: false });
  assert.equal(typeof q.list()[1]!.cancel, 'function');
  gate.resolve();
  await first;
  await settle();
  assert.equal(q.list()[0]!.state, 'running');
  assert.equal(q.list()[0]!.cancel, null);
  hold.resolve();
  await second;
});
