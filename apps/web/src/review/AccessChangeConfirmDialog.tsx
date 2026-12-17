import { msg } from '@nb/i18n';
import { createPortal } from 'react-dom';
import { Dialog } from '../components/sessions/SessionDialogs';
import {
  formatDraftVisibilityWidened,
  formatGainSummary,
  formatLossSummary,
  type AccessChangePreview,
} from './accessPreview';
import './review.css';

export interface AccessChangeConfirmDialogProps {
  preview: AccessChangePreview;
  title?: string;
  confirmLabel?: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Confirmation modal listing who gains and loses access before applying a membership,
 * side, or process change.
 */
export function AccessChangeConfirmDialog({
  preview,
  title,
  confirmLabel,
  busy = false,
  onConfirm,
  onCancel,
}: AccessChangeConfirmDialogProps) {
  const widenedDrafts = preview.draftVisibilityWidenedLanes ?? [];
  const hasGains = preview.gains.length > 0 || widenedDrafts.length > 0;
  const hasLosses = preview.losses.length > 0;

  return createPortal(
    <Dialog title={title ?? msg('Confirm access changes')} className="access-confirm-dialog" onClose={busy ? () => {} : onCancel}>
      <div className="access-confirm-body">
        <p className="connect-muted">{msg('Review who gains and loses access before applying this change.')}</p>

        {hasGains && (
          <section className="access-confirm-section" aria-label={msg('Who gains access')}>
            <h4>{msg('Who gains access')}</h4>
            <ul className="access-confirm-list">
              {preview.gains.map((gain, i) => (
                <li key={`gain-${gain.userId ?? gain.partyId ?? gain.groupId ?? ''}-${gain.laneId}-${gain.reason}-${i}`}>
                  {formatGainSummary(gain)}
                </li>
              ))}
              {widenedDrafts.map((lane) => (
                <li key={`draft-${lane.laneId}`}>{formatDraftVisibilityWidened(lane.laneName)}</li>
              ))}
            </ul>
          </section>
        )}

        {hasLosses && (
          <section className="access-confirm-section" aria-label={msg('Who loses access')}>
            <h4>{msg('Who loses access')}</h4>
            <ul className="access-confirm-list">
              {preview.losses.map((loss, i) => (
                <li key={`loss-${loss.userId ?? loss.partyId ?? loss.groupId ?? ''}-${loss.laneId}-${loss.reason}-${i}`}>
                  {formatLossSummary(loss)}
                </li>
              ))}
            </ul>
          </section>
        )}

        <div className="access-confirm-actions">
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>
            {msg('Cancel')}
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={onConfirm}>
            {busy ? msg('Applying…') : (confirmLabel ?? msg('Confirm changes'))}
          </button>
        </div>
      </div>
    </Dialog>,
    document.body,
  );
}
