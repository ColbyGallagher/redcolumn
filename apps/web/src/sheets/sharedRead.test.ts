import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SharedReads } from './sharedRead.ts';

/** A read that finishes when told to, counting how often it was started. */
function slowRead() {
  let starts = 0;
  const finishers: ((v: string) => void)[] = [];
  let stopped: AbortSignal | null = null;
  let report!: (p: number) => void;
  const start = (signal: AbortSignal, r: (p: number) => void) => {
    starts++;
    stopped = signal;
    report = r;
    return new Promise<string>((resolve, reject) => {
      finishers.push(resolve);
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  };
  return { start, starts: () => starts, finish: (v: string) => finishers.forEach((f) => f(v)), report: (p: number) => report(p), signal: () => stopped! };
}

test('a second caller for the same key waits for the read under way, and both hear its progress', async () => {
  const reads = new SharedReads<string, number>();
  const r = slowRead();
  const heardA: number[] = [];
  const heardB: number[] = [];
  const a = reads.run('doc', 0, r.start, (p) => heardA.push(p));
  r.report(1);
  const b = reads.run('doc', 0, r.start, (p) => heardB.push(p));
  r.report(2);
  r.finish('text');
  assert.deepEqual(await Promise.all([a, b]), ['text', 'text']);
  assert.equal(r.starts(), 1);
  assert.deepEqual(heardA, [1, 2]);
  assert.deepEqual(heardB, [2]);
  assert.equal(reads.busy('doc'), false);
});

test('another key, or the same key at a new version, reads on its own', async () => {
  const reads = new SharedReads<string, number>();
  const r = slowRead();
  const one = reads.run('doc', 0, r.start, () => {});
  const other = reads.run('other', 0, r.start, () => {});
  const newer = reads.run('doc', 1, r.start, () => {});
  assert.equal(r.starts(), 3);
  r.finish('x');
  assert.deepEqual(await Promise.all([one, other, newer]), ['x', 'x', 'x']);
});

test('one caller stopping leaves the read going for the other; the last one stopping stops it', async () => {
  const reads = new SharedReads<string, number>();
  const r = slowRead();
  const stopA = new AbortController();
  const stopB = new AbortController();
  const a = reads.run('doc', 0, r.start, () => {}, stopA.signal);
  const b = reads.run('doc', 0, r.start, () => {}, stopB.signal);
  stopA.abort(new Error('closed'));
  await assert.rejects(a, /closed/);
  assert.equal(r.signal().aborted, false);
  stopB.abort(new Error('closed too'));
  await assert.rejects(b, /closed too/);
  assert.equal(r.signal().aborted, true);
  // A caller after that starts a new read rather than join the stopped one.
  const c = reads.run('doc', 0, r.start, () => {});
  assert.equal(r.starts(), 2);
  r.finish('again');
  assert.equal(await c, 'again');
});

test('a caller whose signal is already aborted gets its reason without starting a read', async () => {
  const reads = new SharedReads<string, number>();
  const r = slowRead();
  const stop = new AbortController();
  stop.abort(new Error('gone'));
  await assert.rejects(reads.run('doc', 0, r.start, () => {}, stop.signal), /gone/);
  assert.equal(r.starts(), 0);
});

test("a read that finishes normally is not sent a stop signal afterwards", async () => {
  const reads = new SharedReads<string, number>();
  const r = slowRead();
  const a = reads.run("doc", 0, r.start, () => {});
  r.finish("text");
  assert.equal(await a, "text");
  assert.equal(r.signal().aborted, false);
});
