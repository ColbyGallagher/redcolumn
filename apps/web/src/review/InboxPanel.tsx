import { msg } from '@nb/i18n';
import type { InboxEntry } from '@nb/sync';
import { useState } from 'react';
import { inboxCopyText, inboxWords } from './inboxText';
import type { ReviewDocument } from './ReviewDocument';
import { canRetry, describeChange, describeRejection } from './syncText';
import './review.css';

/**
 * The changes the server did not save, for the person who made them. Each can be copied (as words
 * to keep or send on), made again as a new change, or discarded: nothing is dropped until they say so.
 */
export function InboxPanel({ doc, entries }: { doc: ReviewDocument; entries: readonly InboxEntry[] }) {
  const [copied, setCopied] = useState<ReadonlySet<string>>(new Set());

  const copy = async (entry: InboxEntry) => {
    try {
      await navigator.clipboard.writeText(inboxCopyText(entry));
      setCopied((before) => new Set(before).add(entry.id));
    } catch {
      doc.report(msg('The browser did not allow copying to the clipboard.'));
    }
  };

  const discard = (entry: InboxEntry) => {
    // What was written is gone with it: a person who has not copied it is asked first. A change with no words is
    // copied as its data, so it is asked about the same way.
    if (!copied.has(entry.id) && !confirm(msg('Discard this change? What it said cannot be brought back.'))) return;
    doc.sync.discardInbox(entry.id);
  };

  return (
    <ul className="sync-rejected" aria-label={msg('Changes that were not saved')}>
      {entries.map((entry) => {
        const said = inboxWords(entry);
        return (
          <li key={entry.id} className="sync-rejected-entry">
            <span className="sync-rejected-what">
              <strong>{describeChange(entry)}</strong> {describeRejection(entry.reason, entry)}
              {said.length > 0 && (
                <span className="sync-rejected-quote">
                  {said.map((line, i) => (
                    <span key={i}>{line}</span>
                  ))}
                </span>
              )}
              {!canRetry(entry) && <span className="sync-rejected-hint">{msg('To make it again, set it again on the markup.')}</span>}
            </span>
            <span className="sync-rejected-actions">
              <button type="button" className="btn small" onClick={() => void copy(entry)}>
                {copied.has(entry.id) ? msg('Copied') : msg('Copy')}
              </button>
              {canRetry(entry) && (
                <button
                  type="button"
                  className="btn small"
                  disabled={doc.readOnly}
                  title={msg('Make this change again, on what is there now')}
                  onClick={() => {
                    if (!doc.sync.retryInboxAsNew(entry.id)) doc.report(msg('That change can no longer be made.'));
                  }}
                >
                  {msg('Try again')}
                </button>
              )}
              {/* Signed out, whoever is here may not be the person whose changes these are. */}
              <button type="button" className="btn small" disabled={doc.sessionEnded} onClick={() => discard(entry)}>
                {msg('Discard')}
              </button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
