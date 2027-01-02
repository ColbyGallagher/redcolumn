import { latestReady } from './documentSort.ts';
import type { DocumentSummary, RevisionTarget } from './documentsApi.ts';

/*
 * The project drawings open in tabs, kept on this device so the next start can open them again
 * (Preferences > General). Kept for each person on each server, and as ids alone.
 */

export interface KeptDrawing {
  projectId: string;
  documentId: string;
}

export interface KeptDrawings {
  /** In tab order. */
  drawings: KeptDrawing[];
  /** The document in front, or null when something else was. */
  front: string | null;
}

export type DrawingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

const PREFIX = 'redcolumn.serverDrawings:';
const keyOf = (server: string, userId: string) => `${PREFIX}${server}:${userId}`;

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** What was kept for this person on this server, or null. Unreadable storage is the same as none. */
export function loadDrawings(server: string, userId: string, storage?: DrawingStorage): KeptDrawings | null {
  try {
    const data = JSON.parse((storage ?? globalThis.localStorage).getItem(keyOf(server, userId)) ?? 'null') as {
      v?: unknown;
      drawings?: unknown;
      front?: unknown;
    } | null;
    if (data?.v !== 1 || !Array.isArray(data.drawings)) return null;
    const drawings = (data.drawings as Partial<KeptDrawing>[]).flatMap((d) =>
      d && isId(d.projectId) && isId(d.documentId) ? [{ projectId: d.projectId, documentId: d.documentId }] : [],
    );
    return drawings.length ? { drawings, front: isId(data.front) ? data.front : null } : null;
  } catch {
    return null;
  }
}

export function saveDrawings(server: string, userId: string, kept: KeptDrawings | null, storage?: DrawingStorage): void {
  try {
    const area = storage ?? globalThis.localStorage;
    if (!kept) return area.removeItem(keyOf(server, userId));
    const drawings = kept.drawings.map(({ projectId, documentId }) => ({ projectId, documentId }));
    area.setItem(keyOf(server, userId), JSON.stringify({ v: 1, drawings, front: kept.front }));
  } catch {
    // Storage may be full or blocked. The drawings just do not come back.
  }
}

/** Forgets one person's drawings on a server, everyone's on it, or all that are kept. */
export function forgetDrawings(of: { server?: string; userId?: string }, storage?: DrawingStorage): void {
  try {
    const area = storage ?? globalThis.localStorage;
    if (of.server !== undefined && of.userId !== undefined) return area.removeItem(keyOf(of.server, of.userId));
    const prefix = of.server === undefined ? PREFIX : keyOf(of.server, '');
    const keys = Array.from({ length: area.length }, (_, i) => area.key(i));
    for (const key of keys) if (key?.startsWith(prefix)) area.removeItem(key);
  } catch {
    // Blocked storage holds nothing of ours.
  }
}

/**
 * What to keep now: the drawings in tabs, and those still `waiting` to be opened, which keep their
 * places so that a server away for a while loses nothing.
 */
export function nextDrawings(
  kept: KeptDrawings | null,
  waiting: ReadonlySet<string>,
  open: readonly KeptDrawing[],
  front: string | null,
): KeptDrawings | null {
  const byId = new Map(open.map((d) => [d.documentId, d]));
  const held = (kept?.drawings ?? []).filter((d) => waiting.has(d.documentId) || byId.has(d.documentId));
  // With none waiting, the order of the tabs is the order.
  const order = held.some((d) => !byId.has(d.documentId)) ? [...held, ...open] : [...open, ...held];
  const drawings = [...new Map(order.map((d) => [d.documentId, byId.get(d.documentId) ?? d])).values()];
  // One still waiting stays the one to bring forward until another drawing is.
  const inFront = front ?? (kept?.front && waiting.has(kept.front) ? kept.front : null);
  return drawings.length ? { drawings, front: inFront } : null;
}

/**
 * Where a kept drawing now opens; `gone` when the server says it is no longer theirs to open, or
 * `wait` when that cannot be told. `offline` says the lists are copies this device kept.
 */
export function planDrawing(
  drawing: KeptDrawing,
  projects: readonly { id: string; role?: string | null }[],
  documents: readonly DocumentSummary[],
  offline: boolean,
): RevisionTarget | 'gone' | 'wait' {
  const missing = offline ? 'wait' : 'gone';
  if (!projects.some((p) => p.id === drawing.projectId && p.role)) return missing;
  const document = documents.find((d) => d.id === drawing.documentId);
  if (!document) return missing;
  const revision = latestReady(document);
  return revision ? { ...drawing, revisionId: revision.id } : 'wait';
}
