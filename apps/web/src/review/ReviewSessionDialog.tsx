import { msg } from '@nb/i18n';
import { FormField } from '../connect/FormField';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '../components/sessions/SessionDialogs';
import { ServerClientError, type ProjectMember } from '../connect/client';
import { getJson, listDocuments, type DocumentSummary, type FetchLike } from './documentsApi';
import { documentName, fileNameOf } from './documentSort';
import { projectRoleLabel } from './ProjectMembersPanel';
import {
  hasNewerReadyRevision,
  latestReadyRevision,
  localTodayDate,
  MAX_REVIEW_SESSION_DOCUMENTS,
  MAX_REVIEW_SESSION_NAME_LENGTH,
  MAX_REVIEW_SESSION_NOTE_LENGTH,
  reviewersNoLongerAllowed,
  type ReviewerNoLongerAllowed,
  reviewersResetByEdit,
  validateDueDateInput,
} from './reviewSessions';
import {
  createReviewSession,
  updateReviewSession,
  type ReviewSessionRecord,
} from './reviewSessionsApi';
import './review.css';

export interface ReviewSessionDialogProps {
  projectId: string;
  /** Present when editing an existing review session. */
  session?: ReviewSessionRecord | null;
  /** Pre-selected document ids when opening from a selection in the documents list. */
  initialDocumentIds?: readonly string[];
  documents: readonly DocumentSummary[];
  getFetch: () => FetchLike;
  offline: boolean;
  onSaved: (session: ReviewSessionRecord) => void;
  onReloadRequested?: () => void;
  onClose: () => void;
}

interface FieldErrors {
  name?: string;
  note?: string;
  dueDate?: string;
  documents?: string;
  reviewers?: string;
  form?: string;
}

function describeSaveError(err: unknown): { field?: keyof FieldErrors; message: string; conflict?: boolean } {
  if (err instanceof ServerClientError) {
    switch (err.code) {
      case 'version_conflict':
        return {
          field: 'form',
          conflict: true,
          message: msg('Someone else updated this review session while you were editing. Reload the latest changes before saving again.'),
        };
      case 'session_closed':
        return {
          field: 'form',
          message: msg('This review session was closed. Reopen it before making changes.'),
        };
      case 'invalid_name':
        return { field: 'name', message: msg('Enter a session name up to {max} characters.', { max: MAX_REVIEW_SESSION_NAME_LENGTH }) };
      case 'invalid_note':
        return { field: 'note', message: msg('Keep the note under {max} characters.', { max: MAX_REVIEW_SESSION_NOTE_LENGTH }) };
      case 'invalid_due_date':
        return { field: 'dueDate', message: msg('Enter a valid calendar date.') };
      case 'invalid_documents':
      case 'invalid_document':
      case 'invalid_revision':
        return { field: 'documents', message: msg('Select at least one valid document from this project.') };
      case 'too_many_documents':
        return { field: 'documents', message: msg('A review session holds up to {max} documents.', { max: MAX_REVIEW_SESSION_DOCUMENTS }) };
      case 'document_not_ready':
        return { field: 'documents', message: msg('One of the selected documents does not have a ready revision yet.') };
      case 'reviewer_is_viewer':
        return { field: 'reviewers', message: msg('Viewers cannot be assigned as reviewers.') };
      case 'invalid_reviewers':
      case 'invalid_reviewer':
      case 'too_many_reviewers':
        return { field: 'reviewers', message: msg('Select at least one active reviewer on this project.') };
      case 'forbidden':
        return { field: 'form', message: msg('You do not have permission to save this review session.') };
      case 'not_found':
        return { field: 'form', message: msg('This project or review session is no longer available.') };
      case 'unauthenticated':
        return { field: 'form', message: msg('Your session has expired. Sign in again and retry.') };
      default:
        return { field: 'form', message: msg('Could not save review session ({code}).', { code: err.code }) };
    }
  }
  return { field: 'form', message: msg('Could not reach the server. Check your connection and try again.') };
}

