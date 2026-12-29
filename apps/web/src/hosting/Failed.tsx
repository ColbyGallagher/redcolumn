import { msg } from '@nb/i18n';
import type { DesktopHostState } from '../desktop/host';
import { failureReason } from './failures';

export function Failed({ failure, busy, onRetry, onOpenLogs, onClose }: { failure: NonNullable<DesktopHostState['failure']>; busy: boolean; onRetry: () => void; onOpenLogs: () => void; onClose: () => void }) {
  return (
    <>
      <p className="host-error" role="alert">
        {failureReason(failure.code)}
      </p>
      <details className="host-details">
        <summary>{msg('Details')}</summary>
        <p>{msg('Code for support: {code}', { code: failure.code })}</p>
      </details>
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          {msg('Close')}
        </button>
        <button type="button" className="btn" onClick={onOpenLogs}>
          {msg('Open logs')}
        </button>
        {failure.canRetry && (
          <button type="button" className="btn primary" disabled={busy} onClick={onRetry}>
            {msg('Try again')}
          </button>
        )}
      </div>
    </>
  );
}
