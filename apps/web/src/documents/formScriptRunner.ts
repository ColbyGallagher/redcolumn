/**
 * Runs a PDF form's scripts in a Web Worker with a time limit on each script. The interpreter counts
 * steps, but a regular expression is run by the browser's own engine, which cannot be interrupted from
 * inside, and a pattern the checks in formSandbox.ts let through can still take very long. So the
 * runner times the worker instead: when one script takes more than limits.scriptMs the worker is ended
 * (`terminate()`), the script is left out ("took too long") and the request is run again in a fresh
 * worker. Requests run one at a time.
 *
 * Where there is no Worker (the unit tests under Node) the request is run in place, under the
 * interpreter's own limits and clock check only; tests that need the real stop give the runner a
 * worker with `setFormWorkerFactory`.
 */

import { scriptKey, TOO_LONG, type RuntimeField, type ScriptEvent, type ScriptNote } from './formRuntime';
import { runFormJob, type FormRequest, type FormResult, type FormWorkerMessage, type FormWorkerReply, type FillResult } from './formWorker';

/** How long one script may run before the worker is ended, and how long a worker that has just started gets to load (milliseconds; tests shorten them). */
export const limits = { scriptMs: 2000, startMs: 6000 };
/** How many scripts may be left out and the request run again, before it is given up. */
const RETRIES = 6;

/** What the runner needs of a worker (a Web Worker, or an adapter in tests). */
export interface WorkerLike {
  postMessage(message: FormWorkerMessage): void;
  terminate(): void;
  onmessage: ((e: { data: FormWorkerReply }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  /** A message could not be read (for a Web Worker, `messageerror`). */
  onmessageerror?: ((e: unknown) => void) | null;
}

let factory: (() => WorkerLike) | null | undefined;

/** Chooses how workers are made: a function, or null to run in place. Without a call, a Web Worker is made where there is one. */
export function setFormWorkerFactory(make: (() => WorkerLike) | null | undefined): void {
  endWorker();
  factory = make;
}

function spawn(): WorkerLike | null {
  if (factory) return factory();
  if (factory === null || typeof Worker === 'undefined') return null;
  return new Worker(new URL('./formWorker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike;
}

let worker: WorkerLike | null = null;
let queue: Promise<unknown> = Promise.resolve();
let nextId = 1;

/** Ends the worker (when `w` is given, only if it is still the current one: a late timer must not end a newer worker). */
function endWorker(w?: WorkerLike) {
  if (w && worker !== w) {
    w.terminate();
    return;
  }
  worker?.terminate();
  worker = null;
}

type Outcome = { kind: 'done'; result: FormResult } | { kind: 'error'; message: string } | { kind: 'timeout'; field: string | null; event: ScriptEvent | null };

function once(req: FormRequest): Promise<Outcome> {
  const fresh = !worker;
  worker ??= spawn();
  const w = worker;
  if (!w) {
    // No worker: run in place.
    try {
      return Promise.resolve({ kind: 'done', result: runFormJob(req) });
    } catch (e) {
      return Promise.resolve({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }
  return new Promise<Outcome>((resolve) => {
    const id = nextId++;
    let last: { field: string; event: ScriptEvent } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: Outcome) => {
      clearTimeout(timer);
      w.onmessage = null;
      w.onerror = null;
      w.onmessageerror = null;
      resolve(outcome);
    };
    // The clock restarts as each script starts, so it is one script's time that is limited.
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        endWorker(w);
        finish({ kind: 'timeout', field: last?.field ?? null, event: last?.event ?? null });
      }, ms);
    };
    w.onmessage = (e) => {
      const m = e.data;
      if (m.id !== id) return;
      if (m.type === 'script') {
        last = { field: m.field, event: m.event };
        arm(limits.scriptMs);
      } else if (m.type === 'done') finish({ kind: 'done', result: m.result });
      else finish({ kind: 'error', message: m.message });
    };
    const fail = () => {
      endWorker(w);
      finish({ kind: 'error', message: 'The form script worker failed.' });
    };
    w.onerror = fail;
    w.onmessageerror = fail;
    arm(fresh ? limits.startMs : limits.scriptMs);
    try {
      w.postMessage({ id, req });
    } catch (e) {
      // The request could not be sent: the timer is cleared, and the worker is replaced.
      endWorker(w);
      finish({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  });
}

/** What the runner returns for each kind of request. */
export type ResultOf<R extends FormRequest> = R extends { op: 'check' } ? { notes: ScriptNote[] } : R extends { op: 'keystroke' } ? { ok: boolean; notes: ScriptNote[] } : FillResult;

/**
 * Runs a request in the worker. A script that takes more than limits.scriptMs is left out (the result's notes say
 * so) and the rest is run again from the start in a new worker. Rejects when the request cannot be run at all.
 */
export function runFormScripts<R extends FormRequest>(req: R): Promise<ResultOf<R>> {
  // With no scripts there is nothing that could take long: no worker is needed.
  if (!req.fields.some((f) => Object.keys(f.scripts).length)) {
    try {
      return Promise.resolve(runFormJob(req) as ResultOf<R>);
    } catch (e) {
      return Promise.reject(e);
    }
  }
  const job = async (): Promise<ResultOf<R>> => {
    const skip = new Set(req.skip);
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      const out = await once({ ...req, skip: [...skip] });
      if (out.kind === 'done') return out.result as ResultOf<R>;
      if (out.kind === 'error') throw new Error(out.message);
      if (!out.field || !out.event || skip.has(scriptKey(out.field, out.event))) break;
      skip.add(scriptKey(out.field, out.event));
    }
    throw new Error(`The form's scripts could not be run: ${TOO_LONG}`);
  };
  const next = queue.then(job, job);
  queue = next.catch(() => undefined);
  return next;
}

/** Only what the runtime reads of each field, so a form's fields are sent to the worker without their geometry and the rest. */
export function toRuntimeFields(fields: readonly RuntimeField[]): RuntimeField[] {
  return fields.map((f) => ({ name: f.name, type: f.type, value: f.value, scripts: f.scripts, options: f.options, readOnly: f.readOnly, required: f.required, defaultValue: f.defaultValue }));
}
