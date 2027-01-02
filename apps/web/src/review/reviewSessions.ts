import { formattingLocale } from '@nb/i18n';
import type { ProjectRole } from '../connect/client.ts';
import type { DocumentSummary, RevisionSummary } from './documentsApi.ts';
import { documentName } from './documentSort.ts';
import type {
  ReviewSessionDocumentItem,
  ReviewSessionRecord,
  ReviewSessionReviewerItem,
} from './reviewSessionsApi.ts';

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

export const MAX_REVIEW_SESSION_NAME_LENGTH = 120;
export const MAX_REVIEW_SESSION_NOTE_LENGTH = 2000;
export const OPEN_DOCUMENTS_CONFIRM_THRESHOLD = 10;
/** What the server takes in one session. */
export const MAX_REVIEW_SESSION_DOCUMENTS = 200;

export interface ParsedYmd {
  year: number;
  month: number;
  day: number;
}

export function parseYmd(value: string): ParsedYmd | null {
  const match = YMD_RE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day };
}

/** Today's calendar date (`YYYY-MM-DD`) in the user's local time zone. */
export function localTodayDate(now: Date = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Signed whole-day difference (`toYmd - fromYmd`) without timezone drift. */
export function calendarDayDiff(fromYmd: string, toYmd: string): number | null {
  const from = parseYmd(fromYmd);
  const to = parseYmd(toYmd);
  if (!from || !to) return null;
  const a = Date.UTC(from.year, from.month - 1, from.day);
  const b = Date.UTC(to.year, to.month - 1, to.day);
  return Math.round((b - a) / MS_PER_DAY);
}

/** Formats a plain `YYYY-MM-DD` date in the user's locale without shifting by a day. */
export function formatCalendarDate(ymd: string, locale?: string): string {
  const parsed = parseYmd(ymd);
  if (!parsed) return ymd;
  return new Intl.DateTimeFormat(locale ?? formattingLocale(), { dateStyle: 'medium' }).format(
    new Date(parsed.year, parsed.month - 1, parsed.day),
  );
}

/**
 * Validates the due date field in the create/edit dialog.
 * Allows keeping an unchanged past date when editing an already-overdue session.
 */
export function validateDueDateInput(
  dueDate: string,
  initialDueDate: string | null,
  todayYmd: string = localTodayDate(),
): 'ok' | 'invalid' | 'past' {
  const trimmed = dueDate.trim();
  if (trimmed === '') return 'ok';
  if (!parseYmd(trimmed)) return 'invalid';
  if (initialDueDate !== null && trimmed === initialDueDate) return 'ok';
  const diff = calendarDayDiff(todayYmd, trimmed);
  if (diff === null) return 'invalid';
  return diff < 0 ? 'past' : 'ok';
}

export type DueDateStatus =
  | { kind: 'overdue'; daysOverdue: number }
  | { kind: 'today' }
  | { kind: 'upcoming'; days: number }
  | { kind: 'none' };

/**
 * Computes the relative due-date badge for a session as seen by `currentUserId`.
 * Closed sessions are never overdue, and a reviewer who has already finished is not shown Overdue.
 */
export function reviewSessionDueStatus(
  session: Pick<ReviewSessionRecord, 'state' | 'dueDate' | 'reviewers'>,
  currentUserId: string,
  todayYmd: string = localTodayDate(),
): DueDateStatus {
  if (!session.dueDate || session.state !== 'open') return { kind: 'none' };
  const diff = calendarDayDiff(todayYmd, session.dueDate);
  if (diff === null) return { kind: 'none' };
  if (diff < 0) {
    const mine = session.reviewers.find((r) => r.userId === currentUserId);
    if (mine && mine.finishedAt !== null) return { kind: 'none' };
    return { kind: 'overdue', daysOverdue: -diff };
  }
  if (diff === 0) return { kind: 'today' };
  return { kind: 'upcoming', days: diff };
}

function compareDueDateAscNullLast(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

/**
 * Orders review sessions for display:
 * 1. Open sessions I am reviewing and have not finished (soonest due first, no date last)
 * 2. Open sessions I am reviewing and have finished (soonest due first, no date last)
 * 3. Other open sessions (soonest due first, no date last)
 * 4. Closed sessions (most recently closed first)
 */
export function sortReviewSessions(
  sessions: readonly ReviewSessionRecord[],
  currentUserId: string,
): ReviewSessionRecord[] {
  const bucket = (s: ReviewSessionRecord): number => {
    if (s.state !== 'open') return 3;
    const mine = s.reviewers.find((r) => r.userId === currentUserId);
    if (!mine) return 2;
    return mine.finishedAt === null ? 0 : 1;
  };
  return [...sessions].sort((a, b) => {
    const ba = bucket(a);
    const bb = bucket(b);
    if (ba !== bb) return ba - bb;
    if (ba < 3) {
      const dueCmp = compareDueDateAscNullLast(a.dueDate, b.dueDate);
      if (dueCmp !== 0) return dueCmp;
      if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
      return a.name.localeCompare(b.name);
    }
    const ta = a.closedAt ?? a.updatedAt;
    const tb = b.closedAt ?? b.updatedAt;
    if (ta !== tb) return ta > tb ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function canCreateReviewSession(role: ProjectRole | null | undefined): boolean {
  return role === 'project_admin' || role === 'reviewer';
}

export function canManageReviewSession(
  session: Pick<ReviewSessionRecord, 'createdBy'>,
  role: ProjectRole | null | undefined,
  userId: string,
): boolean {
  if (role === 'project_admin') return true;
  if (role === 'reviewer') return session.createdBy?.userId === userId;
  return false;
}

/** The newest revision the server has read. It lists a document's revisions oldest first. */
export function latestReadyRevision(doc: DocumentSummary): RevisionSummary | null {
  return doc.revisions.findLast((rev) => rev.processingStatus === 'ready') ?? null;
}

/** Why a session cannot be made from these documents, if it cannot. */
export function createSessionBlock(
  documents: readonly DocumentSummary[],
  { offline, olderServer }: { offline: boolean; olderServer: boolean },
): 'offline' | 'older_server' | 'none_ready' | 'too_many' | null {
  if (offline) return 'offline';
  if (olderServer) return 'older_server';
  const ready = documents.filter((d) => latestReadyRevision(d) !== null).length;
  if (ready === 0) return 'none_ready';
  return ready > MAX_REVIEW_SESSION_DOCUMENTS ? 'too_many' : null;
}

/**
 * How a session names one of its documents, as the documents table does: the file of the revision
 * in the session first, with the document's number (and its name, where that says more) under it.
 */
export function sessionDocumentNames(
  item: Pick<ReviewSessionDocumentItem, 'documentId' | 'revisionId' | 'number' | 'title'>,
  documents: readonly DocumentSummary[],
): { file: string; under: string[] } {
  const revision = documents.find((d) => d.id === item.documentId)?.revisions.find((r) => r.id === item.revisionId);
  const file = revision?.fileName || item.title || item.number;
  return { file, under: documentName({ number: item.number, title: item.title ?? '' }, file) };
}

/** Whether a newer ready revision exists for `doc` than the revision currently chosen. */
export function hasNewerReadyRevision(doc: DocumentSummary, chosenRevisionId: string): boolean {
  const latest = latestReadyRevision(doc);
  return latest !== null && latest.id !== chosenRevisionId;
}

/** Splits a session's documents into ready ones that can be opened and non-ready ones to skip. */
export function partitionSessionDocuments(
  documents: readonly ReviewSessionDocumentItem[],
): { ready: ReviewSessionDocumentItem[]; skipped: ReviewSessionDocumentItem[] } {
  const ready: ReviewSessionDocumentItem[] = [];
  const skipped: ReviewSessionDocumentItem[] = [];
  for (const doc of documents) {
    if (doc.processingStatus === 'ready') ready.push(doc);
    else skipped.push(doc);
  }
  return { ready, skipped };
}

/** Opens ready documents one by one, carrying on past any failure and reporting which failed. */
export async function openSessionDocuments(
  readyDocs: readonly ReviewSessionDocumentItem[],
  openOne: (doc: ReviewSessionDocumentItem) => Promise<void> | void,
): Promise<{ openedCount: number; failed: ReviewSessionDocumentItem[] }> {
  let openedCount = 0;
  const failed: ReviewSessionDocumentItem[] = [];
  for (const doc of readyDocs) {
    try {
      await openOne(doc);
      openedCount += 1;
    } catch {
      failed.push(doc);
    }
  }
  return { openedCount, failed };
}

/**
 * Returns true if the edited document map adds a document or changes any document's revision
 * compared to the existing session. Removing a document alone returns false.
 */
export function documentsAddedOrChanged(
  session: Pick<ReviewSessionRecord, 'documents'>,
  selectedDocs: ReadonlyMap<string, string>,
): boolean {
  const prev = new Map(session.documents.map((d) => [d.documentId, d.revisionId]));
  for (const [docId, revId] of selectedDocs.entries()) {
    if (prev.get(docId) !== revId) return true;
  }
  return false;
}

/**
 * Returns finished reviewers on `session` who remain selected and will be reset to not finished
 * because documents were added or revisions changed.
 */
export function reviewersResetByEdit(
  session: Pick<ReviewSessionRecord, 'documents' | 'reviewers'>,
  selectedDocs: ReadonlyMap<string, string>,
  selectedReviewerIds: ReadonlySet<string>,
): ReviewSessionReviewerItem[] {
  if (!documentsAddedOrChanged(session, selectedDocs)) return [];
  return session.reviewers.filter((r) => r.finishedAt !== null && selectedReviewerIds.has(r.userId));
}

export type ReviewSessionsListViewState =
  | 'older_server'
  | 'offline_unloaded'
  | 'loading'
  | 'empty'
  | 'list';

/** Determines what the review sessions section should display given connection and load state. */
export function reviewSessionsListState(opts: {
  olderServer: boolean;
  offline: boolean;
  hasLoaded: boolean;
  loading: boolean;
  count: number;
}): ReviewSessionsListViewState {
  if (opts.olderServer) return 'older_server';
  if (opts.count > 0) return 'list';
  if (opts.offline && !opts.hasLoaded) return 'offline_unloaded';
  if (opts.loading) return 'loading';
  return 'empty';
}

// Pub-sub for opening a project at a specific review session (e.g. from a notification).
let focusedSession: { projectId: string; sessionId: string } | null = null;
const focusListeners = new Set<() => void>();

export function requestReviewSessionFocus(projectId: string, sessionId: string): void {
  focusedSession = { projectId, sessionId };
  for (const listener of [...focusListeners]) listener();
}

/** Whether one of this project's sessions is waiting to be shown. */
export const hasReviewSessionFocus = (projectId: string): boolean => focusedSession?.projectId === projectId;

export function takeReviewSessionFocus(projectId: string): string | null {
  if (!focusedSession || focusedSession.projectId !== projectId) return null;
  const { sessionId } = focusedSession;
  focusedSession = null;
  return sessionId;
}

export function onReviewSessionFocusRequested(listener: () => void): () => void {
  focusListeners.add(listener);
  return () => void focusListeners.delete(listener);
}

export interface ReviewerNoLongerAllowed {
  userId: string;
  name: string;
  why: 'viewer' | 'left';
}

/**
 * Of those chosen as reviewers, who the project's members now say may not be one. `active` is what the
 * session last said of them: false for someone who has left, or whose account is turned off.
 */
export function reviewersNoLongerAllowed(
  chosen: readonly { userId: string; name: string; active?: boolean }[],
  members: readonly { userId: string; role: ProjectRole; state: string }[],
): ReviewerNoLongerAllowed[] {
  return chosen.flatMap(({ userId, name, active }) => {
    const member = members.find((m) => m.userId === userId && m.state === 'active');
    const why = !member ? 'left' : member.role === 'viewer' ? 'viewer' : active === false ? 'left' : null;
    return why ? [{ userId, name, why }] : [];
  });
}
