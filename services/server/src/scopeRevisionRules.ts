/**
 * Which revisions of a document a review or session (a scope) includes, and which newer ones may be
 * added to it. No database: `scopeRevisions.ts` reads the rows.
 *
 * A scope that names no revision of a document works on its implicit base: the newest revision made
 * no later than the scope was that has not failed and whose sheets were settled by then, or else the
 * document's first one that has not failed. Reading a PDF or confirming its sheets afterwards does
 * not move the base. Naming is explicit from then on: nothing but a person adding a revision changes
 * what a scope includes.
 */

export interface ScopeCandidateRevision {
  id: string;
  label: string;
  /** Ms since the epoch. A revision made later is a newer one. */
  createdAt: number;
  processingStatus: 'pending' | 'processing' | 'ready' | 'failed';
  /** Null for a revision whose pages took their sheets as they were read. */
  sheetMatch: 'proposed' | 'confirmed' | null;
  /** Ms since the epoch. Null unless `sheetMatch` is 'confirmed'. */
  sheetsConfirmedAt: number | null;
}

/** Why a newer revision cannot be added yet. `base_not_ready` is about the one already included. */
export type AddBlocker = 'base_not_ready' | 'revision_not_ready' | 'sheets_not_confirmed';

export interface ScopeDocumentRevisions {
  /** Oldest first. */
  included: ScopeCandidateRevision[];
  /** Made after the newest included one, oldest first. One that failed processing is not offered. */
  newer: { revision: ScopeCandidateRevision; blocker: AddBlocker | null }[];
}

export type AddPlan =
  | { kind: 'already_included' }
  | { kind: 'refused'; code: AddBlocker | 'revision_not_newer' }
  /** The rows to write: the revision, and the base when the scope was working on it unnamed. */
  | { kind: 'add'; revisionIds: string[] };

/**
 * Revisions written in one transaction share a `createdAt`; their labels then say which is later
 * ('2' before '10', 'A' before 'B'). A label is unique within its document.
 */
const byAge = (a: ScopeCandidateRevision, b: ScopeCandidateRevision): number =>
  a.createdAt - b.createdAt || a.label.localeCompare(b.label, 'en', { numeric: true }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Unconfirmed sheets are refused rather than warned about: until someone confirms them the new
 * pages belong to no sheet, so nothing in the review can be related to them.
 */
function blockerOf(revision: ScopeCandidateRevision): AddBlocker | null {
  if (revision.processingStatus !== 'ready') return 'revision_not_ready';
  return revision.sheetMatch === 'proposed' ? 'sheets_not_confirmed' : null;
}

/**
 * Whether the revision's sheets were settled when the scope was made. A first revision needs no
 * match. A later one gets its match only once it is read, so until then it has none and is not
 * settled either.
 */
function sheetsSettled(revision: ScopeCandidateRevision, first: ScopeCandidateRevision | undefined, at: number): boolean {
  if (revision.sheetMatch === null) return revision === first || revision.processingStatus === 'ready';
  return revision.sheetsConfirmedAt !== null && revision.sheetsConfirmedAt <= at;
}

/** Whether the scope is working on an unnamed base that the server has not finished reading. */
const awaitsBase = (included: readonly ScopeCandidateRevision[], named: ReadonlySet<string>): boolean =>
  included.some((r) => !named.has(r.id) && r.processingStatus !== 'ready');

/**
 * `named` holds the ids the scope names; ids of other documents' revisions are ignored.
 * `scopeCreatedAt` is in ms since the epoch.
 *
 * Anything that reads `scope_revisions` must go through this function: a scope can have rows for one
 * document and none for another, and a document with no rows still has an included revision.
 *
 * A base that fails processing before anything is added is passed over, and the scope falls back to
 * another revision by the same rule.
 */
export function scopeDocumentRevisions(
  revisions: readonly ScopeCandidateRevision[],
  named: ReadonlySet<string>,
  scopeCreatedAt: number,
): ScopeDocumentRevisions {
  const ordered = [...revisions].sort(byAge);
  let included = ordered.filter((r) => named.has(r.id));
  if (!included.length) {
    const first = ordered.find((r) => r.processingStatus !== 'failed');
    const base =
      ordered
        .filter((r) => r.processingStatus !== 'failed' && r.createdAt <= scopeCreatedAt && sheetsSettled(r, first, scopeCreatedAt))
        .at(-1) ?? first;
    included = base ? [base] : [];
  }
  const newest = included.at(-1);
  const waiting = awaitsBase(included, named);
  const newer = ordered
    .filter((r) => r.processingStatus !== 'failed' && (!newest || byAge(r, newest) > 0))
    .map((revision) => ({ revision, blocker: waiting ? ('base_not_ready' as const) : blockerOf(revision) }));
  return { included, newer };
}

/**
 * What adding `revisionId`, one of `revisions`, to the scope would do. Only a revision newer than
 * everything included may be added, and it joins the earlier ones: it replaces none of them.
 */
export function planAddRevision(
  revisions: readonly ScopeCandidateRevision[],
  named: ReadonlySet<string>,
  scopeCreatedAt: number,
  revisionId: string,
): AddPlan {
  const { included } = scopeDocumentRevisions(revisions, named, scopeCreatedAt);
  if (included.some((r) => r.id === revisionId)) return { kind: 'already_included' };
  const target = revisions.find((r) => r.id === revisionId)!;
  if (target.processingStatus !== 'ready') return { kind: 'refused', code: 'revision_not_ready' };
  const newest = included.at(-1);
  if (newest && byAge(target, newest) < 0) return { kind: 'refused', code: 'revision_not_newer' };
  // No row is written for a base that may still fail: a named revision stays included for good.
  if (awaitsBase(included, named)) return { kind: 'refused', code: 'base_not_ready' };
  const blocker = blockerOf(target);
  if (blocker) return { kind: 'refused', code: blocker };
  const unnamed = included.filter((r) => !named.has(r.id)).map((r) => r.id);
  return { kind: 'add', revisionIds: [...unnamed, revisionId] };
}
