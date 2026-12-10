import type { Markup } from '@nb/markup';
import type { UploadAttempt } from './upload';

/*
 * A derived revision starts as a working copy: the revision's PDF kept in this device's library as
 * an ordinary local document, so every file tool works on it, with a note here of what it was made
 * from. The server's revision is never opened for changes. Issuing uploads the working copy's file
 * as a new revision.
 */

const DRAFT_PREFIX = 'derived-draft:';
const STORAGE_KEY = 'nb.derivedDrafts';
export const MAX_SUMMARY_LENGTH = 500;

export const newDraftId = (): string => `${DRAFT_PREFIX}${crypto.randomUUID()}`;
export const isDerivedDraftId = (fileId: string): boolean => fileId.startsWith(DRAFT_PREFIX);

export interface DerivedDraft {
  /** The server and person it was made for: only they can issue it. */
  origin: string;
  userId: string;
  projectId: string;
  documentId: string;
  documentNumber: string;
  sourceRevisionId: string;
  sourceLabel: string;
  /** The label it was issued under, once it has been. */
  issuedLabel?: string;
}

type KeyValue = Pick<Storage, 'getItem' | 'setItem'>;

const device = (): KeyValue | null => (typeof localStorage === 'undefined' ? null : localStorage);

function readAll(storage: KeyValue | null): Record<string, DerivedDraft> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, DerivedDraft>) : {};
  } catch {
    return {};
  }
}

export function readDraft(fileId: string, storage: KeyValue | null = device()): DerivedDraft | null {
  const all = readAll(storage);
  return Object.hasOwn(all, fileId) ? all[fileId]! : null;
}

/** Keeps the note about a working copy, or with null forgets it. */
export function writeDraft(fileId: string, draft: DerivedDraft | null, storage: KeyValue | null = device()): void {
  const all = readAll(storage);
  if (draft) all[fileId] = draft;
  else delete all[fileId];
  storage?.setItem(STORAGE_KEY, JSON.stringify(all));
}

/** The working copies this person has not yet issued from a revision, so asking again carries on. */
export function unissuedDraftsOf(
  of: Pick<DerivedDraft, 'origin' | 'userId' | 'documentId' | 'sourceRevisionId'>,
  storage: KeyValue | null = device(),
): string[] {
  return Object.entries(readAll(storage))
    .filter(([, d]) => !d.issuedLabel && d.origin === of.origin && d.userId === of.userId && d.documentId === of.documentId && d.sourceRevisionId === of.sourceRevisionId)
    .map(([id]) => id);
}

/**
 * The markups that stand for annotations the file already has. Only these are written when the
 * working copy is issued, so that editing or deleting one takes effect. Everything else was added
 * on this device and becomes part of the file only if it was flattened into it.
 */
export function fileOwnMarkups(
  markups: readonly Markup[],
  imported: Record<number, number[]>,
  importedSpaces: Record<number, number[]>,
): Markup[] {
  return markups.filter((m) => {
    const link = m.pdfAnnot;
    // A copy keeps the link of what it was copied from, under an id of its own.
    if (!link || (link.id ?? m.id) !== m.id) return false;
    return !!(link.space ? importedSpaces : imported)[m.pageIndex]?.includes(link.index);
  });
}

export interface DraftLeftOut {
  /** Markups added to the working copy that the issued file will not have. */
  added: number;
  /** Redactions marked but not applied: the content under them is still in the file. */
  unappliedRedactions: number;
}

export function leftOutOfIssue(
  markups: readonly Markup[],
  imported: Record<number, number[]>,
  importedSpaces: Record<number, number[]>,
): DraftLeftOut {
  const own = new Set(fileOwnMarkups(markups, imported, importedSpaces).map((m) => m.id));
  return {
    added: markups.filter((m) => m.type !== 'redaction' && !own.has(m.id)).length,
    unappliedRedactions: markups.filter((m) => m.type === 'redaction').length,
  };
}

/**
 * A starting note of what was done, from the undo history's labels (newest first, as the history
 * gives them): each once, in the order it first happened. The person can rewrite it.
 */
export function suggestSummary(history: readonly { label: string }[]): string {
  const labels = [...new Set([...history].reverse().map((h) => h.label.trim()).filter(Boolean))];
  let out = '';
  for (const label of labels) {
    const next = out ? `${out}, ${label}` : label;
    if (next.length > MAX_SUMMARY_LENGTH) break;
    out = next;
  }
  return out;
}

/** One go at issuing a working copy, kept so that a dropped upload carries on. */
export interface IssueAttempt {
  /** What is being sent. Anything else is another attempt. */
  of: string;
  upload: UploadAttempt;
  file?: File;
}

export const issueAttemptFor = (kept: IssueAttempt | null, of: string): IssueAttempt => (kept?.of === of ? kept : { of, upload: {} });

/** The attempt's file, built once: the server finishes an upload only with the bytes it began with. */
export async function issueFile(attempt: IssueAttempt, build: () => Promise<File>): Promise<File> {
  return (attempt.file ??= await build());
}
