import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Worker as NodeWorker } from 'node:worker_threads';
import { limits, runFormScripts, setFormWorkerFactory, type WorkerLike } from './formScriptRunner.ts';
import type { RuntimeField } from './formRuntime.ts';

/** A Node worker thread running `file`, in the shape the runner takes (the browser's Worker has the same one). */
function nodeWorker(file: string): () => WorkerLike {
  return () => {
    const w = new NodeWorker(new URL(file, import.meta.url));
    const like: WorkerLike = {
      postMessage: (m) => w.postMessage(m),
      terminate: () => void w.terminate(),
      onmessage: null,
      onerror: null,
    };
    w.on('message', (data) => like.onmessage?.({ data }));
    w.on('error', (e) => like.onerror?.(e));
    return like;
  };
}

afterEach(() => setFormWorkerFactory(undefined));

const field = (name: string, scripts: RuntimeField['scripts'], value = ''): RuntimeField => ({ name, type: 'text', value, scripts });

test('a script that runs for ever in the engine is ended with its worker, left out, and the rest is run in a new one', async () => {
  const before = { ...limits };
  limits.scriptMs = 300;
  limits.startMs = 3000;
  try {
    setFormWorkerFactory(nodeWorker('./formHangWorker.ts'));
    const t0 = Date.now();
    const out = await runFormScripts({ op: 'check', fields: [field('F', { calculate: '1' })], calcOrder: [], skip: [] });
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
    assert.deepEqual(out.notes, [{ field: 'F', event: 'calculate', text: 'stopped: The script took too long and was stopped.' }]);
    // A later request gets a worker of its own: the one that hung is gone.
    const again = await runFormScripts({ op: 'check', fields: [field('F', { calculate: '1' })], calcOrder: [], skip: [] });
    assert.equal(again.notes.length, 1);
  } finally {
    Object.assign(limits, before);
  }
});

test('requests wait their turn: one that is waiting is not timed while another runs', async () => {
  const before = { ...limits };
  limits.scriptMs = 400;
  limits.startMs = 3000;
  try {
    setFormWorkerFactory(nodeWorker('./formHangWorker.ts'));
    const f = [field('F', { calculate: '1' })];
    const [a, b] = await Promise.all([runFormScripts({ op: 'check', fields: f, calcOrder: [], skip: [] }), runFormScripts({ op: 'check', fields: f, calcOrder: [], skip: [] })]);
    assert.equal(a.notes.length, 1);
    assert.equal(b.notes.length, 1);
  } finally {
    Object.assign(limits, before);
  }
});

