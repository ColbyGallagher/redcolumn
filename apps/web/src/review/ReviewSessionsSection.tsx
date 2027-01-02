import { msg } from '@nb/i18n';
import { attempts } from '../connect/attempt';
import type { Outcome } from '../connect/attempt';
import { Retry, useUnreachedTry } from '../connect/Retry';
import { outcomeOf } from './tryServer';
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { ServerClientError, type ProjectRole } from '../connect/client';
import type { DocumentSummary, FetchLike, RevisionTarget } from './documentsApi';
import { ReviewSessionDialog } from './ReviewSessionDialog';
import {
  canCreateReviewSession,
  canManageReviewSession,
  formatCalendarDate,
  onReviewSessionFocusRequested,
  OPEN_DOCUMENTS_CONFIRM_THRESHOLD,
  openSessionDocuments,
  partitionSessionDocuments,
  reviewSessionDueStatus,
  reviewSessionsListState,
  sessionDocumentNames,
  sortReviewSessions,
  takeReviewSessionFocus,
} from './reviewSessions';
import {
  closeReviewSession,
  isOlderServerReviewSessionsError,
  listReviewSessions,
  reopenReviewSession,
  setReviewSessionFinished,
  type ReviewSessionDocumentItem,
  type ReviewSessionRecord,
} from './reviewSessionsApi';
import './review.css';

/** Documents ticked in the list, to start a session with; `done` unticks them once it is made. */
export interface SessionFromSelection {
  documents: readonly DocumentSummary[];
  done: () => void;
}

export interface ReviewSessionsSectionProps {
  projectId: string;
  projectName: string;
  role: ProjectRole;
  currentUserId: string;
  documents: readonly DocumentSummary[];
  getFetch: () => FetchLike;
  offline: boolean;
  /** Whether it is offline now, which the last render may not yet say. */
  isOffline: () => boolean;
  refreshKey: number;
  onOpenRevision: (target: RevisionTarget) => Promise<void> | void;
  /** Set to open the create dialog with these ticked. */
  fromSelection?: SessionFromSelection | null;
  onFromSelectionClosed?: () => void;
  /** Says whether the server is one without review sessions. */
  onUnsupported?: (unsupported: boolean) => void;
  /** The server, as a sentence names it. */
  server: string;
  /** Takes the list's reading, for Refresh: it says whether the server answered. */
  reloadRef?: MutableRefObject<(() => Promise<Outcome>) | null>;
  /** Told after each read of the list whether the server answered it. */
  onRead?: (answered: boolean) => void;
}