/** Create or edit a project review session (name, note, due date, documents, and reviewers). */
export function ReviewSessionDialog({
  projectId,
  session = null,
  initialDocumentIds,
  documents,
  getFetch,
  offline,
  onSaved,
  onReloadRequested,
  onClose,
}: ReviewSessionDialogProps) {
  const editing = session !== null;
  const fetchRef = useRef(getFetch);
  fetchRef.current = getFetch;

  const nameId = useId();
  const noteId = useId();
  const dueDateId = useId();
  const docSearchId = useId();
  const revSearchId = useId();

  const [name, setName] = useState(() => session?.name ?? '');
  const [note, setNote] = useState(() => session?.note ?? '');
  const [dueDate, setDueDate] = useState(() => session?.dueDate ?? '');
  const initialDueDate = session?.dueDate ?? null;

  const [selectedDocs, setSelectedDocs] = useState<Map<string, string>>(() => {
    const map = new Map<string, string>();
    if (session) {
      for (const doc of session.documents) {
        map.set(doc.documentId, doc.revisionId);
      }
      return map;
    }
    if (initialDocumentIds && initialDocumentIds.length > 0) {
      const wanted = new Set(initialDocumentIds);
      for (const doc of documents) {
        if (!wanted.has(doc.id)) continue;
        const ready = latestReadyRevision(doc);
        if (ready) map.set(doc.id, ready.id);
      }
    }
    return map;
  });

  // Ticked in the list but with nothing the server has read, so not ticked here.
  const [leftOut] = useState(() => (initialDocumentIds ? initialDocumentIds.length - selectedDocs.size : 0));

  const [selectedReviewers, setSelectedReviewers] = useState<Set<string>>(
    () => new Set(session ? session.reviewers.filter((r) => r.active).map((r) => r.userId) : []),
  );

  const [docQuery, setDocQuery] = useState('');
  const [revQuery, setRevQuery] = useState('');
  const [liveDocuments, setLiveDocuments] = useState<readonly DocumentSummary[]>(documents);
  const [members, setMembers] = useState<ProjectMember[]>([]);
  /** Taken off the reviewers because they may no longer be one. */
  const [takenOff, setTakenOff] = useState<ReviewerNoLongerAllowed[]>([]);
  const chosenRef = useRef(selectedReviewers);
  chosenRef.current = selectedReviewers;
  const knownMembers = useRef<ProjectMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(true);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadMembersAndDocs = useCallback(async () => {
    setMembersLoading(true);
    setMembersError(null);
    const [membersRes, docsRes] = await Promise.allSettled([
      getJson<{ members: ProjectMember[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/members`,
        fetchRef.current(),
      ),
      listDocuments(projectId, fetchRef.current()),
    ]);
    if (membersRes.status === 'fulfilled') {
      const fresh = Array.isArray(membersRes.value.members) ? membersRes.value.members : [];
      // Who the session names, and who has been ticked here since.
      const named: { userId: string; name: string; active?: boolean }[] = [...(session?.reviewers ?? [])];
      for (const m of knownMembers.current) {
        if (chosenRef.current.has(m.userId) && !named.some((n) => n.userId === m.userId)) named.push(m);
      }
      knownMembers.current = fresh;
      const gone = reviewersNoLongerAllowed(named, fresh);
      setTakenOff(gone);
      setSelectedReviewers((prev) => {
        const next = new Set(prev);
        for (const who of gone) next.delete(who.userId);
        return next;
      });
      setMembers(fresh);
    } else {
      setMembersError(msg('Could not load project members.'));
    }
    if (docsRes.status === 'fulfilled') {
      setLiveDocuments(docsRes.value);
    }
    setMembersLoading(false);
  }, [projectId, session]);

  useEffect(() => {
    if (!offline) void loadMembersAndDocs();
    else setMembersLoading(false);
  }, [loadMembersAndDocs, offline]);

  const readyDocuments = useMemo(
    () => liveDocuments.filter((d) => latestReadyRevision(d) !== null),
    [liveDocuments],
  );

  const filteredDocuments = useMemo(() => {
    const q = docQuery.trim().toLowerCase();
    if (!q) return liveDocuments;
    return liveDocuments.filter((d) => {
      return [fileNameOf(d), d.number, d.title ?? ''].some((text) => text.toLowerCase().includes(q));
    });
  }, [liveDocuments, docQuery]);

  const filteredMembers = useMemo(() => {
    const q = revQuery.trim().toLowerCase();
    const list = [...members].sort((a, b) => {
      const aEligible = a.state === 'active' && a.role !== 'viewer' ? 0 : 1;
      const bEligible = b.state === 'active' && b.role !== 'viewer' ? 0 : 1;
      if (aEligible !== bEligible) return aEligible - bEligible;
      return a.name.localeCompare(b.name);
    });
    if (!q) return list;
    return list.filter(
      (m) => m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q),
    );
  }, [members, revQuery]);

  const selectableFilteredDocs = useMemo(
    () => filteredDocuments.filter((d) => latestReadyRevision(d) !== null),
    [filteredDocuments],
  );

  const allFilteredSelected =
    selectableFilteredDocs.length > 0 &&
    selectableFilteredDocs.every((d) => selectedDocs.has(d.id));

  const toggleSelectAllDocs = () => {
    setErrors((prev) => ({ ...prev, documents: undefined }));
    setSelectedDocs((prev) => {
      const next = new Map(prev);
      if (allFilteredSelected) {
        for (const d of selectableFilteredDocs) next.delete(d.id);
      } else {
        for (const d of selectableFilteredDocs) {
          if (!next.has(d.id)) {
            const ready = latestReadyRevision(d);
            if (ready) next.set(d.id, ready.id);
          }
        }
      }
      return next;
    });
  };

  const toggleDoc = (doc: DocumentSummary) => {
    const ready = latestReadyRevision(doc);
    if (!ready) return;
    setErrors((prev) => ({ ...prev, documents: undefined }));
    setSelectedDocs((prev) => {
      const next = new Map(prev);
      if (next.has(doc.id)) next.delete(doc.id);
      else next.set(doc.id, ready.id);
      return next;
    });
  };

  const setDocRevision = (docId: string, revisionId: string) => {
    setSelectedDocs((prev) => {
      const next = new Map(prev);
      next.set(docId, revisionId);
      return next;
    });
  };

  const toggleReviewer = (userId: string) => {
    setErrors((prev) => ({ ...prev, reviewers: undefined }));
    setSelectedReviewers((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const validate = (): FieldErrors => {
    const next: FieldErrors = {};
    const trimmedName = name.trim();
    if (!trimmedName) {
      next.name = msg('Enter a name for this review session.');
    } else if (trimmedName.length > MAX_REVIEW_SESSION_NAME_LENGTH) {
      next.name = msg('Keep the name under {max} characters.', { max: MAX_REVIEW_SESSION_NAME_LENGTH });
    }
    if (note.trim().length > MAX_REVIEW_SESSION_NOTE_LENGTH) {
      next.note = msg('Keep the note under {max} characters.', { max: MAX_REVIEW_SESSION_NOTE_LENGTH });
    }
    const dateCheck = validateDueDateInput(dueDate, initialDueDate, localTodayDate());
    if (dateCheck === 'invalid') {
      next.dueDate = msg('Enter a valid calendar date.');
    } else if (dateCheck === 'past') {
      next.dueDate = msg('Due date cannot be in the past.');
    }
    if (selectedDocs.size === 0) {
      next.documents = msg('Select at least one document.');
    } else if (selectedDocs.size > MAX_REVIEW_SESSION_DOCUMENTS) {
      next.documents = msg('A review session holds up to {max} documents.', { max: MAX_REVIEW_SESSION_DOCUMENTS });
    }
    if (selectedReviewers.size === 0) {
      next.reviewers = msg('Select at least one reviewer.');
    }
    return next;
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (offline || saving) return;
    const nextErrors = validate();
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});
    setConflict(false);
    setSaving(true);
    try {
      const docPayload = [...selectedDocs.entries()].map(([documentId, revisionId]) => ({
        documentId,
        revisionId,
      }));
      const payload = {
        name: name.trim(),
        note: note.trim() ? note.trim() : null,
        dueDate: dueDate.trim() ? dueDate.trim() : null,
        documents: docPayload,
        reviewerIds: [...selectedReviewers],
      };
      const saved = editing
        ? await updateReviewSession(projectId, session.id, { ...payload, version: session.version }, fetchRef.current())
        : await createReviewSession(projectId, payload, fetchRef.current());
      onSaved(saved);
    } catch (err) {
      const parsed = describeSaveError(err);
      setConflict(!!parsed.conflict);
      setErrors({ [parsed.field ?? 'form']: parsed.message });
    } finally {
      setSaving(false);
    }
  };

  const sessionDocsById = useMemo(
    () => new Map((session?.documents ?? []).map((d) => [d.documentId, d])),
    [session],
  );

  const willResetReviewers = useMemo(
    () => (session ? reviewersResetByEdit(session, selectedDocs, selectedReviewers) : []),
    [session, selectedDocs, selectedReviewers],
  );

  const today = localTodayDate();

  return createPortal(
    <Dialog
      title={editing ? msg('Edit review session') : msg('Create review session')}
      className="wide review-session-dialog"
      onClose={onClose}
    >
      <form className="rs-form" onSubmit={(e) => void onSubmit(e)} noValidate>
        <p className="rs-visibility-note">
          {msg('Everyone on this project still sees the same documents and comments; a review session names who is asked to review which drawings.')}
        </p>

        {offline && (
          <div className="connect-error" role="status">
            {msg('You are offline. Reconnect to create or edit review sessions.')}
          </div>
        )}

        {errors.form && (
          <div className="connect-error rs-form-error" role="alert">
            <span>{errors.form}</span>
            {conflict && onReloadRequested && (
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  onReloadRequested();
                  onClose();
                }}
              >
                {msg('Reload latest')}
              </button>
            )}
          </div>
        )}

        <FormField
          id={nameId}
          label={msg('Session name')}
          value={name}
          maxLength={MAX_REVIEW_SESSION_NAME_LENGTH}
          placeholder={msg('e.g. 50% Structural Check')}
          disabled={offline || saving}
          error={errors.name}
          alert
          onChange={(value) => {
            setName(value);
            if (errors.name) setErrors((prev) => ({ ...prev, name: undefined }));
          }}
        />

        <div className="rs-field">
          <label htmlFor={noteId}>
            {msg('Note (optional)')}
          </label>
          <textarea
            id={noteId}
            className="rs-textarea"
            rows={2}
            value={note}
            maxLength={MAX_REVIEW_SESSION_NOTE_LENGTH}
            placeholder={msg('What reviewers should focus on')}
            disabled={offline || saving}
            aria-invalid={!!errors.note}
            aria-describedby={errors.note ? `${noteId}-err` : undefined}
            onChange={(e) => {
              setNote(e.target.value);
              if (errors.note) setErrors((prev) => ({ ...prev, note: undefined }));
            }}
          />
          {errors.note && (
            <p id={`${noteId}-err`} className="rs-field-error" role="alert">
              {errors.note}
            </p>
          )}
        </div>

        <div className="rs-field">
          <label htmlFor={dueDateId}>
            {msg('Due date (optional)')}
          </label>
          <div className="rs-date-row">
            <input
              id={dueDateId}
              type="date"
              className="rs-date-input"
              value={dueDate}
              min={initialDueDate && initialDueDate < today ? undefined : today}
              disabled={offline || saving}
              aria-invalid={!!errors.dueDate}
              aria-describedby={errors.dueDate ? `${dueDateId}-err` : undefined}
              onChange={(e) => {
                setDueDate(e.target.value);
                if (errors.dueDate) setErrors((prev) => ({ ...prev, dueDate: undefined }));
              }}
            />
            {dueDate && (
              <button
                type="button"
                className="btn"
                disabled={offline || saving}
                onClick={() => {
                  setDueDate('');
                  if (errors.dueDate) setErrors((prev) => ({ ...prev, dueDate: undefined }));
                }}
              >
                {msg('Clear')}
              </button>
            )}
          </div>
          {errors.dueDate && (
            <p id={`${dueDateId}-err`} className="rs-field-error" role="alert">
              {errors.dueDate}
            </p>
          )}
        </div>

        <div className="rs-field">
          <div className="rs-picker-head">
            <label htmlFor={docSearchId}>
              {msg('Documents ({selected} selected)', { selected: selectedDocs.size })}
            </label>
            {selectableFilteredDocs.length > 0 && (
              <button
                type="button"
                className="btn small flat rs-select-all"
                disabled={offline || saving}
                onClick={toggleSelectAllDocs}
              >
                {allFilteredSelected ? msg('Deselect all') : msg('Select all')}
              </button>
            )}
          </div>
          {leftOut > 0 && (
            <p className="connect-muted rs-empty" role="status">
              {msg('{count, plural, one {# selected document has no ready revision yet and is not ticked.} other {# selected documents have no ready revision yet and are not ticked.}}', { count: leftOut })}
            </p>
          )}
          <input
            id={docSearchId}
            type="search"
           
            value={docQuery}
            placeholder={msg('Filter documents by file name or number…')}
            disabled={offline || saving}
            onChange={(e) => setDocQuery(e.target.value)}
          />
          {readyDocuments.length === 0 && liveDocuments.length === 0 ? (
            <p className="connect-muted rs-empty">{msg('No documents in this project yet.')}</p>
          ) : filteredDocuments.length === 0 ? (
            <p className="connect-muted rs-empty">{msg('No documents match your filter.')}</p>
          ) : (
            <ul className="rs-checklist rs-doc-list" aria-label={msg('Documents')}>
              {filteredDocuments.map((doc) => {
                // Newest first, as they are offered.
                const readyRevs = doc.revisions.filter((r) => r.processingStatus === 'ready').reverse();
                const sessionDoc = sessionDocsById.get(doc.id);
                const hasReady = readyRevs.length > 0;
                const canSelect = hasReady || Boolean(sessionDoc);
                const checked = selectedDocs.has(doc.id);
                const chosenRevId = selectedDocs.get(doc.id) ?? sessionDoc?.revisionId ?? readyRevs[0]?.id ?? '';
                const newerAvailable = checked && hasNewerReadyRevision(doc, chosenRevId);
                // Always include the session's current revision as an option so editing never silently moves it.
                const revOptions = [
                  ...readyRevs.map((r) => ({ id: r.id, label: r.label })),
                  ...(sessionDoc && !readyRevs.some((r) => r.id === sessionDoc.revisionId)
                    ? [{ id: sessionDoc.revisionId, label: sessionDoc.revisionLabel }]
                    : []),
                ];
                // Named as in the documents table, for the revision that is chosen.
                const file = fileNameOf(doc, doc.revisions.find((r) => r.id === chosenRevId) ?? doc.revisions.at(-1));
                return (
                  <li key={doc.id} className={canSelect ? 'rs-check-item' : 'rs-check-item is-disabled'}>
                    <label className="rs-check-label">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!canSelect || offline || saving}
                        onChange={() => {
                          if (!hasReady && sessionDoc) {
                            setErrors((prev) => ({ ...prev, documents: undefined }));
                            setSelectedDocs((prev) => {
                              const next = new Map(prev);
                              if (next.has(doc.id)) next.delete(doc.id);
                              else next.set(doc.id, sessionDoc.revisionId);
                              return next;
                            });
                            return;
                          }
                          toggleDoc(doc);
                        }}
                      />
                      <span className="rs-check-main">
                        <span className="rs-check-primary">{file}</span>
                        <span className="rs-check-secondary">{documentName(doc, file).join(' · ')}</span>
                        {!canSelect && (
                          <span className="rs-check-reason">{msg('No ready revision yet')}</span>
                        )}
                        {newerAvailable && (
                          <span className="rs-newer-rev">{msg('Newer revision available')}</span>
                        )}
                      </span>
                    </label>
                    {revOptions.length > 0 && (
                      revOptions.length > 1 && checked ? (
                        <select
                          className="rs-rev-select"
                          aria-label={msg('Revision for {number}', { number: doc.number })}
                          value={chosenRevId}
                          disabled={offline || saving}
                          onChange={(e) => setDocRevision(doc.id, e.target.value)}
                        >
                          {revOptions.map((rev) => (
                            <option key={rev.id} value={rev.id}>
                              {msg('Rev {label}', { label: rev.label })}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="connect-pill rs-rev-pill">
                          {msg('Rev {label}', { label: revOptions.find((r) => r.id === chosenRevId)?.label ?? revOptions[0]!.label })}
                        </span>
                      )
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {errors.documents && (
            <p className="rs-field-error" role="alert">
              {errors.documents}
            </p>
          )}
        </div>

        <div className="rs-field">
          <div className="rs-picker-head">
            <label htmlFor={revSearchId}>
              {msg('Reviewers ({selected} selected)', { selected: selectedReviewers.size })}
            </label>
          </div>
          <input
            id={revSearchId}
            type="search"
           
            value={revQuery}
            placeholder={msg('Filter project members by name or email…')}
            disabled={offline || saving}
            onChange={(e) => setRevQuery(e.target.value)}
          />
          {takenOff.length > 0 && (
            <div className="connect-muted rs-empty" role="status">
              {takenOff.map(({ userId, name, why }) => (
                <p key={userId}>
                  {why === 'viewer'
                    ? msg('{name} was taken off the reviewers: they are now a viewer.', { name })
                    : msg('{name} was taken off the reviewers: they are no longer on this project.', { name })}
                </p>
              ))}
            </div>
          )}
          {membersLoading ? (
            <p className="connect-muted rs-empty">{msg('Loading members…')}</p>
          ) : membersError ? (
            <p className="rs-field-error" role="alert">{membersError}</p>
          ) : filteredMembers.length === 0 ? (
            <p className="connect-muted rs-empty">{msg('No project members match your filter.')}</p>
          ) : (
            <ul className="rs-checklist" aria-label={msg('Reviewers')}>
              {filteredMembers.map((member) => {
                const isViewer = member.role === 'viewer';
                const isInvited = member.state !== 'active';
                const disabled = isViewer || isInvited || offline || saving;
                const checked = selectedReviewers.has(member.userId);
                return (
                  <li key={member.userId} className={isViewer || isInvited ? 'rs-check-item is-disabled' : 'rs-check-item'}>
                    <label className="rs-check-label">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={() => toggleReviewer(member.userId)}
                      />
                      <span className="rs-check-main">
                        <span className="rs-check-primary">{member.name}</span>
                        <span className="rs-check-secondary">{member.email}</span>
                        {isViewer && (
                          <span className="rs-check-reason">
                            {msg('Viewers cannot comment or be assigned as reviewers.')}
                          </span>
                        )}
                        {!isViewer && isInvited && (
                          <span className="rs-check-reason">
                            {msg('Invitation not accepted yet.')}
                          </span>
                        )}
                      </span>
                    </label>
                    <span className="connect-pill">{projectRoleLabel(member.role)}</span>
                  </li>
                );
              })}
            </ul>
          )}
          {errors.reviewers && (
            <p className="rs-field-error" role="alert">
              {errors.reviewers}
            </p>
          )}
        </div>

        {willResetReviewers.length > 0 && (
          <div className="rs-reset-warning" role="status">
            {msg(
              'Saving will mark {count, plural, one {# finished reviewer} other {# finished reviewers}} ({names}) as not finished and notify reviewers because documents were added or changed.',
              {
                count: willResetReviewers.length,
                names: willResetReviewers.map((r) => r.name).join(', '),
              },
            )}
          </div>
        )}

        <div className="rs-actions">
          <button type="button" className="btn" disabled={saving} onClick={onClose}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={offline || saving}>
            {saving
              ? msg('Saving…')
              : editing
                ? msg('Save changes')
                : msg('Create review session')}
          </button>
        </div>
      </form>
    </Dialog>,
    document.body,
  );
}