test('the real worker loop answers check, keystroke and fill like the runtime does in place', async () => {
  setFormWorkerFactory(nodeWorker('./formWorkerNode.ts'));
  const fields: RuntimeField[] = [
    field('Qty', { keystroke: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);' }, '2'),
    field('Price', {}, '3'),
    field('Total', { calculate: 'event.value = this.getField("Qty").value * this.getField("Price").value;', format: 'AFNumber_Format(2, 0, 0, 0, "$", true);' }),
    field('Mail', { calculate: 'this.submitForm("x");' }),
  ];
  const checked = await runFormScripts({ op: 'check', fields, calcOrder: [], skip: [] });
  assert.deepEqual(checked.notes, [{ field: 'Mail', event: 'calculate', text: 'not run: this.submitForm()' }]);
  assert.equal((await runFormScripts({ op: 'keystroke', fields, calcOrder: [], skip: [], name: 'Qty', before: '2', after: '2a' })).ok, false);
  assert.equal((await runFormScripts({ op: 'keystroke', fields, calcOrder: [], skip: [], name: 'Qty', before: '2', after: '25' })).ok, true);
  const filled = await runFormScripts({ op: 'fill', fields, calcOrder: [], skip: [], values: [['Qty', '4']], validate: true, recalc: true });
  assert.equal(filled.refused, null);
  assert.deepEqual(filled.values, [['Qty', '4'], ['Total', '12']]);
  assert.deepEqual(filled.formats.find(([n]) => n === 'Total')?.[1], { text: '$12.00', color: null });
  const refused = await runFormScripts({ op: 'fill', fields, calcOrder: [], skip: [], values: [['Qty', 'x']], validate: true, recalc: true });
  assert.match(refused.refused ?? '', /^Qty: /);
});

test('with no scripts at all nothing is sent to a worker', async () => {
  setFormWorkerFactory(() => {
    throw new Error('no worker should be made');
  });
  const out = await runFormScripts({ op: 'fill', fields: [field('A', {})], calcOrder: [], skip: [], values: [['A', 'x']], validate: false, recalc: true });
  assert.deepEqual(out.values, [['A', 'x']]);
});

/** A worker made by hand: `onPost` says what it does with a request (throw, answer, or stay silent). */
function fakeWorker(onPost: (self: WorkerLike, m: { id: number }) => void, log: { terminated: number }): WorkerLike {
  const w: WorkerLike = {
    postMessage: (m) => onPost(w, m),
    terminate: () => void log.terminated++,
    onmessage: null,
    onerror: null,
    onmessageerror: null,
  };
  return w;
}

test('a request that cannot be sent clears its timer and does not end the worker of the next request', async () => {
  const before = { ...limits };
  limits.startMs = 150;
  limits.scriptMs = 2000;
  try {
    const a = { terminated: 0 };
    const b = { terminated: 0 };
    const made: WorkerLike[] = [];
    setFormWorkerFactory(() => {
      const w = made.length === 0
        ? fakeWorker(() => {
            throw new DOMException('could not be cloned', 'DataCloneError');
          }, a)
        : fakeWorker((self, m) => {
            // The worker that is made next starts a script at once, then takes longer than the first one's timer.
            setTimeout(() => self.onmessage?.({ data: { id: m.id, type: 'script', field: 'F', event: 'calculate' } }), 10);
            setTimeout(() => self.onmessage?.({ data: { id: m.id, type: 'done', result: { notes: [] } } }), 400);
          }, b);
      made.push(w);
      return w;
    });
    const fields = [field('F', { calculate: '1' })];
    await assert.rejects(runFormScripts({ op: 'check', fields, calcOrder: [], skip: [] }), /could not be cloned/);
    assert.equal(a.terminated, 1);
    // Old code: the first request's timer stayed armed and, 150 ms in, ended whichever worker was current: this one.
    const out = await runFormScripts({ op: 'check', fields, calcOrder: [], skip: [] });
    assert.deepEqual(out.notes, []);
    assert.equal(b.terminated, 0);
    assert.equal(made.length, 2);
  } finally {
    Object.assign(limits, before);
  }
});

test('a message that cannot be read fails the request and the worker is replaced', async () => {
  const log = { terminated: 0 };
  let made = 0;
  setFormWorkerFactory(() => {
    made++;
    return fakeWorker((self, m) => {
      if (made === 1) setTimeout(() => self.onmessageerror?.(new Error('bad message')), 5);
      else setTimeout(() => self.onmessage?.({ data: { id: m.id, type: 'done', result: { notes: [] } } }), 5);
    }, log);
  });
  const fields = [field('F', { calculate: '1' })];
  await assert.rejects(runFormScripts({ op: 'check', fields, calcOrder: [], skip: [] }), /worker failed/);
  assert.equal(log.terminated, 1);
  assert.deepEqual((await runFormScripts({ op: 'check', fields, calcOrder: [], skip: [] })).notes, []);
  assert.equal(made, 2);
});

test('without a worker the request runs in place under the same readers and caps', async () => {
  setFormWorkerFactory(null);
  const fields = [field('F', { calculate: 'event.value = "a".repeat(10000).repeat(110);' }), field('G', { calculate: 'event.value = /^(?:a|aa|aaa|aaaa){16}b/.test("a".repeat(40));' })];
  const t0 = Date.now();
  const out = await runFormScripts({ op: 'fill', fields, calcOrder: [], skip: [], values: [], validate: false, recalc: true });
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(out.values, []);
  assert.ok(out.notes.some((n) => n.field === 'F' && /more field data/.test(n.text)), JSON.stringify(out.notes));
  assert.ok(out.notes.some((n) => n.field === 'G' && /too long|too many ways/.test(n.text)), JSON.stringify(out.notes));
});
