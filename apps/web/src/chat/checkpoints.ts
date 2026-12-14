import type { Markup } from '@nb/markup';
import { deepEqual, type UndoableStore } from './messageUndo';

/**
 * Automatic checkpoints of a document's markups, for every edit (the person's or the
 * assistant's), kept on this device and bounded per document. A checkpoint is a copy of the
 * markups only: the PDF's own contents are kept as Document › Revisions (storage/fileStore.ts
 * keepRevision), and the step-by-step history is the store's Undo. Restoring a checkpoint is one
 * undo step, so it can itself be undone.
 */

export type CheckpointBy = 'you' | 'assistant' | 'restore' | 'open';

export interface Checkpoint {
  id: string;
  docKey: string;
  at: number;
  by: CheckpointBy;
  label: string;
  markups: Markup[];
  count: number;
  /** Size of the markups as JSON, for the per-document limit. */
  bytes: number;
  /** Cheap fingerprint of the markups, to skip a checkpoint identical to the last. */
  digest: string;
}

export interface CheckpointBackend {
  list(docKey: string): Promise<Checkpoint[]>;
  put(c: Checkpoint): Promise<void>;
  remove(docKey: string, ids: readonly string[]): Promise<void>;
}

export interface CheckpointLimits {
  maxPerDocument: number;
  maxBytesPerDocument: number;
}

export const DEFAULT_LIMITS: CheckpointLimits = { maxPerDocument: 60, maxBytesPerDocument: 25 * 1024 * 1024 };

export function memoryBackend(): CheckpointBackend {
  const byDoc = new Map<string, Checkpoint[]>();
  return {
    list: async (docKey) => [...(byDoc.get(docKey) ?? [])],
    put: async (c) => {
      byDoc.set(c.docKey, [...(byDoc.get(c.docKey) ?? []).filter((x) => x.id !== c.id), c]);
    },
    remove: async (docKey, ids) => {
      const drop = new Set(ids);
      byDoc.set(docKey, (byDoc.get(docKey) ?? []).filter((x) => !drop.has(x.id)));
    },
  };
}

