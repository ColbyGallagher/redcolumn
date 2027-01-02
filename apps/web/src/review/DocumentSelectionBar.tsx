import { msg } from '@nb/i18n';
import type { ReactNode } from 'react';
import type { ExportResult } from './documentExport';

/** What can be done with the documents that are ticked. */
export function DocumentSelectionBar({
  count,
  offline,
  exporting,
  onOpen,
  sideBySide,
  onExport,
  onClear,
  more,
}: {
  count: number;
  offline: boolean;
  exporting: boolean;
  onOpen: () => void;
  /** With two ticked: opens them beside each other, or says why they cannot be. */
  sideBySide?: { run: () => void; busy: boolean; refused: string | null };
  onExport: () => void;
  onClear: () => void;
  /** Further actions, from whoever shows the panel. */
  more?: ReactNode;
}) {
  return (
    <div className="documents-selection" role="group" aria-label={msg('Selected documents')}>
      <span role="status">{msg('{count, plural, one {# document selected} other {# documents selected}}', { count })}</span>
      <button type="button" className="btn documents-btn" onClick={onOpen}>
        {msg('Open selected')}
      </button>
      {sideBySide && (
        <>
          <button
            type="button"
            className="btn documents-btn"
            disabled={sideBySide.busy || sideBySide.refused !== null}
            aria-describedby={sideBySide.refused === null ? undefined : 'documents-side-by-side-refused'}
            onClick={sideBySide.run}
          >
            {msg('Open side by side')}
          </button>
          {sideBySide.refused !== null && (
            <span id="documents-side-by-side-refused" className="connect-muted">
              {sideBySide.refused}
            </span>
          )}
        </>
      )}
      <button type="button" className="btn documents-btn" disabled={offline || exporting} title={msg('Export PDF with markups')} onClick={onExport}>
        {msg('Export PDFs')}
      </button>
      {more}
      <button type="button" className="btn documents-btn" onClick={onClear}>
        {msg('Clear selection')}
      </button>
    </div>
  );
}

function stateText(result: ExportResult): string {
  switch (result.state) {
    case 'waiting':
      return msg('Waiting');
    case 'exporting':
      return msg('Exporting…');
    case 'done':
      return msg('Exported');
    case 'sent':
      return msg('Sent to your downloads');
    case 'cancelled':
      return msg('Not exported');
    case 'failed':
      return msg('Failed: {reason}', { reason: result.error ?? '' });
  }
}

/** How the export of several PDFs is going, file by file. */
export function DocumentExportList({ results, onCancel, onDismiss }: { results: ExportResult[]; onCancel: () => void; onDismiss: () => void }) {
  const finished = results.filter((r) => r.state !== 'waiting' && r.state !== 'exporting').length;
  const done = results.filter((r) => r.state === 'done' || r.state === 'sent').length;
  const sent = results.some((r) => r.state === 'sent');
  const running = finished < results.length;
  return (
    <section className="documents-job" aria-label={msg('Export of PDFs')}>
      <div className="documents-job-head">
        <span role="status">
          {sent ? msg('{done} of {total} sent to your downloads', { done, total: results.length }) : msg('{done} of {total} exported', { done, total: results.length })}
        </span>
        <button type="button" className="btn documents-btn" onClick={running ? onCancel : onDismiss}>
          {running ? msg('Cancel') : msg('Dismiss')}
        </button>
      </div>
      {running && <progress max={results.length} value={finished} />}
      <ul>
        {results.map((result) => (
          <li key={result.id} className={result.state === 'failed' ? 'is-failed' : undefined}>
            <span className="rc-name">{result.name}</span>
            <span>{stateText(result)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
