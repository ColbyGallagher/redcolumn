import { msg } from '@nb/i18n';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { diffAgainst, restoreCheckpoint, type Checkpoint, type CheckpointBy } from '../../chat/checkpoints';
import type { ChatDocument } from '../../chat/host';
import { checkpointNow, checkpointStore } from '../../chat/useAutoCheckpoints';

interface Props {
  /** The document on screen, or null. */
  doc: ChatDocument | null;
  /** Re-renders when markups change, so the differences stay current. */
  subscribe: (listener: () => void) => () => void;
  onRestored: (text: string) => void;
}

const byText = (by: CheckpointBy) => {
  switch (by) {
    case 'you':
      return msg('Your edits');
    case 'assistant':
      return msg('Assistant');
    case 'restore':
      return msg('Before a restore');
    case 'open':
      return msg('Opened');
  }
};

function when(at: number, now: number): string {
  const s = Math.round((now - at) / 1000);
  if (s < 45) return msg('just now');
  if (s < 3600) return msg('{count, plural, one {# minute ago} other {# minutes ago}}', { count: Math.max(1, Math.round(s / 60)) });
  const d = new Date(at);
  return d.toDateString() === new Date(now).toDateString() ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/**
 * The document's checkpoints: snapshots of its markups taken automatically as anyone edits (and
 * at the end of every assistant message), newest first. Restoring one is a single Undo step.
 */
export function CheckpointsView({ doc, subscribe, onRestored }: Props) {
  const [list, setList] = useState<Checkpoint[] | null>(null);
  const version = useSyncExternalStore(subscribe, () => (doc ? doc.store.all() : null));
  const key = doc?.key ?? null;
  useEffect(() => {
    if (!key) return;
    let live = true;
    const load = () => void checkpointStore().list(key).then((l) => live && setList(l));
    load();
    const off = checkpointStore().onChange((k) => k === key && load());
    return () => {
      live = false;
      off();
    };
  }, [key]);
  if (!doc) return <p className="chat-empty-note">{msg('Open a document to see its checkpoints.')}</p>;
  const current = version ?? [];
  const now = Date.now();
  return (
    <div className="chat-checkpoints">
      <div className="chat-checkpoints-head">
        <p>{msg('Snapshots of the markups on {name}, taken as you and the assistant edit. Restoring one can be undone.', { name: doc.name })}</p>
        <button type="button" className="chat-pill" onClick={() => void checkpointNow(doc.key, doc.store.all(), 'you', msg('Saved by hand'))}>
          {msg('Take Checkpoint')}
        </button>
      </div>
      {list && !list.length && <p className="chat-empty-note">{msg('No checkpoints yet.')}</p>}
      <ol className="chat-checkpoint-list" aria-label={msg('Checkpoints')}>
        {(list ?? []).map((c, i) => {
          const diff = diffAgainst(c.markups, current);
          const same = !diff.added && !diff.removed && !diff.changed;
          return (
            <li key={c.id} className={`chat-checkpoint ${c.by}`}>
              <span className="chat-checkpoint-dot" aria-hidden="true" />
              <div className="chat-checkpoint-main">
                <div className="chat-checkpoint-title">
                  <span className="chat-checkpoint-by">{byText(c.by)}</span>
                  <span className="chat-checkpoint-when">{when(c.at, now)}</span>
                </div>
                {c.label && <div className="chat-checkpoint-label">{c.label}</div>}
                <div className="chat-checkpoint-meta">
                  <span>{msg('{count, plural, one {# markup} other {# markups}}', { count: c.count })}</span>
                  {same ? (
                    <span className="chat-diff same">{i === 0 ? msg('Current') : msg('Same as now')}</span>
                  ) : (
                    <span className="chat-diff" title={msg('What restoring would do')}>
                      {diff.added > 0 && <span className="add">{msg('+{count} back', { count: diff.added })}</span>}
                      {diff.removed > 0 && <span className="del">{msg('−{count} removed', { count: diff.removed })}</span>}
                      {diff.changed > 0 && <span className="chg">{msg('{count} changed', { count: diff.changed })}</span>}
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="chat-pill"
                disabled={same || doc.store.readOnly}
                onClick={async () => {
                  await checkpointNow(doc.key, doc.store.all(), 'restore', msg('Before restoring the checkpoint of {time}', { time: when(c.at, Date.now()) }));
                  const done = restoreCheckpoint(doc.store, c);
                  onRestored(msg('Restored the checkpoint: {added} back, {removed} removed, {changed} changed. Edit › Undo takes it back.', { added: done.added, removed: done.removed, changed: done.changed }));
                }}
              >
                {msg('Restore')}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
