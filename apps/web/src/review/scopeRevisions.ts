import { msg } from '@nb/i18n';
import { defaultFetch, getJson, responseError, type FetchLike } from './documentsApi.ts';

/** The revisions a review or session includes, and adding a newer one to it. */

export interface ScopeRevisionsView {
  scopeId: string;
  kind: 'review' | 'session';
  /** Whether the reader may add a revision now. */
  canAdd: boolean;
  documents: {
    id: string;
    number: string;
    title: string;
    /** Oldest first. */
    included: { id: string; label: string }[];
    /** Made after the newest included one, and not part of the review or session. */
    newer: { id: string; label: string; blocker: AddBlocker | null }[];
  }[];
}

/** Why a newer revision cannot be added yet. `base_not_ready` is about the one already included. */
export type AddBlocker = 'base_not_ready' | 'revision_not_ready' | 'sheets_not_confirmed';

export interface NewerRevision {
  documentId: string;
  documentNumber: string;
  /** The label of the newest revision of the document the review or session does include. */
  currentLabel: string | null;
  revision: ScopeRevisionsView['documents'][number]['newer'][number];
}

/** One entry for each revision there is a notice about, in the documents' order. */
export function newerRevisions(view: ScopeRevisionsView): NewerRevision[] {
  return view.documents.flatMap((document) =>
    document.newer.map((revision) => ({
      documentId: document.id,
      documentNumber: document.number,
      currentLabel: document.included.at(-1)?.label ?? null,
      revision,
    })),
  );
}

/** What a notice says about why its revision cannot be added yet. */
export function blockerMessage(blocker: AddBlocker, kind: ScopeRevisionsView['kind'], currentLabel: string | null): string {
  switch (blocker) {
    case 'sheets_not_confirmed':
      return msg('Confirm the sheets of this revision before adding it.');
    case 'revision_not_ready':
      return msg('The server is reading the PDF…');
    case 'base_not_ready': {
      const label = currentLabel ?? '';
      return kind === 'session'
        ? msg('Revision {label} included in this session is still being read.', { label })
        : msg('Revision {label} included in this review is still being read.', { label });
    }
  }
}

/** Whether the server is still reading a PDF a notice is waiting on, so the list is worth reading again. */
export const awaitsProcessing = (view: ScopeRevisionsView): boolean =>
  view.documents.some((d) => d.newer.some((r) => r.blocker === 'revision_not_ready' || r.blocker === 'base_not_ready'));

const POLL_MS = 1500;
const MAX_POLL_MS = 30_000;

/**
 * How long to wait before reading the list again, or null when there is nothing to wait for. Each
 * read that has failed since the last good one doubles the wait, up to a limit.
 */
export function pollDelayMs(view: ScopeRevisionsView | null, failures: number): number | null {
  if (!view || !awaitsProcessing(view)) return null;
  return Math.min(POLL_MS * 2 ** failures, MAX_POLL_MS);
}

const path = (projectId: string, scopeId: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/scopes/${encodeURIComponent(scopeId)}/revisions`;

export function getScopeRevisions(projectId: string, scopeId: string, fetchImpl?: FetchLike): Promise<ScopeRevisionsView> {
  return getJson<ScopeRevisionsView>(path(projectId, scopeId), fetchImpl);
}

export async function addScopeRevision(
  projectId: string,
  scopeId: string,
  revisionId: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<void> {
  const res = await fetchImpl(path(projectId, scopeId), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ revisionId }),
  });
  if (!res.ok) throw await responseError(res);
}
