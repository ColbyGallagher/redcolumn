/// <reference lib="webworker" />
/**
 * The page's form scripts run in here, in a Web Worker, so that one that takes too long can be stopped
 * by ending the worker (see formScriptRunner.ts). The interpreter counts steps, but a regular
 * expression is run by the engine itself, which cannot be interrupted from inside: only another
 * thread can stop it. This file holds the work (`runFormJob`, which the runner also calls in place
 * when there is no Worker) and, in a worker, the message loop.
 */

import { FormRuntime, TOO_MUCH_DATA, TOTAL_VALUE_CHARS, type RuntimeField, type ScriptEvent, type ScriptNote } from './formRuntime';

/** The most fields, and the most characters (values and how they are shown), one `fill` sends back to the page. */
export const RESULT_FIELDS_MAX = 50_000;
export const RESULT_CHARS_MAX = TOTAL_VALUE_CHARS;

/** What every job needs: the form, and the scripts not to run (ones that took too long). */
interface Job {
  fields: RuntimeField[];
  calcOrder: string[];
  /** `scriptKey(field, event)` of each script to leave out. */
  skip: string[];
}

export type FormRequest =
  /** Runs every script once to list what is not run in them. */
  | (Job & { op: 'check' })
  /** The keystroke script of a field, for a change of `before` into `after`. */
  | (Job & { op: 'keystroke'; name: string; before: string; after: string })
  /** Sets values (each through the keystroke and validate scripts with `validate`), calculates, and formats what changed. */
  | (Job & { op: 'fill'; values: [string, string][]; validate: boolean; recalc: boolean });

export interface FillResult {
  /** Why a value was refused (with `validate`), or null. */
  refused: string | null;
  changed: string[];
  /** The value of each field that changed. */
  values: [string, string][];
  /** How each of them is shown. */
  formats: [string, { text: string; color: string | null }][];
  alerts: string[];
  notes: ScriptNote[];
}

export type FormResult = { notes: ScriptNote[] } | { ok: boolean; notes: ScriptNote[] } | FillResult;

/** Milliseconds one script may take on the clock inside the runtime: the worker's own stop comes after this. */
export const SCRIPT_CLOCK_MS = 1500;

/** Runs a request. `onScript` is told before each script runs, so the runner can time them. */
export function runFormJob(req: FormRequest, onScript: (field: string, event: ScriptEvent) => void = () => {}): FormResult {
  const rt = new FormRuntime(req.fields, req.calcOrder, { skip: new Set(req.skip), onScript, maxMs: SCRIPT_CLOCK_MS });
  switch (req.op) {
    case 'check':
      return { notes: rt.check() };
    case 'keystroke': {
      const ok = rt.keystroke(req.name, req.before, req.after);
      return { ok, notes: rt.notes };
    }
    case 'fill': {
      for (const [name, value] of req.values) {
        if (req.validate) {
          const r = rt.commit(name, value);
          if (!r.ok) return { refused: `${name}: ${r.message}`, changed: [], values: [], formats: [], alerts: [], notes: rt.notes };
          rt.set(name, r.value);
        } else rt.set(name, value);
      }
      const calculated = req.recalc ? rt.recalculate() : new Map<string, string>();
      const all = [...new Set([...req.values.map(([n]) => n), ...calculated.keys()])];
      // What goes back to the page has a limit of its own, over the values and their formats together.
      const changed: string[] = [];
      const values: [string, string][] = [];
      const formats: [string, { text: string; color: string | null }][] = [];
      let chars = 0;
      for (const n of all) {
        const v = rt.values.get(n) ?? '';
        const f = rt.format(n);
        if (changed.length >= RESULT_FIELDS_MAX || chars + v.length + f.text.length > RESULT_CHARS_MAX) {
          rt.notes.push({ field: n, event: 'calculate', text: `stopped: ${TOO_MUCH_DATA}` });
          continue;
        }
        chars += v.length + f.text.length;
        changed.push(n);
        values.push([n, v]);
        formats.push([n, f]);
      }
      return { refused: null, changed, values, formats, alerts: [...new Set(rt.alerts)], notes: rt.notes };
    }
  }
}

/** What a worker is sent, and what it sends back. */
export interface FormWorkerMessage {
  id: number;
  req: FormRequest;
}
export type FormWorkerReply = { id: number; type: 'script'; field: string; event: ScriptEvent } | { id: number; type: 'done'; result: FormResult } | { id: number; type: 'error'; message: string };

/** Handles one message: answers through `post` (a script's start, then the result or the error). */
export function handleFormMessage(data: FormWorkerMessage, post: (reply: FormWorkerReply) => void): void {
  const { id, req } = data;
  try {
    post({ id, type: 'done', result: runFormJob(req, (field, event) => post({ id, type: 'script', field, event })) });
  } catch (e) {
    post({ id, type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
}

// In a worker: answer messages. (Imported on the page, `self` is the window and this does nothing.)
if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = (e: MessageEvent<FormWorkerMessage>) => {
    // Only the page that started this worker can post to it, and its messages carry no origin: one from any other origin is ignored.
    if (e.origin && e.origin !== self.location.origin) return;
    handleFormMessage(e.data, (m) => self.postMessage(m));
  };
}
