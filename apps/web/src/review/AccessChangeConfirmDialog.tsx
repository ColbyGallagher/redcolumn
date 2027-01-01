import { msg } from '@nb/i18n';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '../components/sessions/SessionDialogs';
import {
  formatDraftVisibilityWidened,
  formatGainSummary,
  formatLossSummary,
  type AccessChangePreview,
  type CheckerStep,
} from './accessPreview';
import './review.css';

export interface AccessChangeConfirmDialogProps {
  preview: AccessChangePreview;
  title?: string;
  confirmLabel?: string;
  busy?: boolean;
  /** False for a project that is shown no sides. */
  sides?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function CheckerStepList({ heading, steps, children }: { heading: string; steps?: readonly CheckerStep[]; children?: ReactNode }) {
  if (!steps?.length) return null;
  return (
    <section className="access-confirm-section" aria-label={heading}>
      <h4>{heading}</h4>
      <ul className="access-confirm-list">
        {steps.map((step) => (
          <li key={step.gateId}>{msg('{step} ({session})', { step: step.name, session: step.scopeName })}</li>
        ))}
      </ul>
      {children}
    </section>
  );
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
  sides = true,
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
                  {formatGainSummary(gain, sides)}
                </li>
              ))}
              {widenedDrafts.map((lane) => (
                <li key={`draft-${lane.laneId}`}>{formatDraftVisibilityWidened(lane.laneName, sides)}</li>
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
                  {formatLossSummary(loss, sides)}
                </li>
              ))}
            </ul>
          </section>
        )}

        <CheckerStepList heading={msg('They are a named checker on')} steps={preview.checkerSteps} />
        <CheckerStepList heading={msg('Steps left with no checker')} steps={preview.stepsLeftUnchecked}>
          <p className="connect-muted">{msg('Nothing gets past these checks until a checker is named in the process settings.')}</p>
        </CheckerStepList>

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
