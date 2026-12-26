import { msg } from '@nb/i18n';
import { useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { ServerClientError } from '../connect/client';
import { listFiles, type StoredFile } from '../storage/fileStore';
import { deleteWorkingCopy } from './deleteWorkingCopy';
import { issueAttemptFor, issueKey, leftOutOfIssue, MAX_SUMMARY_LENGTH, readDraft, suggestSummary, writeDraft, type DerivedDraft, type IssueAttempt } from './derivedDrafts';
import { describeDerivedError, onlyAdminsIssue } from './derivedText';
import { listDocuments } from './documentsApi';
import { draftSnapshot, isIssuing, onIssuingChanged, startIssuing, tidyIssuedCopy, watchIssuing, type IssuingStore } from './issuingDrafts';
import { serverWorkspace } from './serverWorkspace';
import { nextRevisionLabel } from './sheetMatch';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';

export interface DerivedDraftBarProps {
  /** The working copy in front. Mount with `key={file.id}`. */
  file: StoredFile;
  store: IssuingStore & { subscribe(listener: () => void): () => void };
  /** Says that the revision was issued, which outlasts this bar and the working copy. */
  onIssued: (message: string) => void;
}

function describeIssueError(err: unknown): string {
  // Not `instanceof`: its module is loaded only when a revision is issued.
  if (err instanceof Error && err.name === 'SignedDraftError') return err.message;
  if (err instanceof ServerClientError) {
    const derived = describeDerivedError(err);
    if (derived) return derived;
    if (err.code === 'revision_label_conflict') return msg('This document already has a revision with that label.');
    if (err.code === 'invalid_revision_label') return msg('Give the revision a label of up to 64 characters.');
    if (err.code === 'invalid_total_bytes') return msg('The file is empty or larger than the server accepts.');
    if (err.status === 401) return msg('Your session has expired. Please sign in again.');
    if (err.status === 403) return onlyAdminsIssue();
    if (err.status === 404) return msg('This document is not available. You may no longer have access to it.');
    return msg('Request failed ({code}).', { code: err.code });
  }
  return err instanceof Error && err.message ? msg('Could not issue the revision: {value}', { value: err.message }) : msg('Could not reach the server. Check your connection and try again.');
}

/** Says that the document in front is an unissued working copy, and issues or discards it. */
export function DerivedDraftBar({ file, store, onIssued }: DerivedDraftBarProps) {
  useServerWorkspace(serverWorkspace);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useEffect(() => store.subscribe(redraw), [store]);
  const [draft, setDraft] = useState<DerivedDraft | null>(() => readDraft(file.id));
  const [form, setForm] = useState<{ label: string; summary: string } | null>(null);
  const [sent, setSent] = useState<{ sent: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** An upload to carry on with, for as long as what it was sending is unchanged. */
  const attempt = useRef<IssueAttempt | null>(null);
  // Also true of an upload begun by an earlier bar for this working copy.
  const issuing = useSyncExternalStore(onIssuingChanged, () => isIssuing(file.id));
  useEffect(() => watchIssuing(file.id, store), [file.id, store]);
  useEffect(() => {
    if (!issuing) setDraft(readDraft(file.id));
  }, [file.id, issuing]);

  if (!draft) return null;
  const theirs = serverWorkspace.userId === draft.userId && serverWorkspace.storageKey === draft.origin;
  const leftOut = leftOutOfIssue(store.all(), store.importedAnnotations(), store.importedSpaces());
  const busy = sent !== null || issuing;

  const startIssue = async () => {
    setError(null);
    const summary = suggestSummary(store.undoHistory());
    setForm({ label: '', summary });
    try {
      const documents = await listDocuments(draft.projectId, serverWorkspace.fetchAs(draft.userId));
      const labels = documents.find((d) => d.id === draft.documentId)?.revisions.map((r) => r.label) ?? [];
      setForm((cur) => cur && (cur.label ? cur : { ...cur, label: nextRevisionLabel(labels) }));
    } catch (err) {
      setError(describeIssueError(err));
    }
  };

  const issue = async () => {
    if (!form || isIssuing(file.id)) return;
    const label = form.label.trim();
    const summary = form.summary.trim();
    // A change to anything sent starts a new upload rather than finishing the old one.
    const of = issueKey(file.hash, label, summary, store);
    attempt.current = issueAttemptFor(attempt.current, of);
    setError(null);
    setSent({ sent: 0, total: file.size });
    const asSent = draftSnapshot(file.hash, store);
    const run = startIssuing(file.id, draft, store);
    try {
      const { issueWorkingCopy } = await import('./derivedWorkingCopy');
      await issueWorkingCopy(draft, file, store, {
        label,
        summary,
        attempt: attempt.current,
        onProgress: (done, total) => setSent({ sent: done, total }),
      });
      const issued: DerivedDraft = { ...draft, issuedLabel: label };
      writeDraft(file.id, issued);
      setDraft(issued);
      setForm(null);
      // The revision is on the server now, so the copy here goes, unless it was changed meanwhile.
      const copy = await tidyIssuedCopy(
        asSent,
        async () => draftSnapshot((await listFiles()).find((f) => f.id === file.id)?.hash ?? null, run.store()),
        () => deleteWorkingCopy(file.id),
      );
      const of = { label, number: draft.documentNumber };
      if (copy === 'deleted') {
        onIssued(msg('Issued as revision {label} of {number}. The draft was deleted from this device.', of));
        serverWorkspace.showView({ kind: 'project', projectId: draft.projectId });
      } else if (copy === 'changed') {
        const kept: DerivedDraft = { ...issued, changedSinceIssue: true };
        writeDraft(file.id, kept);
        setDraft(kept);
        onIssued(msg('Issued as revision {label} of {number}. Changes made while it was being sent are not part of it, so the draft was kept.', of));
      } else {
        onIssued(msg('Issued as revision {label} of {number}. The draft could not be deleted from this device.', of));
      }
    } catch (err) {
      setError(describeIssueError(err));
    } finally {
      setSent(null);
      run.done();
    }
  };

  const discard = async () => {
    if (draft.changedSinceIssue) {
      if (!confirm(msg('Delete this copy? The changes that were not issued are deleted with it.'))) return;
    } else if (!draft.issuedLabel && !confirm(msg('Discard this draft? Your changes to it are deleted from this device. The revision on the server is not affected.'))) return;
    setError(null);
    try {
      await deleteWorkingCopy(file.id);
    } catch (err) {
      setError(msg('Could not delete this copy: {value}', { value: err instanceof Error ? err.message : String(err) }));
    }
  };

  return (
    <section className="derived-draft-bar" aria-label={msg('Draft of a new revision')}>
      <strong role="status">
        {!draft.issuedLabel
          ? msg('Draft of a new revision of {number}, made from revision {label}. Not issued yet.', { label: draft.sourceLabel, number: draft.documentNumber })
          : draft.changedSinceIssue
            ? msg('Issued as revision {label} of {number}. Your later changes are not part of it, so this copy was kept.', { label: draft.issuedLabel, number: draft.documentNumber })
            : msg('Issued as revision {label} of {number}. This copy on your device is no longer needed.', { label: draft.issuedLabel, number: draft.documentNumber })}
      </strong>
      {!draft.issuedLabel && !form && <span>{msg('Your changes are only on this device until you issue them.')}</span>}
      {!draft.issuedLabel && !theirs && <span>{msg('Sign in as the person who made this draft to issue it.')}</span>}

      {form && (
        <div className="derived-draft-form">
          <label>
            {msg('Revision label')}
            <input className="review-select" value={form.label} maxLength={64} disabled={busy} onChange={(e) => setForm({ ...form, label: e.target.value })} />
          </label>
          <label>
            {msg('What changed')}
            <textarea className="review-select" rows={2} value={form.summary} maxLength={MAX_SUMMARY_LENGTH} disabled={busy} onChange={(e) => setForm({ ...form, summary: e.target.value })} />
          </label>
          <span>{msg('Everyone who can open this document will see the new revision and this note.')}</span>
          {leftOut.added > 0 && (
            <span>
              {msg('{count, plural, one {# markup you added is not part of the file and will not be issued. Flatten it first to include it.} other {# markups you added are not part of the file and will not be issued. Flatten them first to include them.}}', { count: leftOut.added })}
            </span>
          )}
          {leftOut.unappliedRedactions > 0 && (
            <span className="connect-error" role="alert">
              {msg('{count, plural, one {# redaction is marked but not applied. Apply or delete it before issuing.} other {# redactions are marked but not applied. Apply or delete them before issuing.}}', { count: leftOut.unappliedRedactions })}
            </span>
          )}
        </div>
      )}

      {sent ? (
        <progress max={sent.total} value={sent.sent} aria-label={msg('Issuing the revision')} />
      ) : (
        issuing && <progress aria-label={msg('Issuing the revision')} />
      )}
      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}

      <div className="connect-actions">
        {!draft.issuedLabel && !form && (
          <button type="button" className="btn small primary" disabled={busy || !theirs} onClick={() => void startIssue()}>
            {msg('Issue as a new revision…')}
          </button>
        )}
        {form && (
          <>
            <button type="button" className="btn small primary" disabled={busy || !theirs || !form.label.trim() || leftOut.unappliedRedactions > 0} onClick={() => void issue()}>
              {busy ? msg('Issuing…') : msg('Issue revision')}
            </button>
            <button type="button" className="btn small" disabled={busy} onClick={() => setForm(null)}>
              {msg('Cancel')}
            </button>
          </>
        )}
        {draft.issuedLabel && (
          <button type="button" className="btn small primary" onClick={() => serverWorkspace.showView({ kind: 'project', projectId: draft.projectId })}>
            {msg('Show project documents')}
          </button>
        )}
        {!form && (
          <button type="button" className="btn small" disabled={busy} onClick={() => void discard()}>
            {draft.issuedLabel ? msg('Delete this copy') : msg('Discard draft')}
          </button>
        )}
      </div>
    </section>
  );
}
