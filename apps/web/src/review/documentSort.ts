import type { DocumentSummary, RevisionSummary } from './documentsApi.ts';

/*
 * What the documents table shows for a document, and the order it is in. A row is a document with
 * its latest revision; the server lists revisions oldest first.
 */

export type SortKey = 'file' | 'revision' | 'pages' | 'comments';
export interface Sort {
  key: SortKey;
  direction: 'ascending' | 'descending';
}

export const DEFAULT_SORT: Sort = { key: 'file', direction: 'ascending' };

export const latestRevision = (document: DocumentSummary): RevisionSummary | null => document.revisions.at(-1) ?? null;

/** The newest revision the server has read, which is what there is to open. */
export const latestReady = (document: DocumentSummary): RevisionSummary | null =>
  document.revisions.findLast((r) => r.processingStatus === 'ready') ?? null;

/** Two documents to be opened side by side, in the order given; null where either has nothing to open. */
export function sideBySide(documents: readonly DocumentSummary[]): { document: DocumentSummary; revision: RevisionSummary }[] | null {
  const pair = documents.flatMap((document) => {
    const revision = latestReady(document);
    return revision ? [{ document, revision }] : [];
  });
  return documents.length === 2 && pair.length === 2 ? pair : null;
}

/** The name of a revision's file, or the document's own name where the server does not know it. */
export const fileNameOf = (document: DocumentSummary, revision = latestRevision(document)): string =>
  revision?.fileName || document.title || document.number;

/** The line under the file name: the document's number, and its name where that says more. */
export function documentName(document: Pick<DocumentSummary, 'number' | 'title'>, file: string): string[] {
  const { number, title } = document;
  return title && title !== number && title !== file ? [number, title] : [number];
}

/** A latest revision whose pages are not counted yet has no page count to show or sort by. */
export const pagesOf = (document: DocumentSummary): number | null => {
  const latest = latestRevision(document);
  return latest?.processingStatus === 'ready' ? latest.pageCount : null;
};

/** Numbers inside names count as numbers: S-2 comes before S-10. */
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

type Compare = (a: DocumentSummary, b: DocumentSummary) => number;

/** Compares by a value that may be missing. Missing ones come last whichever way the order runs. */
const known =
  <T>(value: (d: DocumentSummary) => T | null, compare: (a: T, b: T) => number, sign: 1 | -1): Compare =>
  (a, b) => {
    const [x, y] = [value(a), value(b)];
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return sign * compare(x, y);
  };

export function sortDocuments(documents: readonly DocumentSummary[], sort: Sort): DocumentSummary[] {
  const sign = sort.direction === 'ascending' ? 1 : -1;
  const compare: Record<SortKey, Compare> = {
    file: known((d) => fileNameOf(d), natural.compare, sign),
    revision: known((d) => latestRevision(d)?.label ?? null, natural.compare, sign),
    pages: known(pagesOf, (a, b) => a - b, sign),
    // By what is open, then by how many there are.
    comments: known((d) => d.comments ?? null, (a, b) => a.open - b.open || a.total - b.total, sign),
  };
  // Equal ones stay in the order of their numbers, whichever way the column runs.
  return [...documents].sort((a, b) => compare[sort.key](a, b) || natural.compare(a.number, b.number) || a.id.localeCompare(b.id));
}

/** The sort after a column's header is pressed: that column ascending, or turned round. */
export const nextSort = (sort: Sort, key: SortKey): Sort => ({
  key,
  direction: sort.key === key && sort.direction === 'ascending' ? 'descending' : 'ascending',
});

const SORT_KEY = 'rc.documentsSort';
/** Kept here too, for where storage cannot be used. */
let remembered: Sort | null = null;

export function rememberSort(sort: Sort): void {
  remembered = sort;
  try {
    sessionStorage.setItem(SORT_KEY, JSON.stringify(sort));
  } catch {
    // Kept for as long as the page is.
  }
}

/** The order last chosen in this session of use, for any project. */
export function rememberedSort(): Sort {
  if (remembered) return remembered;
  try {
    const kept = JSON.parse(sessionStorage.getItem(SORT_KEY) ?? 'null') as Partial<Sort> | null;
    if (
      (kept?.key === 'file' || kept?.key === 'revision' || kept?.key === 'pages' || kept?.key === 'comments') &&
      (kept.direction === 'ascending' || kept.direction === 'descending')
    ) {
      return { key: kept.key, direction: kept.direction };
    }
  } catch {
    // Unreadable is the same as none.
  }
  return DEFAULT_SORT;
}
