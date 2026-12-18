/**
 * formWorker.ts in a Node worker thread, for the unit tests (formScriptRunner.test.ts): the same message
 * loop the browser's worker runs, on `worker_threads` instead of `self`.
 */
import { parentPort } from 'node:worker_threads';
import { handleFormMessage, type FormWorkerMessage } from './formWorker.ts';

parentPort!.on('message', (m: FormWorkerMessage) => handleFormMessage(m, (reply) => parentPort!.postMessage(reply)));
