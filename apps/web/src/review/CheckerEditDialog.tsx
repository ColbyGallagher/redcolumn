import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '../components/sessions/SessionDialogs';
import {
  checkerOfflineMessage,
  describeCheckerError,
  describeHistoryEntry,
  isCheckerItemKind,
  patchFor,
  type HistoryRow,
} from './checkerEditDelete';
import type { FetchLike } from './documentsApi';
import { checkDeleteItem, checkEditItem, getCheckerHistory, type WorkflowItemSummary } from './releaseApi';
import './review.css';

export type CheckerDialogMode = 'edit' | 'delete' | 'history';

export interface CheckerEditDialogProps {
  projectId: string;
  scopeId: string;
  item: WorkflowItemSummary;
  mode: CheckerDialogMode;
  offline: boolean;
  fetchImpl: FetchLike;
  /** False for a project that is shown no sides. */
  sides?: boolean;
  onClose: () => void;
  /** Called after a change is saved, so the register can be read again. */
  onChanged: () => void;
}

/** What checkers have done to the item, as the original beside each change and who made it. */
function HistoryList({ rows, label }: { rows: readonly HistoryRow[]; label: string }) {
  return (
    <ol className="checker-history" aria-label={label}>
      {rows.map((row) => (
        <li key={row.id} className="checker-history-entry">
          <div className="checker-history-head">
            <strong>{row.summary}</strong>
            {row.date && <span className="connect-muted">{row.date}</span>}
          </div>
          {row.original !== null && (
            <div className="checker-history-wording">
              <span className="checker-history-label">{row.kind === 'delete' ? msg('Wording when removed') : msg('Original')}</span>
              <p className="checker-history-text checker-history-original">{row.original || msg('(empty)')}</p>
            </div>
          )}
          {row.changed !== null && (
            <div className="checker-history-wording">
              <span className="checker-history-label">{msg('Edited')}</span>
              <p className="checker-history-text checker-history-changed">{row.changed || msg('(empty)')}</p>
            </div>
          )}
          {row.note && (
            <p className="checker-history-note">
              <span className="checker-history-label">{msg('Note')}</span> {row.note}
            </p>
          )}
        </li>
      ))}
    </ol>
  );
}

/**
 * A checker rewords or deletes an item before it is released, and anyone who may see the item's
 * history (its author, and its originating lane) reads what changed: the original, the change and
 * who made it. A delete is a soft delete: the author is still told what became of their comment.
 */
