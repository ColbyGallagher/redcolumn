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
