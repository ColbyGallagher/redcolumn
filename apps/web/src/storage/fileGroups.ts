import { useSyncExternalStore } from 'react';

/**
 * File Access groups: named lists of library documents for quick access (a project's
 * drawings, today's review set). Groups can be nested into sub-groups like folders.
 * A document can be in several groups; groups only hold ids, so removing a document
 * from a group never removes it from the device.
 */
export interface FileGroup {
  id: string;
  name: string;
  fileIds: string[];
  collapsed: boolean;
  /** Parent group id when nested as a sub-group; omitted for top-level groups. */
  parentId?: string;
}

const KEY = 'nb.fileGroups';

/** Cleans persisted group data: drops malformed items, broken parent links, and cycles. */
export function sanitizeFileGroups(raw: unknown): FileGroup[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const cleaned: FileGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const g = item as Partial<FileGroup>;
    if (typeof g.id !== 'string' || !g.id || typeof g.name !== 'string' || !Array.isArray(g.fileIds)) continue;
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    const parentId = typeof g.parentId === 'string' && g.parentId && g.parentId !== g.id ? g.parentId : undefined;
    const fileIds = [...new Set(g.fileIds.filter((f): f is string => typeof f === 'string'))];
    cleaned.push(parentId ? { id: g.id, name: g.name, fileIds, collapsed: Boolean(g.collapsed), parentId } : { id: g.id, name: g.name, fileIds, collapsed: Boolean(g.collapsed) });
  }

  const byId = new Map(cleaned.map((g) => [g.id, g]));
  for (const g of cleaned) {
    if (!g.parentId) continue;
    if (!byId.has(g.parentId)) {
      delete g.parentId;
      continue;
    }
    const visited = new Set<string>([g.id]);
    let cur: string | undefined = g.parentId;
    while (cur) {
      if (visited.has(cur)) {
        delete g.parentId;
        break;
      }
      visited.add(cur);
      cur = byId.get(cur)?.parentId;
    }
  }
  return cleaned;
}

/** Direct child groups of `parentId` (or top-level groups when `parentId` is omitted). */
export function childGroupsOf(groups: readonly FileGroup[], parentId?: string): FileGroup[] {
  return groups.filter((g) => g.parentId === parentId);
}

/** All groups in depth-first tree order, with their nesting depth (0 for top-level). */
export function flattenGroupsInOrder(groups: readonly FileGroup[]): { group: FileGroup; depth: number }[] {
  const out: { group: FileGroup; depth: number }[] = [];
  const visited = new Set<string>();
  const walk = (parentId: string | undefined, depth: number) => {
    for (const g of groups) {
      if (g.parentId !== parentId || visited.has(g.id)) continue;
      visited.add(g.id);
      out.push({ group: g, depth });
      walk(g.id, depth + 1);
    }
  };
  walk(undefined, 0);
  return out;
}

/** All descendant group ids under `id` (not including `id` itself). */
export function descendantGroupIds(groups: readonly FileGroup[], id: string): Set<string> {
  const out = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const g of groups) {
      if (g.parentId === cur && !out.has(g.id)) {
        out.add(g.id);
        stack.push(g.id);
      }
    }
  }
  return out;
}

/** Unique file ids contained in group `id` and all of its descendant sub-groups. */
export function collectGroupFileIds(groups: readonly FileGroup[], id: string): string[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const root = byId.get(id);
  if (!root) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  const visitedGroups = new Set<string>();
  const walk = (group: FileGroup) => {
    if (visitedGroups.has(group.id)) return;
    visitedGroups.add(group.id);
    for (const fid of group.fileIds) {
      if (!seen.has(fid)) {
        seen.add(fid);
        result.push(fid);
      }
    }
    for (const child of groups) {
      if (child.parentId === group.id) walk(child);
    }
  };
  walk(root);
  return result;
}

/** Display path for a group, e.g. `Project A / Level 2`. */
export function groupPath(groups: readonly FileGroup[], id: string): string {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const parts: string[] = [];
  const visited = new Set<string>();
  let cur = byId.get(id);
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    parts.unshift(cur.name);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return parts.join(' / ');
}

/** True when group `id` can be moved under `newParentId` (or to top-level when omitted). */
export function canReparentGroup(groups: readonly FileGroup[], id: string, newParentId?: string): boolean {
  const g = groups.find((x) => x.id === id);
  if (!g) return false;
  if (g.parentId === newParentId) return false;
  if (newParentId === undefined) return true;
  if (newParentId === id) return false;
  if (!groups.some((x) => x.id === newParentId)) return false;
  return !descendantGroupIds(groups, id).has(newParentId);
}

