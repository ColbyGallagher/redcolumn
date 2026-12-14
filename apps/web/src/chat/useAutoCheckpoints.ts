import type { Markup } from '@nb/markup';
import { useEffect } from 'react';
import { AutoCheckpointPolicy, CheckpointStore, indexedDbBackend, type CheckpointBy, type EditKind } from './checkpoints';
import { diffSnapshots, snapshot, type Snapshot } from './messageUndo';

/** The app's checkpoints, kept in this browser profile (IndexedDB), shared by every document. */
let shared: CheckpointStore | null = null;
export function checkpointStore(): CheckpointStore {
  return (shared ??= new CheckpointStore(indexedDbBackend()));
}

interface Watched {
  key: string;
  store: { all(): Markup[]; subscribe(listener: () => void): () => void; undoHistory(): { label: string; at: number }[] };
}

/** How often edits waiting for a checkpoint are looked at. The policy decides whether to take one. */
const TICK_MS = 20_000;

/** A change of this many markups at once is a bulk change (an import, a paste, Apply to All). */
const BULK = 20;

const policies = new Map<string, AutoCheckpointPolicy>();
const policyFor = (key: string) => {
  let p = policies.get(key);
  if (!p) policies.set(key, (p = new AutoCheckpointPolicy()));
  return p;
};

/** While the assistant is answering, its edits wait for the checkpoint at the end of its message. */
let assistantWorking = false;
export function setAssistantWorking(on: boolean) {
  assistantWorking = on;
}

/** Takes a checkpoint of a document now (the end of an assistant message, a restore). */
export async function checkpointNow(key: string, markups: readonly Markup[], by: CheckpointBy, label: string) {
  const taken = await checkpointStore().capture(key, markups, by, label);
  policyFor(key).taken(Date.now());
  return taken;
}

/**
 * Automatic checkpoints of every open document's markups, whoever changes them: one when a
 * document is first seen, then after significant changes (a big delete, a bulk change, many edits)
 * and every couple of minutes while edits are waiting. Checkpoints the same as the last are skipped.
 */
export function useAutoCheckpoints(docs: readonly Watched[]) {
  const keys = docs.map((d) => d.key).join('\n');
  useEffect(() => {
    const offs: (() => void)[] = [];
    const last = new Map<string, Snapshot>();
    const take = (d: Watched, by: CheckpointBy, label: string) => {
      void checkpointNow(d.key, d.store.all(), by, label).catch(() => undefined);
    };
    for (const d of docs) {
      const policy = policyFor(d.key);
      last.set(d.key, snapshot(d.store));
      take(d, 'open', '');
      offs.push(
        d.store.subscribe(() => {
          const now = snapshot(d.store);
          const changes = diffSnapshots(last.get(d.key) ?? new Map(), now);
          last.set(d.key, now);
          const removed = changes.filter((c) => !c.after).length;
          const kind: EditKind = changes.length >= BULK ? 'bulk' : removed >= 3 ? 'delete' : 'edit';
          if (policy.noteEdit(changes.length, kind, Date.now()) === 'now' && !assistantWorking) take(d, 'you', d.store.undoHistory()[0]?.label ?? '');
        }),
      );
    }
    const timer = setInterval(() => {
      for (const d of docs) if (!assistantWorking && policyFor(d.key).tick(Date.now())) take(d, 'you', d.store.undoHistory()[0]?.label ?? '');
    }, TICK_MS);
    return () => {
      clearInterval(timer);
      offs.forEach((off) => off());
    };
    // The documents by key: a re-render with the same documents keeps the subscriptions.
  }, [keys]);
}
