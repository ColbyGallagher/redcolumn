import type { HistoryEntry, HistoryPage } from './historyApi';

/** What the history panel shows: the newest entries first, and where the older ones go on from. */
export interface HistoryView {
  entries: HistoryEntry[];
  /** The cursor for the next older page, or null when the oldest change is shown. */
  next: string | null;
}

const idsOf = (entries: readonly HistoryEntry[]) => new Set(entries.map((e) => e.id));

/**
 * Takes in a fresh newest page without losing the older pages already shown. The page's entries go
 * on top, replacing any shown copy (a reply since deleted loses its text); what is shown below them
 * stays, with its cursor. When the page and what is shown share no entry, and older changes remain,
 * more than a page of changes came in between and some may be missing, so it starts again from the
 * page (`restarted`). A page that holds the whole history replaces what is shown.
 */
export function mergeNewest(view: HistoryView | null, page: HistoryPage): { view: HistoryView; restarted: boolean } {
  const fresh: HistoryView = { entries: page.entries, next: page.next };
  if (view === null || view.entries.length === 0 || page.next === null) return { view: fresh, restarted: false };
  const shown = idsOf(view.entries);
  if (!page.entries.some((e) => shown.has(e.id))) return { view: fresh, restarted: true };
  const top = idsOf(page.entries);
  return { view: { entries: [...page.entries, ...view.entries.filter((e) => !top.has(e.id))], next: view.next }, restarted: false };
}

/** Joins the older page the cursor led to, without repeating anything shown. */
export function appendOlder(view: HistoryView, page: HistoryPage): HistoryView {
  const shown = idsOf(view.entries);
  return { entries: [...view.entries, ...page.entries.filter((e) => !shown.has(e.id))], next: page.next };
}

/**
 * Finds the way on again when a cursor no longer opens (it belongs to the server process that made
 * it, so a restart ends it). It reads from the newest page, following the server's own cursors, until
 * the page that holds the oldest entry shown, and returns everything read, which includes all that is
 * shown, with the cursor to go on from. `maxPages` stops a history too long to walk.
 */
export async function resumeOlder(
  fetchPage: (before: string | null) => Promise<HistoryPage>,
  view: HistoryView,
  maxPages = 100,
): Promise<HistoryView> {
  const oldest = view.entries[view.entries.length - 1]?.id;
  const entries: HistoryEntry[] = [];
  const seen = new Set<string>();
  let before: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    const page: HistoryPage = await fetchPage(before);
    for (const entry of page.entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
    }
    if (page.next === null || oldest === undefined || page.entries.some((e) => e.id === oldest)) return { entries, next: page.next };
    before = page.next;
  }
  throw new Error('The history is too long to walk again');
}