export function CheckerEditDialog({
  projectId,
  scopeId,
  item,
  mode,
  offline,
  fetchImpl,
  sides = true,
  onClose,
  onChanged,
}: CheckerEditDialogProps) {
  const [text, setText] = useState(item.title);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const reading = useRef(0);

  const wantsHistory = mode === 'history' || (item.checkerEditCount ?? 0) > 0 || !!item.deletedAt;

  const loadHistory = useCallback(async () => {
    if (!wantsHistory || !isCheckerItemKind(item.kind)) return;
    const read = ++reading.current;
    try {
      const history = await getCheckerHistory(projectId, { itemKind: item.kind, itemId: item.id, scopeId }, fetchImpl);
      if (read !== reading.current) return;
      setRows(history.entries.map((entry) => describeHistoryEntry(entry, sides)));
      setHistoryError(null);
    } catch (err) {
      if (read !== reading.current) return;
      setHistoryError(describeCheckerError(err, sides));
    }
  }, [wantsHistory, projectId, scopeId, item.kind, item.id, fetchImpl, sides]);

  useEffect(() => {
    void loadHistory();
    return () => {
      reading.current += 1;
    };
  }, [loadHistory]);

  const offlineNotice = checkerOfflineMessage(offline);
  const kind = isCheckerItemKind(item.kind) ? item.kind : null;
  const unchanged = text === item.title;
  const emptyNotAllowed = item.kind !== 'markup' && text.trim().length === 0;
  const canSave = !busy && !offline && kind !== null && !unchanged && !emptyNotAllowed;
  const canDelete = !busy && !offline && kind !== null;

  const save = async () => {
    if (!canSave || kind === null) return;
    setBusy(true);
    setError(null);
    try {
      const trimmedNote = note.trim();
      await checkEditItem(
        projectId,
        {
          scopeId,
          itemKind: kind,
          itemId: item.id,
          patch: patchFor(kind, text),
          ...(trimmedNote ? { note: trimmedNote } : {}),
          expectedRev: item.rev,
        },
        fetchImpl,
      );
      onChanged();
      onClose();
    } catch (err) {
      setError(describeCheckerError(err, sides));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!canDelete || kind === null) return;
    setBusy(true);
    setError(null);
    try {
      const trimmedNote = note.trim();
      await checkDeleteItem(
        projectId,
        { scopeId, itemKind: kind, itemId: item.id, ...(trimmedNote ? { note: trimmedNote } : {}), expectedRev: item.rev },
        fetchImpl,
      );
      onChanged();
      onClose();
    } catch (err) {
      setError(describeCheckerError(err, sides));
    } finally {
      setBusy(false);
    }
  };

  const title = sides
    ? mode === 'edit' ? msg('Edit before release') : mode === 'delete' ? msg('Delete before release') : msg('Changes before release')
    : mode === 'edit' ? msg('Edit as checker') : mode === 'delete' ? msg('Delete as checker') : msg('Changes by checkers');
  const changesLabel = sides ? msg('Changes made before release') : msg('Changes made by checkers');

  return createPortal(
    <Dialog title={title} className="wide" onClose={onClose}>
      <div className="release-dialog-body checker-dialog-body">
        {offlineNotice && mode !== 'history' && (
          <div className="release-offline-notice" role="status">
            {offlineNotice}
          </div>
        )}

        {mode === 'edit' && (
          <>
            <p className="connect-muted">
              {sides
                ? msg('The author keeps their original wording in the history. Only the edited wording is released.')
                : msg('The author keeps their original wording in the history. Everyone else sees the edited wording.')}
            </p>
            <label className="release-dialog-field">
              <span>{item.kind === 'issue' ? msg('Title') : msg('Wording')}</span>
              <textarea
                className="review-textarea"
                rows={4}
                value={text}
                disabled={busy}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            <label className="release-dialog-field">
              <span>{msg('Note for the author (optional)')}</span>
              <textarea
                className="review-textarea"
                rows={2}
                value={note}
                disabled={busy}
                placeholder={msg('Say why the wording was changed…')}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
          </>
        )}

        {mode === 'delete' && (
          <>
            <p>
              {sides
                ? msg('Delete this before it is released? It is never shown to the other side. Its author will still see that it was removed, by whom, and why.')
                : msg('Delete this? Its author will still see that it was removed, by whom, and why.')}
            </p>
            <blockquote className="checker-delete-quote">{item.title || item.id}</blockquote>
            <label className="release-dialog-field">
              <span>{msg('Reason for the author (optional)')}</span>
              <textarea
                className="review-textarea"
                rows={2}
                value={note}
                disabled={busy}
                placeholder={msg('Say why this was removed…')}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
          </>
        )}

        {error && (
          <div className="connect-error" role="alert">
            {error}
          </div>
        )}

        {wantsHistory && (
          <section className="checker-history-section">
            {mode !== 'history' && <h4>{changesLabel}</h4>}
            {historyError && (
              <div className="connect-error" role="alert">
                {historyError}
              </div>
            )}
            {!historyError && rows === null && <p className="connect-muted">{msg('Loading changes…')}</p>}
            {rows !== null && rows.length === 0 && <p className="connect-muted">{msg('Nothing has been changed.')}</p>}
            {rows !== null && rows.length > 0 && <HistoryList rows={rows} label={changesLabel} />}
          </section>
        )}

        <div className="release-dialog-footer">
          {mode === 'edit' && (
            <button type="button" className="btn primary" disabled={!canSave} onClick={() => void save()}>
              {busy ? msg('Saving…') : msg('Save change')}
            </button>
          )}
          {mode === 'delete' && (
            <button type="button" className="btn primary" disabled={!canDelete} onClick={() => void remove()}>
              {busy ? msg('Deleting…') : sides ? msg('Delete before release') : msg('Delete as checker')}
            </button>
          )}
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {mode === 'history' ? msg('Close') : msg('Cancel')}
          </button>
        </div>
      </div>
    </Dialog>,
    document.body,
  );
}
