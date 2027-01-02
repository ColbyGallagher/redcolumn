import { createJob, type Job } from './documentJobs.ts';
import type { AddItem } from './multiAdd.ts';
import type { UploadAttempt } from './upload.ts';

/*
 * The files being added, at most two on the way at once. One that fails does not stop the others,
 * and only those that failed are tried again, carrying on where the server got to.
 */

export const AT_ONCE = 2;

export interface QueueEntry {
  id: number;
  item: AddItem;
  status: 'waiting' | 'uploading' | 'done' | 'failed' | 'cancelled';
  sent: number;
  error?: unknown;
  context?: unknown;
}

export interface Sending {
  attempt: UploadAttempt;
  signal: AbortSignal;
  onProgress(sent: number): void;
  /** What `context` gave when the file was added, or last tried again. */
  context: unknown;
}

export interface UploadQueue {
  state: Job<readonly QueueEntry[]>;
  add(items: readonly AddItem[]): void;
  /** Stops what is on the way and what has not started. */
  cancel(): void;
  /** Tries again those that failed and `may` be. */
  retry(may: (error: unknown) => boolean): void;
  dismiss(): void;
}

export function createUploadQueue(
  send: (item: AddItem, how: Sending) => Promise<void>,
  context: () => unknown = () => undefined,
): UploadQueue {
  const state = createJob<readonly QueueEntry[]>([]);
  const attempts = new Map<number, UploadAttempt>();
  const running = new Map<number, AbortController>();
  let lastId = 0;

  const change = (id: number, to: Partial<QueueEntry>) =>
    state.set((entries) => entries.map((e) => (e.id === id ? { ...e, ...to } : e)));

  const pump = () => {
    while (running.size < AT_ONCE) {
      const next = state.get().find((e) => e.status === 'waiting');
      if (!next) return;
      void run(next);
    }
  };

  const run = async ({ id, item, context: stood }: QueueEntry) => {
    const abort = new AbortController();
    running.set(id, abort);
    let attempt = attempts.get(id);
    if (!attempt) attempts.set(id, (attempt = {}));
    change(id, { status: 'uploading', sent: 0, error: undefined });
    try {
      await send(item, { attempt, signal: abort.signal, onProgress: (sent) => change(id, { sent }), context: stood });
      // Cancelled too late to stop it: it is in the project, so it is said to be.
      change(id, { status: 'done', sent: item.file.size });
    } catch (error) {
      change(id, abort.signal.aborted ? { status: 'cancelled' } : { status: 'failed', error });
    } finally {
      running.delete(id);
      pump();
    }
  };

  return {
    state,
    add(items) {
      const now = context();
      state.set((entries) => [...entries, ...items.map((item) => ({ id: ++lastId, item, status: 'waiting' as const, sent: 0, context: now }))]);
      pump();
    },
    cancel() {
      state.set((entries) => entries.map((e) => (e.status === 'waiting' ? { ...e, status: 'cancelled' } : e)));
      for (const abort of running.values()) abort.abort();
    },
    retry(may) {
      const now = context();
      state.set((entries) => entries.map((e) => (e.status === 'failed' && may(e.error) ? { ...e, status: 'waiting', context: now } : e)));
      pump();
    },
    dismiss() {
      state.set((entries) => entries.filter((e) => e.status === 'waiting' || e.status === 'uploading'));
    },
  };
}