export function createGroup(groups: readonly FileGroup[], opts: { id: string; name: string; fileIds?: readonly string[]; parentId?: string }): FileGroup[] {
  const parentId = opts.parentId && groups.some((g) => g.id === opts.parentId) ? opts.parentId : undefined;
  const created: FileGroup = parentId
    ? { id: opts.id, name: opts.name, fileIds: [...new Set(opts.fileIds ?? [])], collapsed: false, parentId }
    : { id: opts.id, name: opts.name, fileIds: [...new Set(opts.fileIds ?? [])], collapsed: false };
  const base = parentId ? groups.map((g) => (g.id === parentId && g.collapsed ? { ...g, collapsed: false } : g)) : [...groups];
  return [...base, created];
}

export function removeGroup(groups: readonly FileGroup[], id: string): FileGroup[] {
  const drop = descendantGroupIds(groups, id);
  drop.add(id);
  return groups.filter((g) => !drop.has(g.id));
}

/** Moves a group up or down among its siblings (groups sharing the same parentId). */
export function moveGroup(groups: readonly FileGroup[], id: string, by: -1 | 1): FileGroup[] {
  const g = groups.find((x) => x.id === id);
  if (!g) return [...groups];
  const siblingIndices: number[] = [];
  groups.forEach((x, idx) => {
    if (x.parentId === g.parentId) siblingIndices.push(idx);
  });
  const pos = siblingIndices.findIndex((idx) => groups[idx]!.id === id);
  const targetPos = pos + by;
  if (pos < 0 || targetPos < 0 || targetPos >= siblingIndices.length) return [...groups];
  const next = [...groups];
  const a = siblingIndices[pos]!;
  const b = siblingIndices[targetPos]!;
  [next[a], next[b]] = [next[b]!, next[a]!];
  return next;
}

export function reparentGroup(groups: readonly FileGroup[], id: string, newParentId?: string): FileGroup[] {
  if (!canReparentGroup(groups, id, newParentId)) return [...groups];
  return groups.map((g) => {
    if (g.id === id) {
      if (newParentId) return { ...g, parentId: newParentId };
      const { parentId: _removed, ...rest } = g;
      return rest;
    }
    if (newParentId && g.id === newParentId && g.collapsed) {
      return { ...g, collapsed: false };
    }
    return g;
  });
}

function load(): FileGroup[] {
  try {
    return sanitizeFileGroups(JSON.parse(localStorage.getItem(KEY) ?? '[]'));
  } catch {
    return [];
  }
}

let groups = load();
const listeners = new Set<() => void>();

function commit(next: FileGroup[]) {
  groups = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(groups));
  } catch {
    // Not persisted; the groups last for this visit.
  }
  listeners.forEach((l) => l());
}

const edit = (id: string, fn: (g: FileGroup) => FileGroup) => commit(groups.map((g) => (g.id === id ? fn(g) : g)));

export const fileGroups = {
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  get: () => groups,
  create(name: string, fileIds: string[] = [], parentId?: string): string {
    const id = crypto.randomUUID();
    commit(createGroup(groups, { id, name, fileIds, parentId }));
    return id;
  },
  rename: (id: string, name: string) => edit(id, (g) => ({ ...g, name })),
  remove: (id: string) => commit(removeGroup(groups, id)),
  toggle: (id: string) => edit(id, (g) => ({ ...g, collapsed: !g.collapsed })),
  expand: (id: string) => edit(id, (g) => (g.collapsed ? { ...g, collapsed: false } : g)),
  add: (id: string, fileId: string) => edit(id, (g) => (g.fileIds.includes(fileId) ? g : { ...g, fileIds: [...g.fileIds, fileId], collapsed: false })),
  removeFile: (id: string, fileId: string) => edit(id, (g) => ({ ...g, fileIds: g.fileIds.filter((f) => f !== fileId) })),
  /** Moves a group up or down among its siblings. */
  move: (id: string, by: -1 | 1) => commit(moveGroup(groups, id, by)),
  /** Moves a group under another group (or to top-level when `parentId` is omitted). */
  reparent: (id: string, parentId?: string) => commit(reparentGroup(groups, id, parentId)),
  /** Forgets a document everywhere (it was removed from the device). */
  forget: (fileId: string) => commit(groups.map((g) => ({ ...g, fileIds: g.fileIds.filter((f) => f !== fileId) }))),
};

export function useFileGroups(): FileGroup[] {
  return useSyncExternalStore(fileGroups.subscribe, fileGroups.get);
}
