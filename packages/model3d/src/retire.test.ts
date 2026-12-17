import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelRetirement } from './retire.ts';

/** A stand-in for the fragments worker: it answers about the models it holds, and fails for any other, as the real one does. */
class FakeWorker {
  readonly models = new Set<string>();
  readonly errors: string[] = [];
  async ask(id: string): Promise<string> {
    if (!this.models.has(id)) {
      const message = `Fragments: Model not found: ${id}`;
      this.errors.push(message);
      throw new Error(message);
    }
    return `data of ${id}`;
  }
  async free(id: string): Promise<void> {
    this.models.delete(id);
  }
}

/** A promise settled from outside: the worker held back until the test lets it answer. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

test('a model retired while a query on it is still waiting for the worker is freed only after that query', async () => {
  const worker = new FakeWorker();
  worker.models.add('compare:1');
  const retirement = new ModelRetirement();
  const slow = gate();
  // A selection query that took the model and is waiting on a slow worker (End comparison is clicked meanwhile).
  const query = retirement.track(
    (async () => {
      await slow.wait;
      return worker.ask('compare:1');
    })(),
  );
  const freed = retirement.retire('compare:1', (id) => worker.free(id));
  assert.equal(retirement.isRetiring('compare:1'), true);
  slow.open();
  assert.equal(await query, 'data of compare:1');
  await freed;
  assert.deepEqual(worker.errors, []);
  assert.equal(worker.models.has('compare:1'), false);
  assert.equal(retirement.isRetiring('compare:1'), false);
});

test('with nothing in flight a retired model is freed at once, and failed work does not hold it', async () => {
  const worker = new FakeWorker();
  worker.models.add('a');
  worker.models.add('b');
  const retirement = new ModelRetirement();
  await retirement.retire('a', (id) => worker.free(id));
  assert.equal(worker.models.has('a'), false);
  const failing = retirement.track(Promise.reject(new Error('the action failed')));
  await assert.rejects(failing, /the action failed/);
  await retirement.retire('b', (id) => worker.free(id));
  assert.equal(worker.models.has('b'), false);
});

test('a model id is not loaded again while its retirement is pending: waiting for it lets the new model survive', async () => {
  const worker = new FakeWorker();
  worker.models.add('x');
  const retirement = new ModelRetirement();
  const slow = gate();
  retirement.track(slow.wait);
  const freed = retirement.retire('x', (id) => worker.free(id));
  // A re-add under the same id waits for the old model to be gone before it loads.
  const reload = retirement.whenRetired('x').then(() => worker.models.add('x'));
  slow.open();
  await reload;
  await freed;
  assert.equal(worker.models.has('x'), true, 'the newly loaded model is not freed by the older retirement');
  assert.equal(retirement.isRetiring('x'), false);
});

test('concurrent retire() calls for one id free the model once', async () => {
  let frees = 0;
  const retirement = new ModelRetirement();
  const slow = gate();
  retirement.track(slow.wait);
  const free = async () => void frees++;
  const a = retirement.retire('x', free);
  const b = retirement.retire('x', free);
  assert.equal(a, b);
  slow.open();
  await Promise.all([a, b]);
  assert.equal(frees, 1);
});

test('work that never settles and starts after retire() does not hold the model back', async () => {
  const worker = new FakeWorker();
  worker.models.add('x');
  const retirement = new ModelRetirement();
  const first = gate();
  retirement.track(first.wait);
  const freed = retirement.retire('x', (id) => worker.free(id));
  retirement.track(new Promise<void>(() => {})); // started later, never settles
  first.open();
  await freed;
  assert.equal(worker.models.has('x'), false);
});

test('a model whose free() failed stays hidden', async () => {
  const retirement = new ModelRetirement();
  await assert.rejects(retirement.retire('x', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(retirement.isRetiring('x'), true);
});

test('a failed free keeps the id hidden until a new model has loaded under it', async () => {
  const retirement = new ModelRetirement();
  await assert.rejects(retirement.retire('x', async () => { throw new Error('worker gone'); }), /worker gone/);
  assert.equal(retirement.isRetiring('x'), true);
  // Re-adding the id: waiting for the retirement must not by itself un-hide the old model (the load may still fail).
  await retirement.whenRetired('x');
  assert.equal(retirement.isRetiring('x'), true);
  // The load succeeded: the id belongs to the new model.
  retirement.clearFailed('x');
  assert.equal(retirement.isRetiring('x'), false);
});

test('whenRetired waits for a retirement started while it was waiting', async () => {
  const retirement = new ModelRetirement();
  const first = gate();
  const second = gate();
  const firstRetirement = retirement.retire('x', () => first.wait);
  // As soon as the first retirement is over, a new one starts; a caller waiting on the first must wait for that one too.
  const a = firstRetirement.then(() => void retirement.retire('x', () => second.wait));
  let bDone = false;
  const b = retirement.whenRetired('x').then(() => (bDone = true));
  first.open();
  await a;
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(bDone, false);
  second.open();
  await b;
  assert.equal(bDone, true);
});
