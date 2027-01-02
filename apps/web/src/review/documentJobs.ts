import { useSyncExternalStore } from 'react';
import type { ServerWorkspace } from './serverWorkspace.ts';

/*
 * Work on a project's documents that outlasts the panel that started it: the panel goes when a
 * document is opened or another view comes to the front, and comes back to the same work. Each is
 * one person's: somebody else signing in here sees none of it.
 */

export interface Job<S> {
  get(): S;
  set(next: S | ((current: S) => S)): void;
  subscribe(listener: () => void): () => void;
}

export function createJob<S>(initial: S): Job<S> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next) {
      state = typeof next === 'function' ? (next as (current: S) => S)(state) : next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

const all = new WeakMap<ServerWorkspace, Map<string, unknown>>();

/** What is kept under `key` for as long as the workspace is, made the first time it is asked for. */
export function keptFor<T extends object>(workspace: ServerWorkspace, key: string, create: () => T): T {
  let kept = all.get(workspace);
  if (!kept) all.set(workspace, (kept = new Map()));
  let value = kept.get(key) as T | undefined;
  if (!value) kept.set(key, (value = create()));
  return value;
}

/** What the work of one kind on a project is kept under: one person's, on one server. */
export const workKey = (workspace: Pick<ServerWorkspace, 'storageKey' | 'userId'>, kind: 'upload' | 'export', projectId: string): string =>
  JSON.stringify([kind, workspace.storageKey, workspace.userId, projectId]);

export const useJob = <S>(job: Job<S>): S => useSyncExternalStore(job.subscribe, job.get);
