import type { DocumentSummary } from './documentsApi.ts';
import { fileNameOf } from './documentSort.ts';
import { nextRevisionLabel } from './sheetMatch.ts';

/*
 * Several files added at once: which of them are taken, what each would be added as, and what stands
 * in the way. Nothing here uploads: the list is checked by a person first.
 */

/** As long as the server takes (uploadRoutes.ts). */
export const MAX_NUMBER = 128;
export const MAX_TITLE = 255;
export const MAX_LABEL = 64;

export interface AddItem<F extends PickedFile = File> {
  key: string;
  file: F;
  /** The existing document this is the next revision of, or null for a new document. */
  documentId: string | null;
  /** The document it looks like, whatever is chosen. */
  match: string | null;
  /** For a new document. */
  number: string;
  title: string;
  label: string;
}

export interface PickedFile {
  name: string;
  size: number;
  type: string;
  lastModified: number;
}

export interface Skipped {
  name: string;
  reason: 'not-pdf' | 'duplicate' | 'empty';
}

export type Problem = 'no-number' | 'number-taken' | 'no-label' | 'label-taken';

const isPdf = (file: PickedFile): boolean => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);

const stem = (name: string): string => name.replace(/\.[^./\\]+$/, '').trim();

/** The number the server would give a file sent without one. */
export const numberFromName = (name: string): string =>
  stem(name)
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NUMBER);

/** A file's name without the revision written at its end: "S-101 rev B" and "S-101_R2" are "S-101". */
const withoutRevision = (name: string): string =>
  stem(name).replace(/[\s_-]+[([]?(?:rev(?:ision)?|r)[\s._-]*(?:\d{1,3}|[a-z])[)\]]?$/i, '');

/**
 * The document a file looks like a new revision of: one with its number or file name, and failing
 * that one that matches once the revision at the end of the names is left off. Where more than one
 * matches as well, none is suggested.
 */
export function matchingDocument(fileName: string, documents: readonly DocumentSummary[]): DocumentSummary | null {
  const same = (name: (n: string) => string) => {
    const wanted = numberFromName(name(fileName)).toLowerCase();
    if (!wanted) return [];
    return documents.filter((d) =>
      [d.number, numberFromName(name(d.number)), numberFromName(name(fileNameOf(d)))].some((n) => n.toLowerCase() === wanted),
    );
  };
  for (const name of [stem, withoutRevision]) {
    const found = same((n) => (/\.pdf$/i.test(n) ? name(n) : name(`${n}.pdf`)));
    if (found.length) return found.length === 1 ? found[0]! : null;
  }
  return null;
}

/** The label the next revision of a document takes, after those already in the list for it. */
function labelFor(document: DocumentSummary, items: readonly { documentId: string | null; label: string }[]): string {
  const listed = items.filter((i) => i.documentId === document.id).map((i) => i.label);
  return nextRevisionLabel([...document.revisions.map((r) => r.label), ...listed]);
}

/** An item as a new document, or as the next revision of one; `others` are the rest of the list. */
export function addAs<F extends PickedFile>(
  item: AddItem<F>,
  document: DocumentSummary | null,
  others: readonly AddItem<F>[],
): AddItem<F> {
  return { ...item, documentId: document?.id ?? null, label: document ? labelFor(document, others) : '1' };
}

/** The list to check for `files`, after those in `listed` already. A file that looks like a document starts as its revision. */
export function planAdd<F extends PickedFile>(
  files: readonly F[],
  documents: readonly DocumentSummary[],
  listed: readonly AddItem<F>[] = [],
): { items: AddItem<F>[]; skipped: Skipped[] } {
  const items = [...listed];
  const skipped: Skipped[] = [];
  const identity = (f: PickedFile) => `${f.name.toLowerCase()}\n${f.size}\n${f.lastModified}`;
  const taken = new Set(items.map((i) => identity(i.file)));
  for (const file of files) {
    const reason = !isPdf(file) ? 'not-pdf' : file.size === 0 ? 'empty' : taken.has(identity(file)) ? 'duplicate' : null;
    if (reason) {
      skipped.push({ name: file.name, reason });
      continue;
    }
    taken.add(identity(file));
    const match = matchingDocument(file.name, documents);
    const item: AddItem<F> = {
      key: `${items.length}:${identity(file)}`,
      file,
      documentId: null,
      match: match?.id ?? null,
      number: numberFromName(file.name),
      title: file.name.slice(0, MAX_TITLE),
      label: '1',
    };
    items.push(addAs(item, match, items));
  }
  return { items, skipped };
}

/** What would be refused about an item as it is, so it is put right before anything is sent. */
export function problemOf<F extends PickedFile>(
  item: AddItem<F>,
  items: readonly AddItem<F>[],
  documents: readonly DocumentSummary[],
): Problem | null {
  const label = item.label.trim();
  if (!label) return 'no-label';
  if (item.documentId) {
    const document = documents.find((d) => d.id === item.documentId);
    const inList = items.some((o) => o !== item && o.documentId === item.documentId && o.label.trim() === label);
    return inList || document?.revisions.some((r) => r.label === label) ? 'label-taken' : null;
  }
  const number = item.number.trim();
  if (!number) return 'no-number';
  const inList = items.some((o) => o !== item && !o.documentId && o.number.trim() === number);
  return inList || documents.some((d) => d.number === number) ? 'number-taken' : null;
}
