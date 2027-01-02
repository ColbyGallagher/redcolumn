import { msg } from '@nb/i18n';
import type { StatusDef } from '@nb/ops';
import type { StatusRules } from '@nb/sync';
import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ClampedText } from './ClampedText';
import { entryBodyText, registerStatusName } from './projectRegister';
import type { ProjectRegisterEntry, ProjectRegisterReply } from './registerApi';
import { denyCodeMessage, type BulkEditSummary, type RegisterEditAction } from './registerEdit';
import { cellKey, type CellEditState, type CommitCellOptions } from './useRegisterEditing';

function newReplyId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `rep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function shortDate(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

/** Per-cell saving / waiting / saved / error status line. */
function CellStatusLine({
  state,
  onDismiss,
  onRetry,
}: {
  state?: CellEditState;
  onDismiss?: () => void;
  onRetry?: () => void;
}) {
  if (!state) return null;
  if (state.phase === 'saving') {
    return (
      <span className="reg-cell-status is-saving" role="status">
        {msg('Saving…')}
      </span>
    );
  }
  if (state.phase === 'waiting') {
    return (
      <span className="reg-cell-status is-waiting" role="status">
        {state.message ?? msg('Still waiting for the server…')}
      </span>
    );
  }
  if (state.phase === 'saved') {
    return (
      <span className="reg-cell-status is-saved" role="status">
        {msg('Saved')}
      </span>
    );
  }
  if (state.phase === 'error') {
    return (
      <span className="reg-cell-status is-error" role="alert">
        <span>{state.message ?? msg('Could not save.')}</span>
        {state.retryOps && onRetry && (
          <button type="button" className="link reg-cell-dismiss" onClick={onRetry}>
            {msg('Try again')}
          </button>
        )}
        {onDismiss && (
          <button type="button" className="link reg-cell-dismiss" onClick={onDismiss}>
            {msg('Dismiss')}
          </button>
        )}
      </span>
    );
  }
  return null;
}

// ---- Status cell --------------------------------------------------------------------------------

export interface RegisterStatusCellProps {
  entry: ProjectRegisterEntry;
  itemLabel: string;
  statuses: readonly StatusDef[];
  offline: boolean;
  olderServer?: boolean;
  state?: CellEditState;
  onSave: (statusId: string, options?: CommitCellOptions) => Promise<boolean>;
  onDismissState: () => void;
  extraContent?: React.ReactNode;
  rules?: StatusRules;
}

export function RegisterStatusCell({
  entry,
  itemLabel,
  statuses,
  offline,
  olderServer = false,
  state,
  onSave,
  onDismissState,
  extraContent,
  rules,
}: RegisterStatusCellProps) {
  const perms = entry.permissions;
  const canEdit = !offline && !olderServer && !!perms?.changeStatus;
  const statusLabel = registerStatusName(entry.statusId, statuses);
  const readOnlyReason = denyCodeMessage(perms?.changeStatusReason, offline, olderServer, rules);
  const allowed = new Set(perms?.allowedStatuses ?? []);
  const closedRefused = statuses.some((s) => s.category === 'closed' && s.id !== entry.statusId && !allowed.has(s.id));

  return (
    <div className="lane-status-wrap reg-status-cell">
      {canEdit ? (
        <select
          className="reg-status-select"
          aria-label={msg('Status for {item}', { item: itemLabel })}
          title={closedRefused ? denyCodeMessage(perms?.closeReason, false, false, rules) : undefined}
          value={entry.statusId}
          disabled={state?.phase === 'saving' || state?.phase === 'waiting'}
          onChange={(e) => {
            const next = e.target.value;
            if (next && next !== 'none' && next !== entry.statusId) {
              void onSave(next, { baseEntry: entry });
            }
          }}
        >
          {entry.statusId === 'none' && (
            <option value="none" disabled>
              {msg('Open')}
            </option>
          )}
          {statuses.map((s) => {
            const isAllowed = s.id === entry.statusId || allowed.has(s.id);
            const title = !isAllowed
              ? denyCodeMessage(s.category === 'closed' ? perms?.closeReason : perms?.changeStatusReason, false, false, rules)
              : undefined;
            return (
              <option key={s.id} value={s.id} disabled={!isAllowed} title={title}>
                {s.name}
              </option>
            );
          })}
        </select>
      ) : (
        <span
          className="connect-pill reg-readonly-cell"
          tabIndex={0}
          title={readOnlyReason}
          aria-label={msg('{status} — {reason}', { status: statusLabel, reason: readOnlyReason })}
        >
          {statusLabel}
        </span>
      )}
      {extraContent}
      <CellStatusLine
        state={state}
        onDismiss={onDismissState}
        onRetry={
          state?.retryOps && state.retryAction?.kind === 'status'
            ? () => void onSave((state.retryAction as { kind: 'status'; statusId: string }).statusId, { retryOps: state.retryOps })
            : undefined
        }
      />
      {state?.phase === 'conflict' && state.conflict && (
        <div className="reg-conflict-box" role="alert">
          <div className="reg-conflict-msg">{state.conflict.message}</div>
          <div className="reg-conflict-vals">
            <span>{msg('Current: {value}', { value: state.conflict.theirValue })}</span>
            <span>{msg('Yours: {value}', { value: state.conflict.yourValue })}</span>
          </div>
          <div className="reg-conflict-actions">
            {state.conflict.retryAction?.kind === 'status' && (
              <button
                type="button"
                className="btn small"
                onClick={() => void onSave((state.conflict!.retryAction as { kind: 'status'; statusId: string }).statusId)}
              >
                {msg('Try again')}
              </button>
            )}
            <button type="button" className="btn small" onClick={onDismissState}>
              {msg('Keep theirs')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---- Tick cell ----------------------------------------------------------------------------------

export interface RegisterTickCellProps {
  entry: ProjectRegisterEntry;
  itemLabel: string;
  offline: boolean;
  olderServer?: boolean;
  state?: CellEditState;
  onSave: (checked: boolean, options?: CommitCellOptions) => Promise<boolean>;
  onDismissState: () => void;
  rules?: StatusRules;
}

export function RegisterTickCell({
  entry,
  itemLabel,
  offline,
  olderServer = false,
  state,
  onSave,
  onDismissState,
  rules,
}: RegisterTickCellProps) {
  const perms = entry.permissions;
  const canEdit = !offline && !olderServer && !!perms?.tick;
  const readOnlyReason = denyCodeMessage(perms?.tickReason, offline, olderServer, rules);

  if (!canEdit) {
    return (
      <span
        className="reg-readonly-cell"
        tabIndex={0}
        title={readOnlyReason}
        aria-label={entry.checked ? msg('Ticked — {reason}', { reason: readOnlyReason }) : msg('Not ticked — {reason}', { reason: readOnlyReason })}
      >
        {entry.checked ? '✓' : ''}
      </span>
    );
  }

  return (
    <div className="reg-tick-wrap">
      <input
        type="checkbox"
        checked={entry.checked}
        disabled={state?.phase === 'saving' || state?.phase === 'waiting'}
        aria-label={msg('Tick {item}', { item: itemLabel })}
        onChange={(e) => void onSave(e.target.checked, { baseEntry: entry })}
      />
      <CellStatusLine
        state={state}
        onDismiss={onDismissState}
        onRetry={
          state?.retryOps && state.retryAction?.kind === 'tick'
            ? () => void onSave((state.retryAction as { kind: 'tick'; checked: boolean }).checked, { retryOps: state.retryOps })
            : undefined
        }
      />
      {state?.phase === 'conflict' && state.conflict && (
        <div className="reg-conflict-box" role="alert">
          <div className="reg-conflict-msg">{state.conflict.message}</div>
          <div className="reg-conflict-actions">
            {state.conflict.retryAction?.kind === 'tick' && (
              <button
                type="button"
                className="btn small"
                onClick={() => void onSave((state.conflict!.retryAction as { kind: 'tick'; checked: boolean }).checked)}
              >
                {msg('Try again')}
              </button>
            )}
            <button type="button" className="btn small" onClick={onDismissState}>
              {msg('Keep theirs')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---- Editable text cell (Subject & Comment) -----------------------------------------------------

export interface RegisterTextCellProps {
  editorKey: string;
  entry: ProjectRegisterEntry;
  value: string;
  multiline: boolean;
  canEdit: boolean;
  readOnlyReason: string;
  editLabel: string;
  placeholder: string;
  state?: CellEditState;
  onEditStart: () => void;
  onEditEnd: () => void;
  onRegisterActiveEditor?: (key: string, commit: () => Promise<boolean>) => () => void;
  onSave: (nextValue: string, options?: CommitCellOptions) => Promise<boolean>;
  onDismissState: () => void;
}

export function RegisterTextCell({
  editorKey,
  entry,
  value,
  multiline,
  canEdit,
  readOnlyReason,
  editLabel,
  placeholder,
  state,
  onEditStart,
  onEditEnd,
  onRegisterActiveEditor,
  onSave,
  onDismissState,
}: RegisterTextCellProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [conflictDraft, setConflictDraft] = useState('');
  const committedRef = useRef(false);
  const baseEntryRef = useRef<ProjectRegisterEntry>(entry);
  const baseValueRef = useRef<string>(value);
  const draftRef = useRef<string>(draft);
  draftRef.current = draft;
  const inputRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  /** The save under way, so that whatever asks to save meanwhile waits for it. */
  const sendingRef = useRef<Promise<boolean> | null>(null);
  /** The text of the last save, until it is saved: what an editor reopens with when saving fails. */
  const sentRef = useRef<string | null>(null);
  const [sending, setSending] = useState(false);
  const cellRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const onEditEndRef = useRef(onEditEnd);
  onEditEndRef.current = onEditEnd;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  // Sync conflict draft when a conflict arrives.
  useEffect(() => {
    if (state?.phase === 'conflict' && state.conflict) {
      setConflictDraft(state.conflict.yourValue);
      setEditing(false);
      sentRef.current = null;
      onEditEndRef.current();
    } else if (state?.phase === 'error' && sentRef.current !== null) {
      // Not saved: the editor comes back with the typed text, under the reason.
      setDraft(sentRef.current);
      sentRef.current = null;
      committedRef.current = false;
      setEditing(true);
    }
  }, [state]);

  const beginEdit = () => {
    if (!canEdit || state?.phase === 'saving' || state?.phase === 'waiting') return;
    committedRef.current = false;
    baseEntryRef.current = entry;
    baseValueRef.current = value;
    setDraft(value);
    setEditing(true);
    onEditStart();
  };

  useEffect(() => {
    if (!editing) return;
    const el = inputRef.current;
    // An editor that comes back after a failed save does not take the focus from somewhere else.
    if (el && (document.activeElement === document.body || cellRef.current?.contains(document.activeElement) || !stateRef.current || stateRef.current.phase !== 'error')) {
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    }
  }, [editing]);

  const cancelEdit = () => {
    committedRef.current = true;
    setEditing(false);
    setDraft(value);
    if (state?.phase === 'error') onDismissState();
    onEditEnd();
  };

  const commitEdit = (): Promise<boolean> => {
    if (sendingRef.current) return sendingRef.current;
    // Text in conflict is never sent over theirs unasked.
    if (stateRef.current?.phase === 'conflict') return Promise.resolve(false);
    if (committedRef.current) return Promise.resolve(true);
    committedRef.current = true;
    setEditing(false);
    const next = multiline ? draftRef.current : draftRef.current.trim();
    const prev = multiline ? baseValueRef.current : baseValueRef.current.trim();
    if (next === prev) {
      onEditEndRef.current();
      return Promise.resolve(true);
    }
    // An answer lost on the way is asked for again with the same operations.
    const failed = stateRef.current;
    const retryOps = failed?.retryAction && 'value' in failed.retryAction && failed.retryAction.value === next ? failed.retryOps : undefined;
    sentRef.current = draftRef.current;
    setSending(true);
    const sent = onSaveRef.current(next, { baseEntry: baseEntryRef.current, ...(retryOps ? { retryOps } : {}) }).then((ok) => {
      sendingRef.current = null;
      setSending(false);
      if (ok) {
        sentRef.current = null;
        onEditEndRef.current();
      }
      return ok;
    });
    sendingRef.current = sent;
    return sent;
  };
  const commitRef = useRef(commitEdit);
  commitRef.current = commitEdit;

  // Register unsaved text so exports or leaving the register save it rather than dropping it.
  const unsaved = sending || state?.phase === 'conflict' || (editing && (multiline ? draft !== baseValueRef.current : draft.trim() !== baseValueRef.current.trim()));
  useEffect(() => {
    if (!unsaved || !onRegisterActiveEditor) return;
    return onRegisterActiveEditor(editorKey, () => commitRef.current());
  }, [unsaved, editorKey, onRegisterActiveEditor]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelEdit();
      return;
    }
    if (e.key === 'Enter' && (!multiline || !e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      commitEdit();
    }
  };

  if (state?.phase === 'conflict' && state.conflict) {
    return (
      <div className="reg-conflict-box" role="alert">
        <div className="reg-conflict-msg">{state.conflict.message}</div>
        <div className="reg-conflict-theirs">
          <strong>{msg('Current value:')}</strong>{' '}
          <span className="reg-conflict-their-text">{state.conflict.theirValue || msg('(empty)')}</span>
        </div>
        <label className="reg-conflict-yours">
          <span>{msg('Your text:')}</span>
          {multiline ? (
            <textarea
              className="reg-inline-textarea"
              rows={3}
              aria-label={msg('Your unsaved text')}
              value={conflictDraft}
              onChange={(e) => setConflictDraft(e.target.value)}
            />
          ) : (
            <input
              type="text"
              className="reg-inline-input"
              aria-label={msg('Your unsaved text')}
              value={conflictDraft}
              onChange={(e) => setConflictDraft(e.target.value)}
            />
          )}
        </label>
        <div className="reg-conflict-actions">
          <button type="button" className="btn small primary" onClick={() => void onSave(conflictDraft)}>
            {msg('Try again')}
          </button>
          <button type="button" className="btn small" onClick={onDismissState}>
            {msg('Keep theirs')}
          </button>
        </div>
      </div>
    );
  }

  if (editing) {
    return (
      <div className="reg-inline-editor" ref={cellRef}>
        {multiline ? (
          <textarea
            ref={(el) => {
              inputRef.current = el;
            }}
            className="reg-inline-textarea"
            rows={Math.min(8, Math.max(2, draft.split('\n').length + 1))}
            aria-label={editLabel}
            placeholder={placeholder}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            onBlur={commitEdit}
          />
        ) : (
          <input
            ref={(el) => {
              inputRef.current = el;
            }}
            type="text"
            className="reg-inline-input"
            aria-label={editLabel}
            placeholder={placeholder}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            onBlur={commitEdit}
          />
        )}
        <span className="reg-inline-hint">
          {multiline ? msg('Enter to save · Shift+Enter for new line · Esc to cancel') : msg('Enter to save · Esc to cancel')}
        </span>
        <CellStatusLine state={state} onDismiss={onDismissState} />
      </div>
    );
  }

  if (!canEdit) {
    return (
      <div className="reg-readonly-cell" tabIndex={0} title={readOnlyReason}>
        {multiline ? <ClampedText text={value} /> : value || ''}
      </div>
    );
  }

  return (
    <div className="reg-editable-cell">
      <div
        className="reg-editable-surface"
        role="button"
        tabIndex={0}
        aria-label={editLabel}
        onClick={(e) => {
          // Let ClampedText's Show more / Show less button work without entering edit mode.
          if ((e.target as HTMLElement).closest('button')) return;
          beginEdit();
        }}
        onKeyDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          if (e.key === 'Enter' || e.key === ' ' || e.key === 'F2') {
            e.preventDefault();
            beginEdit();
          }
        }}
      >
        {multiline ? (
          value ? (
            <ClampedText text={value} />
          ) : (
            <span className="reg-placeholder">{placeholder}</span>
          )
        ) : value ? (
          <span>{value}</span>
        ) : (
          <span className="reg-placeholder">{placeholder}</span>
        )}
      </div>
      <CellStatusLine
        state={state}
        onDismiss={onDismissState}
        onRetry={
          state?.retryOps && (state.retryAction?.kind === 'comment' || state.retryAction?.kind === 'subject')
            ? () =>
                void onSave((state.retryAction as { kind: 'comment' | 'subject'; value: string }).value, {
                  retryOps: state.retryOps,
                })
            : undefined
        }
      />
    </div>
  );
}

// ---- Responses cell (add / edit / delete replies) -----------------------------------------------

export interface RegisterRepliesCellProps {
  entry: ProjectRegisterEntry;
  itemLabel: string;
  offline: boolean;
  olderServer?: boolean;
  cellStates: Readonly<Record<string, CellEditState>>;
  onEditStart: () => void;
  onEditEnd: () => void;
  onRegisterActiveEditor?: (key: string, commit: () => Promise<boolean>) => () => void;
  onCommit: (field: string, action: RegisterEditAction, options?: CommitCellOptions) => Promise<boolean>;
  onDismissState: (key: string) => void;
}

export function RegisterRepliesCell({
  entry,
  itemLabel,
  offline,
  olderServer = false,
  cellStates,
  onEditStart,
  onEditEnd,
  onRegisterActiveEditor,
  onCommit,
  onDismissState,
}: RegisterRepliesCellProps) {
  const [open, setOpen] = useState(false);
  const [newText, setNewText] = useState('');
  const [editingReplyId, setEditingReplyId] = useState<string | null>(null);
  const [editingReplyText, setEditingReplyText] = useState('');
  const editingReplyBaseRef = useRef<ProjectRegisterReply | null>(null);
  const editingEntryBaseRef = useRef<ProjectRegisterEntry>(entry);

  const canReply = !offline && !olderServer && !!entry.permissions?.reply;
  /** The save under way of the new reply, and of the changed one. */
  const addingRef = useRef<Promise<boolean> | null>(null);
  const changingRef = useRef<Promise<boolean> | null>(null);
  const [changing, setChanging] = useState(false);
  const replyReason = denyCodeMessage(entry.permissions?.replyReason, offline, olderServer);
  const latestReply = entry.replies.at(-1);
  const addKey = cellKey(entry.markupId, 'replies');
  const addState = cellStates[addKey];

  const toggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) onEditStart();
      else {
        // Hiding the replies keeps a change not yet saved.
        if (!changeUnsaved) {
          setEditingReplyId(null);
          editingReplyBaseRef.current = null;
        }
        onEditEnd();
      }
      return next;
    });
  };

  /** An answer lost on the way is asked for again with the same operations. */
  const lostAnswer = (key: string, text: string) => {
    const failed = cellStates[key];
    const action = failed?.phase === 'error' ? failed.retryAction : undefined;
    return action && 'text' in action && action.text === text ? { action, retryOps: failed!.retryOps } : null;
  };

  const submitNewReply = (): Promise<boolean> => {
    if (addingRef.current) return addingRef.current;
    const trimmed = newText.trim();
    if (!trimmed) return Promise.resolve(true);
    const lost = lostAnswer(addKey, trimmed);
    const sent = onCommit('replies', lost?.action ?? { kind: 'replyAdd', replyId: newReplyId(), text: trimmed }, lost ? { retryOps: lost.retryOps } : undefined).then((ok) => {
      addingRef.current = null;
      if (ok) setNewText('');
      return ok;
    });
    addingRef.current = sent;
    return sent;
  };

  const editingReply = entry.replies.find((r) => r.id === editingReplyId);
  const changedFrom = editingReplyBaseRef.current?.text ?? editingReply?.text;
  const changeUnsaved = editingReplyId !== null && !!editingReplyText.trim() && editingReplyText.trim() !== changedFrom;
  const conflicted = editingReplyId !== null && cellStates[cellKey(entry.markupId, `reply:${editingReplyId}`)]?.phase === 'conflict';

  const stopEditingReply = () => {
    setEditingReplyId(null);
    editingReplyBaseRef.current = null;
  };

  const commitEditReply = (reply: ProjectRegisterReply): Promise<boolean> => {
    if (changingRef.current) return changingRef.current;
    const baseReply = editingReplyBaseRef.current ?? reply;
    const trimmed = editingReplyText.trim();
    if (!trimmed || trimmed === baseReply.text) {
      stopEditingReply();
      return Promise.resolve(true);
    }
    // Text in conflict is never sent over theirs unasked.
    if (conflicted) return Promise.resolve(false);
    const key = `reply:${baseReply.id}`;
    const lost = lostAnswer(cellKey(entry.markupId, key), trimmed);
    setChanging(true);
    const sent = onCommit(key, lost?.action ?? { kind: 'replyEdit', reply: baseReply, text: trimmed }, {
      baseEntry: editingEntryBaseRef.current,
      ...(lost ? { retryOps: lost.retryOps } : {}),
    }).then((ok) => {
      changingRef.current = null;
      setChanging(false);
      if (ok) stopEditingReply();
      return ok;
    });
    changingRef.current = sent;
    return sent;
  };

  const beginEditReply = async (reply: ProjectRegisterReply) => {
    // Another reply's change is saved first, and stays open if it cannot be.
    if (editingReply && editingReply.id !== reply.id && !(await commitEditReply(editingReply))) return;
    editingReplyBaseRef.current = reply;
    editingEntryBaseRef.current = entry;
    setEditingReplyId(reply.id);
    setEditingReplyText(reply.text);
  };

  const addRef = useRef(submitNewReply);
  addRef.current = submitNewReply;
  const changeRef = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  changeRef.current = () => (editingReply ? commitEditReply(editingReply) : Promise.resolve(true));
  const newUnsaved = !!newText.trim();
  useEffect(() => {
    if (!newUnsaved || !onRegisterActiveEditor) return;
    return onRegisterActiveEditor(addKey, () => addRef.current());
  }, [newUnsaved, addKey, onRegisterActiveEditor]);
  const changePending = changeUnsaved || changing || conflicted;
  const changeKey = cellKey(entry.markupId, `reply:${editingReplyId}`);
  useEffect(() => {
    if (!changePending || !onRegisterActiveEditor) return;
    return onRegisterActiveEditor(changeKey, () => changeRef.current());
  }, [changePending, changeKey, onRegisterActiveEditor]);

  const handleDeleteReply = async (replyId: string) => {
    await onCommit(`reply:${replyId}`, { kind: 'replyDelete', replyId });
  };

  return (
    <div className="reg-replies-cell">
      <div className="reg-replies-summary">
        {entry.replies.length > 0 && latestReply && (
          <ClampedText
            text={msg('{count} · {author}: {text}', {
              count: entry.replies.length,
              author: latestReply.authorName,
              text: latestReply.text,
            })}
          />
        )}
        <div className="reg-replies-trigger-row">
          {canReply || entry.replies.length > 0 ? (
            <button
              type="button"
              className="link reg-replies-toggle"
              aria-expanded={open}
              aria-label={
                open
                  ? msg('Hide replies for {item}', { item: itemLabel })
                  : entry.replies.length > 0
                    ? msg('View or add replies for {item} ({count})', { item: itemLabel, count: entry.replies.length })
                    : msg('Add reply for {item}', { item: itemLabel })
              }
              onClick={toggleOpen}
            >
              {open
                ? msg('Hide replies')
                : entry.replies.length > 0
                  ? msg('Replies ({count})', { count: entry.replies.length })
                  : msg('Reply')}
            </button>
          ) : (
            <span className="reg-readonly-cell connect-muted" tabIndex={0} title={replyReason}>
              —
            </span>
          )}
        </div>
      </div>

      {open && (
        <div className="reg-replies-thread" role="region" aria-label={msg('Replies for {item}', { item: itemLabel })}>
          {entry.replies.length > 0 && (
            <ul className="reg-replies-list">
              {entry.replies.map((reply) => {
                const rKey = cellKey(entry.markupId, `reply:${reply.id}`);
                const rState = cellStates[rKey];
                const canEditThis = !offline && !!reply.canEdit;
                const canDeleteThis = !offline && !!reply.canDelete;
                const isEditingThis = editingReplyId === reply.id;
                return (
                  <li key={reply.id} className="reg-reply-item">
                    <div className="reg-reply-meta">
                      <span className="reg-reply-author">{reply.authorName}</span>
                      <span className="connect-muted">{shortDate(reply.createdAt)}</span>
                    </div>
                    {rState?.phase === 'conflict' && rState.conflict ? (
                      <div className="reg-conflict-box" role="alert">
                        <div className="reg-conflict-msg">{rState.conflict.message}</div>
                        <div className="reg-conflict-theirs">
                          <strong>{msg('Current value:')}</strong> {rState.conflict.theirValue}
                        </div>
                        <div className="reg-conflict-theirs">
                          <strong>{msg('Your text:')}</strong> {rState.conflict.yourValue}
                        </div>
                        <div className="reg-conflict-actions">
                          <button
                            type="button"
                            className="btn small primary"
                            onClick={() =>
                              void onCommit(`reply:${reply.id}`, { kind: 'replyEdit', reply, text: rState.conflict!.yourValue }).then((ok) => ok && stopEditingReply())
                            }
                          >
                            {msg('Try again')}
                          </button>
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => {
                              onDismissState(rKey);
                              stopEditingReply();
                            }}
                          >
                            {msg('Keep theirs')}
                          </button>
                        </div>
                      </div>
                    ) : isEditingThis ? (
                      <div className="reg-inline-editor">
                        <textarea
                          className="reg-inline-textarea"
                          rows={2}
                          aria-label={msg('Edit reply by {author}', { author: reply.authorName })}
                          value={editingReplyText}
                          onChange={(e) => setEditingReplyText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              stopEditingReply();
                            } else if (e.key === 'Enter' && !e.shiftKey) {
                              e.preventDefault();
                              void commitEditReply(reply);
                            }
                          }}
                        />
                        <div className="reg-reply-edit-actions">
                          <button type="button" className="btn small primary" onClick={() => void commitEditReply(reply)}>
                            {msg('Save')}
                          </button>
                          <button type="button" className="btn small" onClick={stopEditingReply}>
                            {msg('Cancel')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="reg-reply-body">{reply.text}</div>
                        <div className="reg-reply-actions">
                          {canEditThis && (
                            <button
                              type="button"
                              className="link"
                              disabled={rState?.phase === 'saving'}
                              onClick={() => void beginEditReply(reply)}
                            >
                              {msg('Edit')}
                            </button>
                          )}
                          {(canDeleteThis || (!offline && reply.deleteReason)) && (
                            <button
                              type="button"
                              className="link"
                              disabled={!canDeleteThis || rState?.phase === 'saving'}
                              title={canDeleteThis ? undefined : denyCodeMessage(reply.deleteReason, false, false)}
                              onClick={() => void handleDeleteReply(reply.id)}
                            >
                              {msg('Delete')}
                            </button>
                          )}
                        </div>
                      </>
                    )}
                    <CellStatusLine state={rState} onDismiss={() => onDismissState(rKey)} />
                  </li>
                );
              })}
            </ul>
          )}

          {canReply || newUnsaved ? (
            <div className="reg-reply-compose">
              <textarea
                className="reg-inline-textarea"
                rows={2}
                aria-label={msg('Add a reply for {item}', { item: itemLabel })}
                placeholder={msg('Write a reply…')}
                value={newText}
                disabled={addState?.phase === 'saving'}
                onChange={(e) => setNewText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    toggleOpen();
                  } else if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void submitNewReply();
                  }
                }}
              />
              <div className="reg-reply-compose-actions">
                <button
                  type="button"
                  className="btn small primary"
                  disabled={!newText.trim() || addState?.phase === 'saving'}
                  onClick={() => void submitNewReply()}
                >
                  {msg('Add reply')}
                </button>
              </div>
              <CellStatusLine
                state={addState}
                onDismiss={() => onDismissState(addKey)}
                onRetry={
                  addState?.retryOps && addState.retryAction?.kind === 'replyAdd'
                    ? () => void submitNewReply()
                    : undefined
                }
              />
              {addState?.phase === 'conflict' && addState.conflict && (
                <div className="reg-conflict-box" role="alert">
                  <div className="reg-conflict-msg">{addState.conflict.message}</div>
                  <div className="reg-conflict-actions">
                    {addState.conflict.retryAction?.kind === 'replyAdd' && (
                      <button
                        type="button"
                        className="btn small primary"
                        onClick={() => void onCommit('replies', addState.conflict!.retryAction!)}
                      >
                        {msg('Try again')}
                      </button>
                    )}
                    <button type="button" className="btn small" onClick={() => onDismissState(addKey)}>
                      {msg('Dismiss')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="connect-muted reg-reply-readonly" title={replyReason}>
              {replyReason}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---- Bulk actions bar ---------------------------------------------------------------------------

export interface RegisterBulkBarProps {
  selectedCount: number;
  statuses: readonly StatusDef[];
  offline: boolean;
  busy: boolean;
  summary: BulkEditSummary | null;
  onSetStatus: (statusId: string) => void;
  onSetTick: (checked: boolean) => void;
  onClearSelection: () => void;
  onDismissSummary: () => void;
}

export function RegisterBulkBar({
  selectedCount,
  statuses,
  offline,
  busy,
  summary,
  onSetStatus,
  onSetTick,
  onClearSelection,
  onDismissSummary,
}: RegisterBulkBarProps) {
  const [bulkStatusId, setBulkStatusId] = useState<string>(statuses[0]?.id ?? '');

  useEffect(() => {
    if (!statuses.some((s) => s.id === bulkStatusId) && statuses.length > 0) {
      setBulkStatusId(statuses[0]!.id);
    }
  }, [statuses, bulkStatusId]);

  if (selectedCount === 0 && !summary) return null;

  return (
    <div className="reg-bulk-wrap">
      {selectedCount > 0 && (
        <div className="reg-bulk-bar" role="region" aria-label={msg('Bulk register actions')}>
          <span className="reg-bulk-count">
            {msg('{count, plural, one {# row selected} other {# rows selected}}', { count: selectedCount })}
          </span>
          <div className="reg-bulk-controls">
            <select
              aria-label={msg('Bulk status')}
              value={bulkStatusId}
              disabled={busy || offline}
              onChange={(e) => setBulkStatusId(e.target.value)}
            >
              {statuses.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn small primary"
              disabled={busy || offline || !bulkStatusId}
              onClick={() => onSetStatus(bulkStatusId)}
            >
              {busy ? msg('Applying…') : msg('Set status')}
            </button>
            <button
              type="button"
              className="btn small"
              disabled={busy || offline}
              onClick={() => onSetTick(true)}
            >
              {msg('Tick')}
            </button>
            <button
              type="button"
              className="btn small"
              disabled={busy || offline}
              onClick={() => onSetTick(false)}
            >
              {msg('Untick')}
            </button>
            <button type="button" className="btn small" disabled={busy} onClick={onClearSelection}>
              {msg('Clear selection')}
            </button>
          </div>
        </div>
      )}
      {summary && (
        <div
          className={summary.failed.length > 0 ? 'reg-bulk-summary has-failures' : 'reg-bulk-summary'}
          role="status"
        >
          <div className="reg-bulk-summary-head">
            <span>
              {summary.failed.length === 0
                ? msg('{changed, plural, one {# item updated} other {# items updated}}.', { changed: summary.changed })
                : msg('{changed} updated, {failed} could not be updated.', {
                    changed: summary.changed,
                    failed: summary.failed.length,
                  })}
              {summary.unchanged > 0 ? ' ' : null}
              {summary.unchanged > 0 && msg('({count} already matched)', { count: summary.unchanged })}
            </span>
            <button type="button" className="link" onClick={onDismissSummary}>
              {msg('Dismiss')}
            </button>
          </div>
          {summary.failed.length > 0 && (
            <ul className="reg-bulk-failures">
              {summary.failed.map((f) => (
                <li key={f.markupId}>
                  <strong>{f.label}</strong>: {f.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// ---- Memoized Row wrapper for 2,000-row performance ---------------------------------------------

export interface RegisterEditableRowProps {
  entry: ProjectRegisterEntry;
  itemLabel: string;
  docName: string;
  revRaised: string;
  revChecked: string;
  closed: boolean;
  showSelect: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onOpen: () => void;
  statuses: readonly StatusDef[];
  offline: boolean;
  olderServer?: boolean;
  rules?: StatusRules;
  statusExtra?: React.ReactNode;
  checkingCell?: React.ReactNode;
  cellStates: Readonly<Record<string, CellEditState>>;
  onEditStart: (markupId: string) => void;
  onEditEnd: (markupId: string) => void;
  onRegisterActiveEditor?: (key: string, commit: () => Promise<boolean>) => () => void;
  onCommit: (entry: ProjectRegisterEntry, field: string, action: RegisterEditAction, options?: CommitCellOptions) => Promise<boolean>;
  onDismissState: (key: string) => void;
}

export const RegisterEditableRow = memo(function RegisterEditableRow({
  entry,
  itemLabel,
  docName,
  revRaised,
  revChecked,
  closed,
  showSelect,
  selected,
  onToggleSelect,
  onOpen,
  statuses,
  offline,
  olderServer = false,
  rules,
  statusExtra,
  checkingCell,
  cellStates,
  onEditStart,
  onEditEnd,
  onRegisterActiveEditor,
  onCommit,
  onDismissState,
}: RegisterEditableRowProps) {
  const body = entryBodyText(entry);
  const canEditMarkup = !offline && !olderServer && !!entry.permissions?.editMarkup;
  const editMarkupReason = denyCodeMessage(entry.permissions?.editMarkupReason, offline, olderServer);

  const statusKey = cellKey(entry.markupId, 'status');
  const tickKey = cellKey(entry.markupId, 'tick');
  const subjectKey = cellKey(entry.markupId, 'subject');
  const commentKey = cellKey(entry.markupId, 'comment');

  return (
    <tr className={closed ? 'server-register-row is-closed' : 'server-register-row'}>
      {showSelect && (
        <td className="release-select-col">
          <input
            type="checkbox"
            aria-label={msg('Select item {label}', { label: itemLabel })}
            checked={selected}
            onChange={onToggleSelect}
          />
        </td>
      )}
      <td className="server-register-num">
        <span className="reg-num-actions">
          <button
            type="button"
            className="link server-register-open"
            onClick={onOpen}
            title={msg('Open in viewer')}
          >
            {entry.issueId !== null ? itemLabel : '—'}
          </button>
          <button
            type="button"
            className="btn small reg-open-btn"
            onClick={onOpen}
            aria-label={msg('Open {item} in viewer', { item: itemLabel })}
          >
            {msg('Open')}
          </button>
        </span>
      </td>
      <td className="server-register-status-cell">
        <RegisterStatusCell
          entry={entry}
          itemLabel={itemLabel}
          statuses={statuses}
          offline={offline}
          olderServer={olderServer}
          state={cellStates[statusKey]}
          onSave={(statusId, options) => onCommit(entry, 'status', { kind: 'status', statusId }, options)}
          onDismissState={() => onDismissState(statusKey)}
          extraContent={statusExtra}
          rules={rules}
        />
      </td>
      {checkingCell}
      <td className="server-register-tick">
        <RegisterTickCell
          entry={entry}
          itemLabel={itemLabel}
          offline={offline}
          olderServer={olderServer}
          state={cellStates[tickKey]}
          onSave={(checked, options) => onCommit(entry, 'tick', { kind: 'tick', checked }, options)}
          onDismissState={() => onDismissState(tickKey)}
          rules={rules}
        />
      </td>
      <td className="server-register-doc" title={docName}>
        {docName}
      </td>
      <td className="server-register-short">{entry.revisionLabel}</td>
      <td className="server-register-short">{revRaised}</td>
      <td className="server-register-short">{entry.sheetNumber || msg('p. {page}', { page: entry.pageIndex + 1 })}</td>
      <td className="server-register-subject">
        <RegisterTextCell
          editorKey={subjectKey}
          entry={entry}
          value={entry.subject}
          multiline={false}
          canEdit={canEditMarkup}
          readOnlyReason={editMarkupReason}
          editLabel={msg('Edit subject for {item}', { item: itemLabel })}
          placeholder={msg('Add subject')}
          state={cellStates[subjectKey]}
          onEditStart={() => onEditStart(entry.markupId)}
          onEditEnd={() => onEditEnd(entry.markupId)}
          onRegisterActiveEditor={onRegisterActiveEditor}
          onSave={(value, options) => onCommit(entry, 'subject', { kind: 'subject', value }, options)}
          onDismissState={() => onDismissState(subjectKey)}
        />
      </td>
      <td className="server-register-comment">
        <RegisterTextCell
          editorKey={commentKey}
          entry={entry}
          value={body}
          multiline={true}
          canEdit={canEditMarkup}
          readOnlyReason={editMarkupReason}
          editLabel={msg('Edit comment for {item}', { item: itemLabel })}
          placeholder={msg('Add comment')}
          state={cellStates[commentKey]}
          onEditStart={() => onEditStart(entry.markupId)}
          onEditEnd={() => onEditEnd(entry.markupId)}
          onRegisterActiveEditor={onRegisterActiveEditor}
          onSave={(value, options) => onCommit(entry, 'comment', { kind: 'comment', value }, options)}
          onDismissState={() => onDismissState(commentKey)}
        />
        {entry.modifiedByName && (
          <div className="connect-muted">
            {msg('Edited by {name} · {time}', {
              name: entry.modifiedByName,
              time: new Date(entry.wordingModifiedAt ?? entry.modifiedAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }),
            })}
          </div>
        )}
      </td>
      <td className="server-register-short">{entry.authorName}</td>
      <td className="server-register-date">{shortDate(entry.createdAt)}</td>
      <td className="server-register-replies">
        <RegisterRepliesCell
          entry={entry}
          itemLabel={itemLabel}
          offline={offline}
          olderServer={olderServer}
          cellStates={cellStates}
          onEditStart={() => onEditStart(entry.markupId)}
          onEditEnd={() => onEditEnd(entry.markupId)}
          onRegisterActiveEditor={onRegisterActiveEditor}
          onCommit={(field, action, options) => onCommit(entry, field, action, options)}
          onDismissState={onDismissState}
        />
      </td>
      <td className="server-register-short">{entry.closedByName ?? ''}</td>
      <td className="server-register-date">{shortDate(entry.closedAt)}</td>
      <td className="server-register-short">{revChecked}</td>
    </tr>
  );
});