const STORE = 'checkpoints';

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** IndexedDB on this device; falls back to memory where it cannot open (private mode, node). */
export function indexedDbBackend(name = 'redcolumn-checkpoints'): CheckpointBackend {
  const fallback = memoryBackend();
  let db: Promise<IDBDatabase | null> | null = null;
  const open = () =>
    (db ??= new Promise<IDBDatabase | null>((resolve) => {
      try {
        if (typeof indexedDB === 'undefined') return resolve(null);
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' }).createIndex('docKey', 'docKey');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    }));
  return {
    async list(docKey) {
      const d = await open();
      if (!d) return fallback.list(docKey);
      return done(d.transaction(STORE).objectStore(STORE).index('docKey').getAll(docKey)) as Promise<Checkpoint[]>;
    },
    async put(c) {
      const d = await open();
      if (!d) return fallback.put(c);
      await done(d.transaction(STORE, 'readwrite').objectStore(STORE).put(c));
    },
    async remove(docKey, ids) {
      const d = await open();
      if (!d) return fallback.remove(docKey, ids);
      const tx = d.transaction(STORE, 'readwrite');
      for (const id of ids) tx.objectStore(STORE).delete(id);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
  };
}

/** A fast string hash (FNV-1a, 32 bit) as hex. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/** JSON with sorted keys, so the same markups give the same text. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function fingerprint(markups: readonly Markup[]): { digest: string; bytes: number } {
  const sorted = [...markups].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const text = stableJson(sorted);
  return { digest: `${markups.length}:${hash(text)}`, bytes: text.length };
}

export class CheckpointStore {
  private backend: CheckpointBackend;
  private limits: () => CheckpointLimits;
  private now: () => number;
  private newId: () => string;
  private listeners = new Set<(docKey: string) => void>();

  /** `limits` may be a function, read at each capture, so a changed preference applies at once. */
  constructor(backend: CheckpointBackend, limits: Partial<CheckpointLimits> | (() => CheckpointLimits) = {}, now: () => number = Date.now, newId: () => string = () => crypto.randomUUID()) {
    this.backend = backend;
    this.limits = typeof limits === 'function' ? limits : () => ({ ...DEFAULT_LIMITS, ...limits });
    this.now = now;
    this.newId = newId;
  }

  /** Newest first. */
  async list(docKey: string): Promise<Checkpoint[]> {
    return (await this.backend.list(docKey)).sort((a, b) => b.at - a.at);
  }

  /** Keeps the markups as a checkpoint; null when they are the same as the newest one. */
  async capture(docKey: string, markups: readonly Markup[], by: CheckpointBy, label: string): Promise<Checkpoint | null> {
    const { digest, bytes } = fingerprint(markups);
    const existing = await this.list(docKey);
    if (existing[0]?.digest === digest) return null;
    const checkpoint: Checkpoint = { id: this.newId(), docKey, at: this.now(), by, label, markups: [...markups], count: markups.length, bytes, digest };
    await this.backend.put(checkpoint);
    // Oldest go first once the document has too many, or too many bytes.
    const kept = [checkpoint, ...existing];
    const drop: string[] = [];
    let total = kept.reduce((n, c) => n + c.bytes, 0);
    const limits = this.limits();
    while (kept.length > 1 && (kept.length > limits.maxPerDocument || total > limits.maxBytesPerDocument)) {
      const old = kept.pop()!;
      total -= old.bytes;
      drop.push(old.id);
    }
    if (drop.length) await this.backend.remove(docKey, drop);
    for (const l of this.listeners) l(docKey);
    return checkpoint;
  }

  onChange(listener: (docKey: string) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
}

export interface CheckpointDiff {
  /** In the checkpoint but not now: restoring brings them back. */
  added: number;
  /** Here now but not in the checkpoint: restoring removes them. */
  removed: number;
  /** In both but different: restoring puts the checkpoint's back. */
  changed: number;
}

function sameIgnoringStamp(a: Markup, b: Markup): boolean {
  return deepEqual({ ...a, modifiedAt: 0, seq: 0 }, { ...b, modifiedAt: 0, seq: 0 });
}

export function diffAgainst(checkpoint: readonly Markup[], current: readonly Markup[]): CheckpointDiff {
  const now = new Map(current.map((m) => [m.id, m]));
  const then = new Map(checkpoint.map((m) => [m.id, m]));
  let added = 0;
  let changed = 0;
  for (const [id, m] of then) {
    const c = now.get(id);
    if (!c) added++;
    else if (c !== m && !sameIgnoringStamp(c, m)) changed++;
  }
  const removed = current.filter((m) => !then.has(m.id)).length;
  return { added, removed, changed };
}

/** Makes the store's markups the checkpoint's, as one undo step. */
export function restoreCheckpoint(store: UndoableStore, checkpoint: Pick<Checkpoint, 'markups'>): CheckpointDiff {
  if (store.readOnly) throw new Error('This document is read-only.');
  const current = store.all();
  const diff = diffAgainst(checkpoint.markups, current);
  const then = new Map(checkpoint.markups.map((m) => [m.id, m]));
  store.checkpoint();
  store.batch(() => {
    const gone = current.filter((m) => !then.has(m.id)).map((m) => m.id);
    if (gone.length) store.remove(gone);
    for (const m of checkpoint.markups) {
      const c = store.get(m.id);
      if (!c) store.add(m);
      else if (!sameIgnoringStamp(c, m)) {
        // Fields the checkpoint lacks are cleared; the rest take its values.
        const patch: Record<string, unknown> = {};
        for (const key of new Set([...Object.keys(c), ...Object.keys(m)])) if (key !== 'id' && key !== 'modifiedAt' && key !== 'seq') patch[key] = (m as unknown as Record<string, unknown>)[key];
        store.update(m.id, patch as Partial<Omit<Markup, 'id'>>);
      }
    }
  });
  store.checkpoint();
  return diff;
}

export type EditKind = 'edit' | 'delete' | 'bulk' | 'assistant';

/** How many changed markups make an automatic checkpoint (Preferences › Interface › Chat). */
export interface CheckpointThresholds {
  /** Markups changed since the last checkpoint. */
  editCount: number;
  /** Markups changed at once: a bulk change (an import, a paste, Apply to All). */
  bulkCount: number;
  /** Markups deleted at once. */
  deleteCount: number;
}

export const DEFAULT_THRESHOLDS: CheckpointThresholds = { editCount: 10, bulkCount: 20, deleteCount: 3 };

/**
 * When to take an automatic checkpoint, by what changed rather than by the clock: at once after a
 * bulk change, a big delete or an assistant message, after enough edits, and when the person stops
 * (settle(): the window loses focus or the document closes) with edits waiting. No timers.
 */
export class AutoCheckpointPolicy {
  private pending = 0;
  private readonly thresholds: () => CheckpointThresholds;

  constructor(thresholds: () => CheckpointThresholds = () => DEFAULT_THRESHOLDS) {
    this.thresholds = thresholds;
  }

  /** What a store change was, from how many markups it changed and how many of those it removed. */
  kindOf(changedMarkups: number, removed: number): EditKind {
    const t = this.thresholds();
    return changedMarkups >= t.bulkCount ? 'bulk' : removed >= t.deleteCount ? 'delete' : 'edit';
  }

  /** 'now' after a big delete, a bulk change, an assistant message, or enough edits; else 'later'. */
  noteEdit(changedMarkups: number, kind: EditKind): 'now' | 'later' {
    if (changedMarkups <= 0 && kind !== 'assistant') return 'later';
    const t = this.thresholds();
    this.pending += Math.max(0, changedMarkups);
    if (kind === 'bulk' || kind === 'assistant' || (kind === 'delete' && changedMarkups >= t.deleteCount) || this.pending >= t.editCount) return 'now';
    return 'later';
  }

  /** The person stopped editing: true when edits are waiting for a checkpoint. */
  settle(): boolean {
    return this.pending > 0;
  }

  taken(): void {
    this.pending = 0;
  }
}