function describeActionError(err: unknown): string {
  if (err instanceof ServerClientError) {
    switch (err.code) {
      case 'version_conflict':
        return msg('This review session changed on the server. Refresh and try again.');
      case 'session_closed':
        return msg('This review session is closed.');
      case 'forbidden':
      case 'not_a_reviewer':
        return msg('You do not have permission to perform this action.');
      case 'unauthenticated':
        return msg('Your session has expired. Please sign in again.');
      case 'not_found':
        return msg('This review session is no longer available.');
      default:
        return msg('Request failed ({code}).', { code: err.code });
    }
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

/** The "Review sessions" section in ProjectHome: list, create, edit, open documents, finish, close/reopen. */
export function ReviewSessionsSection({
  projectId,
  projectName,
  role,
  currentUserId,
  documents,
  getFetch,
  offline,
  isOffline,
  refreshKey,
  onOpenRevision,
  fromSelection = null,
  onFromSelectionClosed,
  onUnsupported,
  server,
  reloadRef,
  onRead,
}: ReviewSessionsSectionProps) {
  const isOfflineRef = useRef(isOffline);
  isOfflineRef.current = isOffline;
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  // A list that is no longer on the page has nothing left unread.
  useEffect(() => () => onReadRef.current?.(true), []);
  const fetchRef = useRef(getFetch);
  fetchRef.current = getFetch;

  const [sessions, setSessions] = useState<ReviewSessionRecord[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [olderServer, setOlderServer] = useState(false);
  const retryKey = `sessions:${server}:${projectId}`;
  const unreached = useUnreachedTry(retryKey);
  const [dialogMode, setDialogMode] = useState<{ kind: 'create' } | { kind: 'edit'; session: ReviewSessionRecord } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openingSessionId, setOpeningSessionId] = useState<string | null>(null);
  const [openingDocKey, setOpeningDocKey] = useState<string | null>(null);
  const [confirmOpenId, setConfirmOpenId] = useState<string | null>(null);
  const [openFeedback, setOpenFeedback] = useState<Record<string, { kind: 'warn' | 'error'; message: string }>>({});
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  const cardRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const editBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const toggleBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  /** The session whose Close or Reopen button takes focus back once it can be used again. */
  const [refocusToggle, setRefocusToggle] = useState<string | null>(null);
  const dialogReturnTarget = useRef<{ kind: 'create' } | { kind: 'edit'; sessionId: string } | null>(null);
  const loadSeqRef = useRef(0);
  const unsupportedRef = useRef(onUnsupported);
  unsupportedRef.current = onUnsupported;
  const [created, setCreated] = useState<{ id: string; name: string } | null>(null);
  // What had focus when the dialog was asked for from the selection, to go back to if it is closed.
  const askedFrom = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (fromSelection) askedFrom.current = document.activeElement as HTMLElement | null;
  }, [fromSelection]);

  // The session's documents, and the ticked ones as the list has them now: it may be ahead of ours.
  const dialogDocuments = useMemo(() => {
    if (!fromSelection) return documents;
    const newer = new Map(fromSelection.documents.map((d) => [d.id, d]));
    const merged = documents.map((d) => newer.get(d.id) ?? d);
    const known = new Set(documents.map((d) => d.id));
    return [...merged, ...fromSelection.documents.filter((d) => !known.has(d.id))];
  }, [documents, fromSelection]);

  const docLabel = (doc: ReviewSessionDocumentItem) => sessionDocumentNames(doc, documents).file;

  useEffect(() => {
    setSessions([]);
    setHasLoaded(false);
    setOpenFeedback({});
    setConfirmOpenId(null);
  }, [projectId]);

  const load = useCallback(async (): Promise<Outcome> => {
    if (isOfflineRef.current()) {
      setLoading(false);
      return 'unreached';
    }
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    setOlderServer(false);
    try {
      const res = await listReviewSessions(projectId, fetchRef.current());
      // Overtaken by a newer read, but the server did answer.
      if (loadSeqRef.current !== seq) return 'connected';
      setLoadFailed(false);
      // An old failure of Try again is no longer so.
      if (attempts.get(retryKey)?.phase === 'failed') attempts.forget(retryKey);
      setSessions(res.sessions);
      setHasLoaded(true);
      unsupportedRef.current?.(false);
      onReadRef.current?.(true);
      return 'connected';
    } catch (err) {
      const older = isOlderServerReviewSessionsError(err);
      if (loadSeqRef.current !== seq) return older ? 'connected' : outcomeOf(err);
      if (older) {
        setOlderServer(true);
        setLoadFailed(false);
        setSessions([]);
        unsupportedRef.current?.(true);
      } else {
        setLoadFailed(true);
      }
      onReadRef.current?.(older);
      return older ? 'connected' : outcomeOf(err);
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [projectId, offline, retryKey]);

  useEffect(() => {
    if (!reloadRef) return;
    reloadRef.current = load;
    return () => {
      reloadRef.current = null;
    };
  }, [reloadRef, load]);

  useEffect(() => {
    void load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load, refreshKey]);

  // Handle focus requests from clicking a review-session notification.
  useEffect(() => {
    const checkFocus = () => {
      const targetId = takeReviewSessionFocus(projectId);
      if (targetId) setHighlightedId(targetId);
    };
    checkFocus();
    return onReviewSessionFocusRequested(checkFocus);
  }, [projectId]);

  useEffect(() => {
    if (!highlightedId) return;
    const node = cardRefs.current.get(highlightedId);
    if (node) {
      node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [highlightedId, sessions]);

  // A session just made from the ticked documents is brought into view and given focus.
  useEffect(() => {
    if (!created) return;
    const frame = requestAnimationFrame(() => {
      const card = cardRefs.current.get(created.id);
      card?.scrollIntoView({ block: 'nearest' });
      card?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [created]);

  const sorted = useMemo(
    () => sortReviewSessions(sessions, currentUserId),
    [sessions, currentUserId],
  );

  const canCreate = canCreateReviewSession(role);

  const applyUpdated = (updated: ReviewSessionRecord) => {
    setSessions((prev) => {
      const exists = prev.some((s) => s.id === updated.id);
      return exists ? prev.map((s) => (s.id === updated.id ? updated : s)) : [updated, ...prev];
    });
    setHasLoaded(true);
  };

  const restoreFocusAfterDialog = (savedId?: string) => {
    const target = dialogReturnTarget.current;
    dialogReturnTarget.current = null;
    requestAnimationFrame(() => {
      if (target?.kind === 'edit') {
        const btn = editBtnRefs.current.get(target.sessionId);
        if (btn) {
          btn.focus();
          return;
        }
      }
      if (savedId) {
        const editBtn = editBtnRefs.current.get(savedId);
        if (editBtn) {
          editBtn.focus();
          return;
        }
      }
      createBtnRef.current?.focus();
    });
  };

  const runOpenDocuments = async (session: ReviewSessionRecord) => {
    const { ready, skipped } = partitionSessionDocuments(session.documents);
    setConfirmOpenId(null);
    setOpeningSessionId(session.id);
    setOpenFeedback((prev) => {
      const next = { ...prev };
      delete next[session.id];
      return next;
    });
    try {
      const { failed } = await openSessionDocuments(ready, (doc) =>
        onOpenRevision({
          projectId,
          documentId: doc.documentId,
          revisionId: doc.revisionId,
        }),
      );
      if (failed.length > 0 && skipped.length > 0) {
        setOpenFeedback((prev) => ({
          ...prev,
          [session.id]: {
            kind: 'error',
            message: msg('Could not open: {failed}. Skipped while server is still reading: {skipped}.', {
              failed: failed.map(docLabel).join(', '),
              skipped: skipped.map(docLabel).join(', '),
            }),
          },
        }));
      } else if (failed.length > 0) {
        setOpenFeedback((prev) => ({
          ...prev,
          [session.id]: {
            kind: 'error',
            message: msg('Could not open: {failed}.', {
              failed: failed.map(docLabel).join(', '),
            }),
          },
        }));
      } else if (skipped.length > 0) {
        setOpenFeedback((prev) => ({
          ...prev,
          [session.id]: {
            kind: 'warn',
            message: msg('Skipped because the server is still reading them: {skipped}.', {
              skipped: skipped.map(docLabel).join(', '),
            }),
          },
        }));
      }
    } finally {
      setOpeningSessionId(null);
    }
  };

  const handleOpenDocumentsClick = (session: ReviewSessionRecord) => {
    if (openingSessionId || openingDocKey) return;
    const { ready } = partitionSessionDocuments(session.documents);
    if (ready.length === 0) {
      setOpenFeedback((prev) => ({
        ...prev,
        [session.id]: {
          kind: 'warn',
          message: msg('Skipped because the server is still reading them: {skipped}.', {
            skipped: session.documents.map(docLabel).join(', '),
          }),
        },
      }));
      return;
    }
    if (ready.length > OPEN_DOCUMENTS_CONFIRM_THRESHOLD) {
      setConfirmOpenId(session.id);
      return;
    }
    void runOpenDocuments(session);
  };

  const handleOpenSingleDocument = async (session: ReviewSessionRecord, doc: ReviewSessionDocumentItem) => {
    if (doc.processingStatus !== 'ready' || openingSessionId || openingDocKey) return;
    const key = `${session.id}:${doc.documentId}`;
    setOpeningDocKey(key);
    setOpenFeedback((prev) => {
      const next = { ...prev };
      delete next[session.id];
      return next;
    });
    try {
      await onOpenRevision({
        projectId,
        documentId: doc.documentId,
        revisionId: doc.revisionId,
      });
    } catch {
      setOpenFeedback((prev) => ({
        ...prev,
        [session.id]: {
          kind: 'error',
          message: msg('Could not open {name}.', { name: docLabel(doc) }),
        },
      }));
    } finally {
      setOpeningDocKey(null);
    }
  };

  const handleToggleFinished = async (session: ReviewSessionRecord, finished: boolean) => {
    if (offline || busyId) return;
    setBusyId(session.id);
    setError(null);
    try {
      const updated = await setReviewSessionFinished(projectId, session.id, finished, fetchRef.current());
      applyUpdated(updated);
    } catch (err) {
      setError(describeActionError(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleState = async (session: ReviewSessionRecord) => {
    if (offline || busyId) return;
    setBusyId(session.id);
    setError(null);
    try {
      const updated =
        session.state === 'open'
          ? await closeReviewSession(projectId, session.id, session.version, fetchRef.current())
          : await reopenReviewSession(projectId, session.id, session.version, fetchRef.current());
      applyUpdated(updated);
      // After Close/Reopen re-sorts the list, return focus to this session's Reopen/Close button.
      setRefocusToggle(updated.id);
    } catch (err) {
      setError(describeActionError(err));
    } finally {
      setBusyId(null);
    }
  };

  // Not before the button is enabled again: a disabled one cannot take focus.
  useEffect(() => {
    if (!refocusToggle || busyId) return;
    toggleBtnRefs.current.get(refocusToggle)?.focus();
    setRefocusToggle(null);
  }, [refocusToggle, busyId]);

  const viewState = reviewSessionsListState({
    olderServer,
    offline,
    hasLoaded,
    loading,
    count: sorted.length,
  });

  return (
    <section className="server-view-section rs-section" aria-label={msg('Review sessions')}>
      <div className="rs-section-head">
        <h2>{msg('Review sessions')}</h2>
        {canCreate && !olderServer && (
          <button
            ref={createBtnRef}
            type="button"
            className="btn primary"
            aria-haspopup="dialog"
            disabled={offline}
            title={offline ? msg('You are offline. Reconnect to create a review session.') : undefined}
            onClick={() => {
              setError(null);
              setCreated(null);
              dialogReturnTarget.current = { kind: 'create' };
              setDialogMode({ kind: 'create' });
            }}
          >
            {msg('Create review session…')}
          </button>
        )}
      </div>

      {offline && hasLoaded && (
        <p className="connect-muted rs-offline-note" role="status">
          {msg('You are offline. Showing the last loaded review sessions (read-only until you reconnect).')}
        </p>
      )}

      <p className="rs-created" role="status">
        {created && msg('Review session "{name}" created.', { name: created.name })}
      </p>

      {viewState === 'older_server' ? (
        <p className="connect-muted" role="status">
          {msg('This server needs updating before it can manage review sessions.')}
        </p>
      ) : viewState === 'offline_unloaded' ? (
        <p className="connect-muted" role="status">
          {msg('Review sessions cannot be shown while offline. Reconnect to load them.')}
        </p>
      ) : (
        <>
          {loadFailed && (
            <>
              {!unreached && (
                <div className="connect-error" role="alert">
                  {msg('Could not load review sessions.')}
                </div>
              )}
              <div className="connect-actions">
                <Retry
                  attemptKey={retryKey}
                  server={server}
                  label={msg('Try again')}
                  done={msg('Refreshed from {server}.', { server })}
                  disabled={offline}
                  work={load}
                />
              </div>
            </>
          )}
          {error && (
            <div className="connect-error" role="alert">
              {error}
            </div>
          )}

          {viewState === 'loading' ? (
            <p className="connect-muted">{msg('Loading review sessions…')}</p>
          ) : viewState === 'empty' ? (
            !loadFailed && <p className="connect-muted">{msg('No review sessions yet.')}</p>
          ) : (
            <ul className="rs-list" aria-label={msg('Review sessions in {name}', { name: projectName })}>
              {sorted.map((session) => {
                const myReviewer = session.reviewers.find((r) => r.userId === currentUserId);
                const isReviewing = Boolean(myReviewer && session.state === 'open');
                const isFinished = Boolean(myReviewer?.finishedAt);
                const canManage = canManageReviewSession(session, role, currentUserId);
                const dueStatus = reviewSessionDueStatus(session, currentUserId);
                const { ready: readyDocs } = partitionSessionDocuments(session.documents);
                const hasReadyDoc = readyDocs.length > 0;
                const isBusy = busyId === session.id;
                const isOpening = openingSessionId === session.id;
                const isHighlighted = highlightedId === session.id;
                const feedback = openFeedback[session.id];

                return (
                  <li
                    key={session.id}
                    tabIndex={-1}
                    ref={(el) => {
                      if (el) cardRefs.current.set(session.id, el);
                      else cardRefs.current.delete(session.id);
                    }}
                    className={[
                      'rs-card',
                      session.state === 'closed' ? 'is-closed' : '',
                      isReviewing && !isFinished ? 'is-mine' : '',
                      isHighlighted ? 'is-highlighted' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <div className="rs-card-head">
                      <div className="rs-card-title-row">
                        <h3 className="rs-card-title">{session.name}</h3>
                        <span className={session.state === 'open' ? 'connect-pill rs-pill-open' : 'connect-pill rs-pill-closed'}>
                          {session.state === 'open' ? msg('Open') : msg('Closed')}
                        </span>
                        {isReviewing && (
                          <span className="connect-pill rs-pill-reviewing">
                            {isFinished ? msg('Review finished') : msg('You are reviewing')}
                          </span>
                        )}
                      </div>
                      {session.dueDate && (
                        <div className="rs-due-row">
                          <span className="rs-due-date">
                            {msg('Due {date}', { date: formatCalendarDate(session.dueDate) })}
                          </span>
                          {dueStatus.kind === 'overdue' && (
                            <span className="connect-pill rs-pill-overdue">
                              {msg('Overdue')}
                            </span>
                          )}
                          {dueStatus.kind === 'today' && (
                            <span className="connect-pill rs-pill-due-soon">
                              {msg('Due today')}
                            </span>
                          )}
                          {dueStatus.kind === 'upcoming' && dueStatus.days <= 14 && (
                            <span className="connect-pill rs-pill-due-soon">
                              {msg('{count, plural, one {Due in # day} other {Due in # days}}', { count: dueStatus.days })}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    {session.note && <p className="rs-card-note">{session.note}</p>}

                    <div className="rs-card-meta">
                      {session.createdBy && (
                        <span className="connect-muted">
                          {msg('Created by {name}', { name: session.createdBy.name })}
                        </span>
                      )}
                    </div>

                    <div className="rs-card-columns">
                      <div className="rs-card-group">
                        <span className="rs-group-label">
                          {msg('{count, plural, one {# document} other {# documents}}', { count: session.documents.length })}
                        </span>
                        <ul className="rs-inline-list">
                          {session.documents.map((doc) => {
                            const docKey = `${session.id}:${doc.documentId}`;
                            const docReady = doc.processingStatus === 'ready';
                            const docOpening = openingDocKey === docKey;
                            const { file, under } = sessionDocumentNames(doc, documents);
                            return (
                              <li key={doc.documentId}>
                                <button
                                  type="button"
                                  className="rs-doc-btn"
                                  disabled={!docReady || isOpening || Boolean(openingDocKey)}
                                  aria-label={msg('Open {file}, {number} (Rev {label})', {
                                    file,
                                    number: under.join(', '),
                                    label: doc.revisionLabel,
                                  })}
                                  title={
                                    docReady
                                      ? undefined
                                      : msg('The server is still reading this document.')
                                  }
                                  onClick={() => void handleOpenSingleDocument(session, doc)}
                                >
                                  <span className="rs-doc-names">
                                    <span className="rs-doc-file">{file}</span>
                                    <span className="rs-doc-under">{under.join(' · ')}</span>
                                  </span>
                                  <span className="connect-pill">
                                    {docOpening
                                      ? msg('Opening…')
                                      : msg('Rev {label}', { label: doc.revisionLabel })}
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </div>

                      <div className="rs-card-group">
                        <span className="rs-group-label">
                          {msg('{count, plural, one {# reviewer} other {# reviewers}}', { count: session.reviewers.length })}
                        </span>
                        <ul className="rs-inline-list">
                          {session.reviewers.map((rev) => (
                            <li
                              key={rev.userId}
                              className={rev.finishedAt ? 'rs-reviewer-chip is-finished' : 'rs-reviewer-chip'}
                            >
                              {rev.finishedAt && (
                                <>
                                  <span className="rs-tick" aria-hidden="true">
                                    ✓
                                  </span>
                                  <span className="documents-sr">{msg('Finished')}</span>
                                </>
                              )}
                              <span>{rev.name}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    {confirmOpenId === session.id && (
                      <div className="rs-confirm-open" role="region" aria-label={msg('Confirm opening documents')}>
                        <span>
                          {msg('Open {count} documents from {name}?', {
                            count: readyDocs.length,
                            name: session.name,
                          })}
                        </span>
                        <div className="rs-confirm-open-actions">
                          <button
                            type="button"
                            className="btn primary small"
                            onClick={() => void runOpenDocuments(session)}
                          >
                            {msg('Open all {count}', { count: readyDocs.length })}
                          </button>
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => setConfirmOpenId(null)}
                          >
                            {msg('Cancel')}
                          </button>
                        </div>
                      </div>
                    )}

                    {feedback && (
                      <p
                        className={feedback.kind === 'error' ? 'connect-error rs-open-feedback' : 'rs-open-feedback rs-open-warn'}
                        role={feedback.kind === 'error' ? 'alert' : 'status'}
                      >
                        {feedback.message}
                      </p>
                    )}

                    <div className="rs-card-actions">
                      <button
                        type="button"
                        className="btn"
                        aria-label={msg('Open documents in {name}', { name: session.name })}
                        disabled={!hasReadyDoc || isOpening || Boolean(openingDocKey)}
                        onClick={() => handleOpenDocumentsClick(session)}
                      >
                        {isOpening ? msg('Opening documents…') : msg('Open documents')}
                      </button>

                      {isReviewing && (
                        <button
                          type="button"
                          className={isFinished ? 'btn' : 'btn primary'}
                          aria-label={
                            isFinished
                              ? msg('Mark my review not finished for {name}', { name: session.name })
                              : msg('Mark my review as finished for {name}', { name: session.name })
                          }
                          disabled={offline || isBusy}
                          title={offline ? msg('You are offline.') : undefined}
                          onClick={() => void handleToggleFinished(session, !isFinished)}
                        >
                          {isFinished
                            ? msg('Mark my review not finished')
                            : msg('Mark my review as finished')}
                        </button>
                      )}

                      {canManage && session.state === 'open' && (
                        <button
                          ref={(el) => {
                            if (el) editBtnRefs.current.set(session.id, el);
                            else editBtnRefs.current.delete(session.id);
                          }}
                          type="button"
                          className="btn"
                          aria-label={msg('Edit {name}', { name: session.name })}
                          aria-haspopup="dialog"
                          disabled={offline || isBusy}
                          title={offline ? msg('You are offline.') : undefined}
                          onClick={() => {
                            setError(null);
                            dialogReturnTarget.current = { kind: 'edit', sessionId: session.id };
                            setDialogMode({ kind: 'edit', session });
                          }}
                        >
                          {msg('Edit')}
                        </button>
                      )}

                      {canManage && (
                        <button
                          ref={(el) => {
                            if (el) toggleBtnRefs.current.set(session.id, el);
                            else toggleBtnRefs.current.delete(session.id);
                          }}
                          type="button"
                          className="btn"
                          aria-label={
                            session.state === 'open'
                              ? msg('Close {name}', { name: session.name })
                              : msg('Reopen {name}', { name: session.name })
                          }
                          disabled={offline || isBusy}
                          title={offline ? msg('You are offline.') : undefined}
                          onClick={() => void handleToggleState(session)}
                        >
                          {session.state === 'open' ? msg('Close') : msg('Reopen')}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      {(dialogMode || fromSelection) && (
        <ReviewSessionDialog
          projectId={projectId}
          session={!fromSelection && dialogMode?.kind === 'edit' ? dialogMode.session : null}
          documents={dialogDocuments}
          initialDocumentIds={fromSelection?.documents.map((d) => d.id)}
          getFetch={getFetch}
          offline={offline}
          onSaved={(saved) => {
            applyUpdated(saved);
            if (fromSelection) {
              fromSelection.done();
              onFromSelectionClosed?.();
              setHighlightedId(saved.id);
              setCreated({ id: saved.id, name: saved.name });
              return;
            }
            setDialogMode(null);
            restoreFocusAfterDialog(saved.id);
          }}
          onReloadRequested={() => void load()}
          onClose={() => {
            if (fromSelection) {
              onFromSelectionClosed?.();
              const from = askedFrom.current;
              requestAnimationFrame(() => from?.focus());
              return;
            }
            setDialogMode(null);
            restoreFocusAfterDialog();
          }}
        />
      )}
    </section>
  );
}
