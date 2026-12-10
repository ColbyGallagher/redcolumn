/**
 * Which revisions of a document a review or session (a scope) includes, and which newer ones may be
 * added to it. No database: `scopeRevisions.ts` reads the rows.
 *
 * A scope that names no revision of a document works on the document's first one. Naming is explicit
 * from then on: nothing but a person adding a revision changes what a scope includes.
 */

export interface ScopeCandidateRevision {
  id: string;
  label: string;
  /** Ms since the epoch. A revision made later is a newer one. */
  createdAt: number;
  processingStatus: 'pending' | 'processing' | 'ready' | 'failed';
  /** Null for a revision whose pages took their sheets as they were read. */
  sheetMatch: 'proposed' | 'confirmed' | null;
}

/** Why a newer revision cannot be added yet. */
export type AddBlocker = 'revision_not_ready' | 'sheets_not_confirmed';

export interface ScopeDocumentRevisions {
  /** Oldest first. */
  included: ScopeCandidateRevision[];
  /** Made after the newest included one, oldest first. One that failed processing is not offered. */
  newer: { revision: ScopeCandidateRevision; blocker: AddBlocker | null }[];
}

export type AddPlan =
  | { kind: 'already_included' }
  | { kind: 'refused'; code: AddBlocker | 'revision_not_newer' }
  /** The rows to write: the revision, and the first one when the scope was working on it unnamed. */
  | { kind: 'add'; revisionIds: string[] };

const byAge = (a: ScopeCandidateRevision, b: ScopeCandidateRevision): number =>
  a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Unconfirmed sheets are refused rather than warned about: until someone confirms them the new
 * pages belong to no sheet, so nothing in the review can be related to them.
 */
function blockerOf(revision: ScopeCandidateRevision): AddBlocker | null {
  if (revision.processingStatus !== 'ready') return 'revision_not_ready';
  return revision.sheetMatch === 'proposed' ? 'sheets_not_confirmed' : null;
}

/** `named` holds the ids the scope names; ids of other documents' revisions are ignored. */
export function scopeDocumentRevisions(
  revisions: readonly ScopeCandidateRevision[],
  named: ReadonlySet<string>,
): ScopeDocumentRevisions {
  const ordered = [...revisions].sort(byAge);
  let included = ordered.filter((r) => named.has(r.id));
  if (!included.length) {
    const first = ordered.find((r) => r.processingStatus !== 'failed');
    included = first ? [first] : [];
  }
  const newest = included.at(-1);
  const newer = ordered
    .filter((r) => r.processingStatus !== 'failed' && (!newest || byAge(r, newest) > 0))
    .map((revision) => ({ revision, blocker: blockerOf(revision) }));
  return { included, newer };
}

/**
 * What adding `revisionId`, one of `revisions`, to the scope would do. Only a revision newer than
 * everything included may be added, and it joins the earlier ones: it replaces none of them.
 */
export function planAddRevision(
  revisions: readonly ScopeCandidateRevision[],
  named: ReadonlySet<string>,
  revisionId: string,
): AddPlan {
  const { included } = scopeDocumentRevisions(revisions, named);
  if (included.some((r) => r.id === revisionId)) return { kind: 'already_included' };
  const target = revisions.find((r) => r.id === revisionId)!;
  if (target.processingStatus !== 'ready') return { kind: 'refused', code: 'revision_not_ready' };
  const newest = included.at(-1);
  if (newest && byAge(target, newest) < 0) return { kind: 'refused', code: 'revision_not_newer' };
  const blocker = blockerOf(target);
  if (blocker) return { kind: 'refused', code: blocker };
  const unnamed = included.filter((r) => !named.has(r.id)).map((r) => r.id);
  return { kind: 'add', revisionIds: [...unnamed, revisionId] };
}
