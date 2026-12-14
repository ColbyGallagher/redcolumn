import type { Markup } from '@nb/markup';
import { useEffect } from 'react';
import { settings } from '../settings/settings';
import { AutoCheckpointPolicy, CheckpointStore, indexedDbBackend, type CheckpointBy, type CheckpointThresholds } from './checkpoints';
import { diffSnapshots, snapshot, type Snapshot } from './messageUndo';

/** The app's checkpoints, kept in this browser profile (IndexedDB), shared by every document. */
let shared: CheckpointStore | null = null;
export function checkpointStore(): CheckpointStore {
  return (shared ??= new CheckpointStore(indexedDbBackend(), () => {
    const s = settings.get();
    return { maxPerDocument: s.checkpointMaxPerDocument, maxBytesPerDocument: s.checkpointMaxMb * 1024 * 1024 };
  }));
}

interface Watched {
  key: string;
  store: { all(): Markup[]; subscribe(listener: () => void): () => void; undoHistory(): { label: string; at: number }[] };
}

/** Preferences › Interface › Chat › Checkpoints, read at each change. */
const thresholds = (): CheckpointThresholds => {
  const s = settings.get();
  return { editCount: s.checkpointEditCount, bulkCount: s.checkpointBulkCount, deleteCount: s.checkpointDeleteCount };
};

const policies = new Map<string, AutoCheckpointPolicy>();
const policyFor = (key: string) => {
  let p = policies.get(key);
  if (!p) policies.set(key, (p = new AutoCheckpointPolicy(thresholds)));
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
  policyFor(key).taken();
  return taken;
}

/**
 * Automatic checkpoints of every open document's markups, whoever changes them: one when a
 * document is first seen, then after significant changes (a big delete, a bulk change, many edits),
 * and, with edits waiting, when the person stops: the window loses focus or is hidden, or the
 * document closes. No timer. Checkpoints the same as the last are skipped.
 */
export function useAutoCheckpoints(docs: readonly Watched[]) {
  const keys = docs.map((d) => d.key).join('\n');
  useEffect(() => {
    const offs: (() => void)[] = [];
    const last = new Map<string, Snapshot>();
    const take = (d: Watched, by: CheckpointBy, label: string) => {
      let markups: Markup[];
      try {
        markups = d.store.all();
      } catch {
        return; // The document's store is already closed.
      }
      void checkpointNow(d.key, markups, by, label).catch(() => undefined);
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
          const kind = policy.kindOf(changes.length, changes.filter((c) => !c.after).length);
          if (policy.noteEdit(changes.length, kind) === 'now' && !assistantWorking) take(d, 'you', d.store.undoHistory()[0]?.label ?? '');
        }),
      );
    }
    const settle = () => {
      for (const d of docs) if (!assistantWorking && policyFor(d.key).settle()) take(d, 'you', d.store.undoHistory()[0]?.label ?? '');
    };
    const onHidden = () => {
      if (document.visibilityState === 'hidden') settle();
    };
    window.addEventListener('blur', settle);
    window.addEventListener('pagehide', settle);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('blur', settle);
      window.removeEventListener('pagehide', settle);
      document.removeEventListener('visibilitychange', onHidden);
      offs.forEach((off) => off());
      // A document closing (or the set changing): its waiting edits are kept now.
      settle();
    };
    // The documents by key: a re-render with the same documents keeps the subscriptions.
  }, [keys]);
}
