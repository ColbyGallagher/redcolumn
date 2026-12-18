/**
 * A worker that hangs, for formScriptRunner.test.ts: on a request it says a script has started and then
 * runs a pattern that takes for ever, in the engine, where no step count can stop it. Once the runner
 * leaves that script out (`skip`), it answers at once.
 */
import { parentPort } from 'node:worker_threads';
import type { FormWorkerMessage } from './formWorker.ts';

parentPort!.on('message', ({ id, req }: FormWorkerMessage) => {
  if (req.skip.length) {
    parentPort!.postMessage({ id, type: 'done', result: { notes: [{ field: 'F', event: 'calculate', text: 'stopped: The script took too long and was stopped.' }] } });
    return;
  }
  parentPort!.postMessage({ id, type: 'script', field: 'F', event: 'calculate' });
  // unsafe-ok: the test's own runaway pattern, in a worker that is meant to be ended
  new RegExp(['(a+)', '+$'].join('')).test('a'.repeat(60) + '!');
  parentPort!.postMessage({ id, type: 'done', result: { notes: [] } });
});
