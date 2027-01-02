// The steps of setting hosting up or starting it, with each one marked as it is reached and finished.
import { msg } from '@nb/i18n';
import type { ReactNode } from 'react';
import type { DesktopHostRun, DesktopHostState } from '../desktop/host';
import { downloadPercent } from './model';

type Step = DesktopHostRun['steps'][number];

function stepLabel(id: Step['id'], kind: DesktopHostRun['kind'], recovering: boolean): string {
  switch (id) {
    case 'program':
      return msg('Get the database program');
    case 'database':
      return kind === 'setup' ? msg('Set up the database') : msg('Start the database');
    case 'check':
      return recovering ? msg('Check your data after an unexpected stop') : msg('Check your data');
    case 'update':
      return msg('Update your data for this version of redcolumn');
    case 'account':
      return msg('Create your account');
    case 'server':
      return kind === 'setup' ? msg('Start hosting') : msg('Start the server');
    case 'signin':
      return msg('Sign you in');
  }
}

/** What a mark says beside its step, so that it is not told by a colour or a line alone. */
function markText(mark: Step['mark']): string {
  switch (mark) {
    case 'done':
      return msg('done');
    case 'attention':
      return msg('needs your attention');
    case 'failed':
      return msg('failed');
    default:
      return '';
  }
}

const SIGNS: Partial<Record<Step['mark'], string>> = { done: '✓', attention: '!', failed: '✕' };

/** `more`: what is still to do after the run, shown as its last step, which waits for the person. */
export function StepList({ run, recovering, more }: { run: DesktopHostRun; recovering: boolean; more?: boolean }) {
  return (
    <ol className="host-steps">
      {run.steps.map((step) => (
        <li key={step.id} data-mark={step.mark} aria-current={step.mark === 'current' || step.mark === 'attention' ? 'step' : undefined}>
          {step.mark === 'current' ? (
            <span className="spinner" aria-hidden="true" />
          ) : (
            <span className="host-sign" aria-hidden="true">
              {SIGNS[step.mark]}
            </span>
          )}
          <span className="host-step">{stepLabel(step.id, run.kind, recovering)}</span>
          {markText(step.mark) && <span className={step.mark === 'done' ? 'host-sr' : 'host-hint'}>{markText(step.mark)}</span>}
        </li>
      ))}
      {more && (
        <li data-mark="more" aria-current="step">
          <span className="host-sign" aria-hidden="true">
            !
          </span>
          <span className="host-step">{msg('One more thing: let others connect')}</span>
          <span className="host-hint">{markText('attention')}</span>
        </li>
      )}
    </ol>
  );
}

/** The update step where no backup folder is set: what it needs, and the two ways on. */
export function UpdateStep({ busy, onChoose, onNotNow }: { busy: boolean; onChoose: () => void; onNotNow: () => void }) {
  return (
    <>
      <p>{msg('This version of redcolumn has to update your data, and makes a backup first. Choose where backups go.')}</p>
      <div className="actions">
        <button type="button" className="btn" disabled={busy} onClick={onNotNow}>
          {msg('Not now')}
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={onChoose}>
          {msg('Choose a backup folder…')}
        </button>
      </div>
    </>
  );
}

interface ProgressProps {
  state: DesktopHostState;
  cancelling: boolean;
  onCancel: () => void;
  onStop: () => void;
  onClose: () => void;
  /** Hosting runs and others cannot connect yet: the start is not shown as finished. */
  oneMore?: boolean;
  /** What the person has to do at the step that waits for them. It has buttons of its own. */
  children?: ReactNode;
}

export function Progress({ state, cancelling, onCancel, onStop, onClose, oneMore, children }: ProgressProps) {
  const { run, phase } = state;
  const recovering = state.step === 'recovering';
  const percent = downloadPercent(state);
  const at = run ? run.steps.findIndex((s) => s.mark !== 'done') : -1;
  const now = run && at >= 0 ? run.steps[at]! : null;
  // `not-set-up`: setup has been asked for and has not said anything yet.
  const settingUp = phase === 'not-set-up' || phase === 'downloading' || phase === 'setting-up';
  const working = settingUp || phase === 'starting' || phase === 'updating';
  return (
    <>
      {/* Read out as each step begins; the percentage is not, which would never stop. */}
      <p role="status" className="host-now">
        {oneMore
          ? msg('Hosting is running, with one more thing to do: let others connect.')
          : now
          ? msg('Step {number} of {total}: {step}', { number: at + 1, total: run!.steps.length, step: stepLabel(now.id, run!.kind, recovering) })
          : run
            ? msg('Hosting is ready')
            : // No steps are kept once they are all done, and only the sign-in is left to do.
              phase === 'running' || phase === 'backing-up'
              ? msg('This computer is hosting.')
              : msg('Starting…')}
      </p>
      {state.step === 'waiting' && <p role="status">{msg('Hosting stopped unexpectedly. Trying again…')}</p>}
      {run && (
        <>
          <progress className="host-progress" max={run.steps.length + (oneMore ? 1 : 0)} value={at < 0 ? run.steps.length : at} aria-label={msg('Progress')} />
          <StepList run={run} recovering={recovering} more={oneMore} />
        </>
      )}
      {percent !== null && (
        <div className="host-row">
          <progress className="host-progress" max={100} value={percent} aria-label={msg('Download')} />
          <span className="host-hint">{msg('Downloaded {percent}%', { percent })}</span>
        </div>
      )}
      {children}
      {working && <p>{msg('You can close this message, but keep redcolumn open. It carries on while it is.')}</p>}
      {/* Not beside a form: one row of buttons, the form's. */}
      {!(children && state.ownHost !== 'connecting') && <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          {msg('Close')}
        </button>
        {/* Once the server is starting, setup is finished and there is nothing to cancel. */}
        {settingUp && (
          <button type="button" className="btn" disabled={cancelling} onClick={onCancel}>
            {cancelling ? msg('Cancelling…') : msg('Cancel setup')}
          </button>
        )}
        {/* A start that hangs is stopped without a question: nobody can be connected to it. */}
        {(phase === 'starting' || phase === 'updating') && run?.kind !== 'setup' && (
          <button type="button" className="btn" disabled={cancelling} onClick={onStop}>
            {msg('Stop hosting')}
          </button>
        )}
      </div>}
    </>
  );
}
