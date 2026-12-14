import type { Markup } from '@nb/markup';

/**
 * Undo and Redo for one assistant message: exactly the markup edits that message made, even when
 * the person (or a later message) changed other things afterwards. The chat records a snapshot
 * of the markups before and after each tool the message ran (`snapshot`, `diffSnapshots`), joins
 * them (`composeChanges`), and `revertChanges` applies the inverse (or, for Redo, the change
 * again) as one ordinary undo step, so Ctrl+Z takes back the Undo itself.
 *
 * Edge cases, field by field (top-level markup fields; `modifiedAt` and `seq` are never compared or written,
 * the store stamps it):
 * - The person changed a field the message also changed: their value is kept, the markup is
 *   reported as `changedSince`, and the message's other fields on it are still reverted.
 * - The person changed only fields the message did not touch: those stay; the message's revert.
 * - A markup the message added is removed by Undo even if the person edited it since: the
 *   assistant made it, so taking the message back takes it away.
 * - A markup the person deleted since: skipped as `gone`. A markup Redo would add that already
 *   exists (the id came back): skipped as `exists`.
 * - Locked markups are never touched: skipped as `locked`.
 * - Undo twice is a no-op: the second time each field already holds the value it reverts to, so
 *   nothing differs from the target and nothing is written. Redo after Undo goes back the other way.
 * - Ids reused: changes are matched by id only, so a markup re-added under the same id by
 *   someone else is treated as that markup.
 */

export interface UndoableStore {
  get(id: string): Markup | undefined;
  all(): Markup[];
  add(m: Markup): void;
  update(id: string, patch: Partial<Omit<Markup, 'id'>>): void;
  remove(ids: Iterable<string>): void;
  batch(fn: () => void): void;
  checkpoint(): void;
  readonly readOnly?: boolean;
}

export interface MarkupChange {
  id: string;
  before: Markup | null;
  after: Markup | null;
}

export type Snapshot = ReadonlyMap<string, Markup>;

export interface RevertReport {
  applied: number;
  skipped: { id: string; reason: 'changedSince' | 'gone' | 'exists' | 'locked' }[];
}

/** Fields the store writes on its own, never a conflict and never patched. */
// The number in the Markups list (seq) is given again when a markup comes back, as with Edit › Undo.
const IGNORED = new Set(['modifiedAt', 'seq']);

/** Deep equality for JSON-like values, ignoring key order and keys whose value is undefined. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return Number.isNaN(a) && Number.isNaN(b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => deepEqual(v, bb[i]));
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  for (const k of keys) if (!deepEqual(ra[k], rb[k])) return false;
  return true;
}

/** Two markups the same, apart from what the store stamps. */
function sameMarkup(a: Markup, b: Markup): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if (!IGNORED.has(k) && !deepEqual((a as unknown as Record<string, unknown>)[k], (b as unknown as Record<string, unknown>)[k])) return false;
  return true;
}

export function snapshot(store: Pick<UndoableStore, 'all'>): Snapshot {
  return new Map(store.all().map((m) => [m.id, m]));
}

export function diffSnapshots(before: Snapshot, after: Snapshot): MarkupChange[] {
  const changes: MarkupChange[] = [];
  for (const [id, b] of before) {
    const a = after.get(id);
    if (!a) changes.push({ id, before: b, after: null });
    else if (a !== b && !sameMarkup(a, b)) changes.push({ id, before: b, after: a });
  }
  for (const [id, a] of after) if (!before.has(id)) changes.push({ id, before: null, after: a });
  return changes;
}

export function composeChanges(first: readonly MarkupChange[], then: readonly MarkupChange[]): MarkupChange[] {
  const out = new Map<string, MarkupChange>();
  for (const c of first) out.set(c.id, c);
  for (const c of then) {
    const prev = out.get(c.id);
    out.set(c.id, prev ? { id: c.id, before: prev.before, after: c.after } : c);
  }
  return [...out.values()].filter((c) => !(c.before === null && c.after === null) && !(c.before && c.after && sameMarkup(c.before, c.after)));
}

export function revertChanges(store: UndoableStore, changes: readonly MarkupChange[], direction: 'undo' | 'redo'): RevertReport {
  if (store.readOnly) throw new Error('This document is read-only.');
  const report: RevertReport = { applied: 0, skipped: [] };
  store.checkpoint();
  store.batch(() => {
    for (const change of changes) {
      const from = direction === 'undo' ? change.after : change.before;
      const to = direction === 'undo' ? change.before : change.after;
      const current = store.get(change.id);
      if (!from && to) {
        if (current) report.skipped.push({ id: change.id, reason: 'exists' });
        else {
          store.add(to);
          report.applied++;
        }
        continue;
      }
      if (!current) {
        report.skipped.push({ id: change.id, reason: 'gone' });
        continue;
      }
      if (current.locked) {
        report.skipped.push({ id: change.id, reason: 'locked' });
        continue;
      }
      if (from && !to) {
        store.remove([change.id]);
        report.applied++;
        continue;
      }
      if (!from || !to) continue;
      const f = from as unknown as Record<string, unknown>;
      const t = to as unknown as Record<string, unknown>;
      const c = current as unknown as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      let conflicted = false;
      for (const key of new Set([...Object.keys(f), ...Object.keys(t)])) {
        if (key === 'id' || IGNORED.has(key) || deepEqual(f[key], t[key])) continue;
        if (deepEqual(c[key], t[key])) continue;
        if (deepEqual(c[key], f[key])) patch[key] = t[key];
        else conflicted = true;
      }
      if (Object.keys(patch).length) {
        store.update(change.id, patch as Partial<Omit<Markup, 'id'>>);
        report.applied++;
      }
      if (conflicted) report.skipped.push({ id: change.id, reason: 'changedSince' });
    }
  });
  store.checkpoint();
  return report;
}
