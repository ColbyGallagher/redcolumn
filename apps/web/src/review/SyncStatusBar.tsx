import { msg } from '@nb/i18n';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useOnline } from '../offline/network';
import type { FetchLike } from './documentsApi';
import { HistoryPanel } from './HistoryPanel';
import { InboxPanel } from './InboxPanel';
import type { ReviewDocument } from './ReviewDocument';
import { syncSummary } from './syncText';
import { serverWorkspace } from './serverWorkspace';
import { useUnreachableText } from './useUnreachableText';
import './review.css';

export interface SyncStatusBarProps {
  doc: ReviewDocument;
  /** The page in front, shared with others who have the document open. */
  pageIndex: number;
  /** The one markup selected, whose history can be shown alone. */
  selectedMarkupId?: string | null;
  /** Authenticated server fetch for History requests in desktop mode. */
  fetchImpl?: FetchLike;
  /** Exports the open server document as an annotated PDF with projected markups. */
  onExportAnnotatedPdf?: () => Promise<void> | void;
}

/** Whether changes are saved on the server, who else is here, and anything that was not saved. */
export function SyncStatusBar({ doc, pageIndex, selectedMarkupId = null, fetchImpl, onExportAnnotatedPdf }: SyncStatusBarProps) {
  useSyncExternalStore(
    (listener) => doc.subscribeStatus(listener),
    () => doc.statusVersion,
  );
  const online = useOnline();
  const [showRejected, setShowRejected] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  useEffect(() => doc.setViewedPage(pageIndex), [doc, pageIndex]);

  const { connection, pendingCount, inbox } = doc.sync;
  // A change refused is shown as it arrives, so it is not missed.
  const [seenInbox, setSeenInbox] = useState(inbox.length);
  if (inbox.length !== seenInbox) {
    setSeenInbox(inbox.length);
    if (inbox.length > seenInbox) setShowRejected(true);
  }
  const summary = syncSummary(connection, pendingCount, doc.sessionEnded);
  const offline = connection === 'disconnected' && !doc.sessionEnded;
  const unreachable = useUnreachableText(serverWorkspace, doc.info.projectId);

  return (
    <div className="sync-status" data-sync-state={summary.state}>
      <div className="sync-status-row">
        <span className="sync-status-main" role="status">
          <span className="sync-dot" aria-hidden="true" />
          {summary.text}
        </span>
        {offline && (
          <button type="button" className="btn small" onClick={() => doc.retryNow()}>
            {msg('Reconnect')}
          </button>
        )}
        {connection === 'update_required' && !doc.sessionEnded && (
          <button type="button" className="btn small" onClick={() => window.location.reload()}>
            {msg('Reload')}
          </button>
        )}
        <button type="button" className="btn small sync-history-toggle" aria-expanded={showHistory} onClick={() => setShowHistory((v) => !v)}>
          {msg('History')}
        </button>
        {onExportAnnotatedPdf && (
          <button
            type="button"
            className="btn small"
            disabled={exportingPdf}
            title={msg('Export PDF with markups')}
            onClick={() => {
              setExportingPdf(true);
              void Promise.resolve(onExportAnnotatedPdf()).finally(() => setExportingPdf(false));
            }}
          >
            {exportingPdf ? msg('Exporting…') : msg('Export PDF')}
          </button>
        )}
        {inbox.length > 0 && (
          <button type="button" className="btn small sync-rejected-toggle" aria-expanded={showRejected} onClick={() => setShowRejected((v) => !v)}>
            {msg('{count, plural, one {# change not saved} other {# changes not saved}}', { count: inbox.length })}
          </button>
        )}
      </div>
      {doc.others.length > 0 && (
        <ul className="sync-presence" aria-label={msg('Also viewing this document')}>
          {doc.others.map((user) => (
            <li key={user.connectionId}>
              {user.pageIndex === null ? user.name : msg('{name} · page {page}', { name: user.name, page: user.pageIndex + 1 })}
            </li>
          ))}
        </ul>
      )}
      {/* With no network at all it is not the server's doing. */}
      {offline && online && <p className="sync-copy-note">{unreachable}</p>}
      {offline && doc.openedFromCopySavedAt !== null && (
        <p className="sync-copy-note">
          {msg('Opened from the copy saved on this device. Changes are kept here and sent when the server can be reached.')}
        </p>
      )}
      {showRejected && inbox.length > 0 && <InboxPanel doc={doc} entries={inbox} />}
      {showHistory && <HistoryPanel doc={doc} markupId={selectedMarkupId} fetchImpl={fetchImpl} />}
      {doc.problem && (
        <div className="sync-problem" role="alert">
          <span>{doc.problem}</span>
          <button type="button" className="btn small" onClick={() => doc.dismissProblem()}>
            {msg('Dismiss')}
          </button>
        </div>
      )}
    </div>
  );
}
