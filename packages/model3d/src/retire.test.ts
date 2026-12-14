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

test('work started while a model waits to be freed is waited for too', async () => {
  const worker = new FakeWorker();
  worker.models.add('compare:1');
  const retirement = new ModelRetirement();
  const first = gate();
  const second = gate();
  const one = retirement.track(first.wait.then(() => worker.ask('compare:1')));
  const freed = retirement.retire('compare:1', (id) => worker.free(id));
  // A second query starts before the first settles; it may have taken the model too.
  const two = retirement.track(second.wait.then(() => worker.ask('compare:1')));
  first.open();
  await one;
  second.open();
  await two;
  await freed;
  assert.deepEqual(worker.errors, []);
  assert.equal(worker.models.has('compare:1'), false);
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
