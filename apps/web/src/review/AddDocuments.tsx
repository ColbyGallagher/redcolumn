import { msg } from '@nb/i18n';
import { FormField } from '../connect/FormField';
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { DocumentSummary } from './documentsApi';
import { addAs, MAX_LABEL, MAX_NUMBER, MAX_TITLE, problemOf, type AddItem, type Problem, type Skipped } from './multiAdd';
import type { QueueEntry } from './uploadQueue';

function skippedText({ name, reason }: Skipped): string {
  switch (reason) {
    case 'not-pdf':
      return msg('{name}: not a PDF', { name });
    case 'duplicate':
      return msg('{name}: already in the list', { name });
    case 'empty':
      return msg('{name}: the file is empty', { name });
  }
}

function problemText(problem: Problem): string {
  switch (problem) {
    case 'no-number':
      return msg('Give the document a number.');
    case 'number-taken':
      return msg('That number is already used. Give another, or add the file as a revision.');
    case 'no-label':
      return msg('Give the revision a label.');
    case 'label-taken':
      return msg('This document already has a revision with that label.');
  }
}

/** The files chosen, to be checked and changed before any of them is sent. */
export function AddDocumentsDialog({
  documents,
  items,
  skipped,
  offline,
  onChange,
  onCancel,
  onUpload,
}: {
  documents: readonly DocumentSummary[];
  items: readonly AddItem[];
  skipped: readonly Skipped[];
  offline: boolean;
  onChange: (items: AddItem[]) => void;
  onCancel: () => void;
  onUpload: () => void;
}) {
  const dialog = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);
  const problems = items.map((item) => problemOf(item, items, documents));
  const change = (at: number, to: AddItem) => onChange(items.map((item, i) => (i === at ? to : item)));

  return createPortal(
    <div className="modal-backdrop">
      <form
        ref={dialog}
        tabIndex={-1}
        className="modal documents-add"
        role="dialog"
        aria-modal="true"
        aria-label={msg('Add PDFs')}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onCancel();
          if (e.key !== 'Tab') return;
          // Focus stays in the dialog.
          const all = [...dialog.current!.querySelectorAll<HTMLElement>('input, select, button')].filter((el) => !el.matches(':disabled'));
          const edge = e.shiftKey ? all[0] : all.at(-1);
          if (document.activeElement === edge || document.activeElement === dialog.current) {
            e.preventDefault();
            (e.shiftKey ? all.at(-1) : all[0])?.focus();
          }
        }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!offline && items.length && problems.every((p) => !p)) onUpload();
        }}
      >
        <h3>{msg('Add PDFs')}</h3>
        {skipped.length > 0 && (
          <div className="documents-skipped" role="status">
            <span>{msg('Left out:')}</span>
            <ul>
              {skipped.map((s, i) => (
                <li key={i}>{skippedText(s)}</li>
              ))}
            </ul>
          </div>
        )}
        {items.length === 0 ? (
          <p>{msg('There is no PDF to add.')}</p>
        ) : (
          <ul className="documents-add-list">
            {items.map((item, at) => {
              const name = item.file.name;
              const match = documents.find((d) => d.id === item.match);
              const chosen = documents.find((d) => d.id === item.documentId);
              const problem = problems[at];
              return (
                <li key={item.key} aria-label={name}>
                  <div className="documents-add-head">
                    <span className="rc-name">{name}</span>
                    <button
                      type="button"
                      className="btn documents-btn"
                      aria-label={msg('Remove {name}', { name })}
                      onClick={() => onChange(items.filter((_, i) => i !== at))}
                    >
                      {msg('Remove')}
                    </button>
                  </div>
                  {match && <p className="documents-match">{msg('Looks like a new revision of {number}.', { number: match.number })}</p>}
                  <div className="documents-add-fields">
                    <label>
                      {msg('Add as')}
                      <select
                        value={item.documentId ?? ''}
                        onChange={(e) =>
                          change(at, addAs(item, documents.find((d) => d.id === e.target.value) ?? null, items.filter((o) => o !== item)))
                        }
                      >
                        <option value="">{msg('New document')}</option>
                        {documents.map((d) => (
                          <option key={d.id} value={d.id}>
                            {msg('Next revision of {number}', { number: d.number })}
                          </option>
                        ))}
                      </select>
                    </label>
                    {!chosen && (
                      <>
                        <FormField
                          label={msg('Document number')}
                          value={item.number}
                          maxLength={MAX_NUMBER}
                          onChange={(number) => change(at, { ...item, number })}
                        />
                        <FormField
                          label={msg('Name')}
                          value={item.title}
                          maxLength={MAX_TITLE}
                          onChange={(title) => change(at, { ...item, title })}
                        />
                      </>
                    )}
                    <FormField
                          label={msg('Revision label')}
                          value={item.label}
                          maxLength={MAX_LABEL}
                          onChange={(label) => change(at, { ...item, label })}
                        />
                  </div>
                  {problem && (
                    <p className="connect-error" role="alert">
                      {problemText(problem)}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <div className="actions">
          <button type="button" className="btn documents-btn" onClick={onCancel}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn documents-btn primary" disabled={offline || !items.length || problems.some(Boolean)}>
            {msg('{count, plural, one {Upload # file} other {Upload # files}}', { count: items.length })}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

function statusText(entry: QueueEntry, describe: (error: unknown) => string): string {
  switch (entry.status) {
    case 'waiting':
      return msg('Waiting');
    case 'uploading':
      return msg('Uploading…');
    case 'done':
      return msg('Added');
    case 'cancelled':
      return msg('Cancelled');
    case 'failed':
      return msg('Failed: {reason}', { reason: describe(entry.error) });
  }
}

/** The files on their way, each with how far it has got. */
export function UploadList({
  entries,
  describe,
  mayRetry,
  offline,
  onCancel,
  onRetry,
  onDismiss,
}: {
  entries: readonly QueueEntry[];
  describe: (error: unknown) => string;
  mayRetry: (error: unknown) => boolean;
  offline: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const done = entries.filter((e) => e.status === 'done').length;
  const running = entries.some((e) => e.status === 'waiting' || e.status === 'uploading');
  const retry = entries.some((e) => e.status === 'failed' && mayRetry(e.error));
  return (
    <section className="documents-job" aria-label={msg('Files being added')}>
      <div className="documents-job-head">
        <span role="status">{msg('{done} of {total} added', { done, total: entries.length })}</span>
        <span className="documents-actions">
          {retry && (
            <button type="button" className="btn documents-btn primary" disabled={offline} onClick={onRetry}>
              {msg('Retry failed')}
            </button>
          )}
          <button type="button" className="btn documents-btn" onClick={running ? onCancel : onDismiss}>
            {running ? msg('Cancel') : msg('Dismiss')}
          </button>
        </span>
      </div>
      <ul>
        {entries.map((entry) => (
          <li key={entry.id} className={entry.status === 'failed' ? 'is-failed' : undefined}>
            <span className="rc-name">{entry.item.file.name}</span>
            <span>{statusText(entry, describe)}</span>
            {entry.status === 'uploading' && <progress aria-label={entry.item.file.name} max={entry.item.file.size} value={entry.sent} />}
          </li>
        ))}
      </ul>
    </section>
  );
}
