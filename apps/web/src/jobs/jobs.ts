import { useSyncExternalStore } from 'react';
import { JobQueue, type Job, type JobContext, type JobOptions } from './jobQueue';

/**
 * The app's jobs (OCR, compare, bulk commands, page operations, indexing, …): see jobQueue.ts. Each
 * shows in the jobs bar with its progress and Cancel until it finishes. A job's kind lets the app
 * tell what is running (to disable what would clash with it).
 */
export type { Job, JobContext, JobOptions };
export { abortError, formatEta, isAbort } from './jobQueue';

/** The lane of long jobs that change or read whole documents: they run one at a time, the rest wait. */
export const HEAVY = 'heavy';

const queue = new JobQueue();

/** Starts a job that runs until `end` is called (in a `finally`), for work not in one function. */
export const startJob = (label: string, options: JobOptions = {}) => queue.start(label, options);

/** Runs `work` as a job; resolves with its result, or rejects (with an AbortError if cancelled). */
export const runJob = <T,>(label: string, work: (ctx: JobContext) => Promise<T>, options: JobOptions = {}): Promise<T> => queue.run(label, work, options);

/** The jobs now, running and waiting. */
export const runningJobs = (): readonly Job[] => queue.list();

export const cancelAllJobs = () => queue.cancelAll();

export function useJobs(): readonly Job[] {
  return useSyncExternalStore(queue.subscribe, queue.list);
}

/** Whether a job of this kind is waiting its turn (not yet running). */
export function useJobWaiting(kind: string): boolean {
  return useSyncExternalStore(queue.subscribe, () => queue.list().some((j) => j.kind === kind && j.state === 'queued'));
}

/** Whether a job of this kind is running (not just waiting its turn). */
export function useJobRunning(kind: string): boolean {
  return useSyncExternalStore(queue.subscribe, () => queue.list().some((j) => j.kind === kind && j.state !== 'queued'));
}
