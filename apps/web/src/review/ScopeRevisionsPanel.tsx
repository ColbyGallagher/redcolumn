import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ServerClientError } from '../connect/client';
import type { FetchLike } from './documentsApi';
import { addScopeRevision, blockerMessage, getScopeRevisions, newerRevisions, pollDelayMs, type NewerRevision, type ScopeRevisionsView } from './scopeRevisions';
import './review.css';

export interface ScopeRevisionsPanelProps {
  projectId: string;
  scopeId: string;
  /** False for a session that is locked or closed, which takes no new revisions. */
  open: boolean;
  /** The signed-in person's `fetch`, asked for when a call is made. */
  getFetch: () => FetchLike;
  offline: boolean;
  /** Changes when the project's documents may have, so they are read again. */
  changes: string;
}

const sessionNotOpen = () => msg('This session is locked or closed, so no revision can be added.');

/** `notice` is the revision that was being added. */
function describeError(err: unknown, kind: ScopeRevisionsView['kind'], notice: NewerRevision): string {
  if (err instanceof ServerClientError) {
    switch (err.code) {
      case 'unauthenticated':
        return msg('Your session has expired. Please sign in again.');
      case 'forbidden':
        return msg('Only a project admin can add a revision.');
      case 'session_not_open':
        return sessionNotOpen();
      case 'sheets_not_confirmed':
      case 'base_not_ready':
        return blockerMessage(err.code, kind, notice.currentLabel);
      case 'revision_not_ready':
        return msg('The server has not finished reading this PDF.');
      case 'revision_not_newer':
        return msg('A newer revision has already been added.');
      case 'not_found':
      case 'revision_not_found':
        return msg('This revision is not available. You may no longer have access.');
      default:
        return msg('Request failed ({code}).', { code: err.code });
    }
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

/**
 * The newer revisions a review or session does not include, with the action that adds one. It
 * shows nothing when there are none, or to someone who is not in the review or session.
 */
export function ScopeRevisionsPanel({ projectId, scopeId, open, getFetch, offline, changes }: ScopeRevisionsPanelProps) {
  const [view, setView] = useState<ScopeRevisionsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  /** Reads that have failed since the last good one. */
  const [failures, setFailures] = useState(0);
  /** The newest read asked for: an earlier one that answers late is dropped. */
  const reading = useRef(0);
  // Held in a ref: the parent's renders must not start another read.
  const fetchRef = useRef(getFetch);
  fetchRef.current = getFetch;

  const load = useCallback(async () => {
    const read = ++reading.current;
    try {
      const next = await getScopeRevisions(projectId, scopeId, fetchRef.current());
      if (read !== reading.current) return;
      setView(next);
      setFailures(0);
    } catch (err) {
      if (read !== reading.current) return;
      // Not theirs to see, so nothing is shown. Any other failure leaves what was read before.
      if (err instanceof ServerClientError && err.status === 404) setView(null);
      else setFailures((n) => n + 1);
    }
  }, [projectId, scopeId]);

  useEffect(() => {
    void load();
    return () => {
      reading.current += 1;
    };
  }, [load, changes]);

  // While the server is still reading a PDF. A failed read changes `failures`, which sets the next one.
  useEffect(() => {
    const delay = pollDelayMs(view, failures);
    if (delay === null) return;
    const timer = setTimeout(() => void load(), delay);
    return () => clearTimeout(timer);
  }, [view, failures, load]);

  const add = async (kind: ScopeRevisionsView['kind'], notice: NewerRevision) => {
    const revisionId = notice.revision.id;
    setAdding(revisionId);
    setError(null);
    try {
      await addScopeRevision(projectId, scopeId, revisionId, fetchRef.current());
    } catch (err) {
      setError(describeError(err, kind, notice));
    }
    await load();
    setAdding(null);
  };

  const notices = view ? newerRevisions(view) : [];
  if (!view || (!notices.length && !error)) return null;
  const session = view.kind === 'session';

  const addLabel = ({ revision }: NewerRevision) =>
    session
      ? msg('Add revision {label} to this session', { label: revision.label })
      : msg('Add revision {label} to this review', { label: revision.label });
  // The button's accessible name also says which document, since several may have a revision 2.
  const addName = ({ revision, documentNumber }: NewerRevision) =>
    session
      ? msg('Add revision {label} to this session ({number})', { label: revision.label, number: documentNumber })
      : msg('Add revision {label} to this review ({number})', { label: revision.label, number: documentNumber });

  return (
    <div className="scope-revisions">
      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}
      {notices.length > 0 && (
        <ul aria-label={msg('Newer revisions')}>
          {notices.map((notice) => (
            <li key={notice.revision.id} className="scope-revision-notice">
              <span>
                <strong>
                  {msg('Newer revision available: {number}, revision {label}', {
                    number: notice.documentNumber,
                    label: notice.revision.label,
                  })}
                </strong>
                {notice.currentLabel !== null && (
                  <span className="connect-item-meta">
                    {session
                      ? msg('This session is still on revision {label}.', { label: notice.currentLabel })
                      : msg('This review is still on revision {label}.', { label: notice.currentLabel })}
                  </span>
                )}
                {notice.revision.blocker !== null && (
                  <span className="connect-item-meta">{blockerMessage(notice.revision.blocker, view.kind, notice.currentLabel)}</span>
                )}
                {!open && <span className="connect-item-meta">{sessionNotOpen()}</span>}
                {!view.canAdd && open && <span className="connect-item-meta">{msg('A project admin can add it.')}</span>}
              </span>
              {view.canAdd && notice.revision.blocker === null && (
                <button
                  type="button"
                  className="btn small"
                  disabled={offline || adding !== null}
                  aria-label={addName(notice)}
                  onClick={() => void add(view.kind, notice)}
                >
                  {addLabel(notice)}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
