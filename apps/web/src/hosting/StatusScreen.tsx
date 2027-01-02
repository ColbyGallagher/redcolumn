// What hosting is doing, with Start and Stop (plan 6.3). A failure has its own screen (Failed.tsx).
import { msg } from '@nb/i18n';
import { useEffect, useRef, type ReactNode } from 'react';
import type { DesktopHostState } from '../desktop/host';
import { canStop, statusKind } from './model';
import { NetworkPanel } from './NetworkPanel';
import { othersText } from './networkText';
import type { HostNetworkControls } from './useHostNetwork';

export function statusText(state: DesktopHostState): string {
  switch (statusKind(state)) {
    case 'hosting':
      // This app's own sign-in is not counted (the server leaves it out).
      return msg('Hosting. {count, plural, one {# other person is connected.} other {# other people are connected.}}', { count: state.people ?? 0 });
    case 'nobody':
      return othersText(state);
    case 'starting':
      return msg('Starting…');
    case 'recovering':
      return msg('Checking your data after an unexpected stop…');
    case 'retrying':
      return msg('Hosting stopped unexpectedly. Trying again…');
    case 'updating':
      return msg('Updating your data for this version of redcolumn…');
    case 'stopping':
      return msg('Stopping…');
    case 'stopped':
      return msg('Not hosting. Others can keep working on documents they have opened, and their changes will sync when you start again.');
  }
}

/** Why this app is not signed in to its own server. */
export function signedOutText(ownHost: DesktopHostState['ownHost']): string {
  switch (ownHost) {
    case 'address_in_use':
      return msg('This app is not signed in to it: Preferences › Servers already has another workspace at this computer’s address. Remove that one, then choose Sign this app in.');
    case 'not_allowed':
      return msg('This app is not signed in to it: your organisation does not allow this server.');
    default:
      return msg('This app is not signed in to it.');
  }
}

interface StatusProps {
  state: DesktopHostState;
  busy: boolean;
  controls: HostNetworkControls;
  onStart: () => void;
  onStop: () => void;
  onConnect: () => void;
  onAccounts: () => void;
  onProjectCreation: (value: 'everyone' | 'admins') => void;
  onClose: () => void;
  /** What needs the host's attention, at the top. */
  attention?: ReactNode;
  /** Its notice has the button that lets others connect. */
  allowAbove?: boolean;
  /** "Only this computer for now" was chosen, and others still cannot connect. */
  onlyHere?: boolean;
  /** The warning about backups, and Back up now. */
  backups?: ReactNode;
  children?: ReactNode;
  onRemove: () => void;
}

export function Status({ state, busy, controls, onStart, onStop, onConnect, onAccounts, onProjectCreation, onClose, attention, allowAbove, onlyHere, backups, children, onRemove }: StatusProps) {
  const signedOut = state.phase === 'running' && !!state.ownHost && state.ownHost !== 'connected' && state.ownHost !== 'connecting';
  return (
    <>
      {attention}
      <p role="status" className="host-now">
        {statusText(state)}
      </p>
      {state.phase === 'running' && state.ownHost === 'connecting' && <p role="status">{msg('Signing this app in to it…')}</p>}
      {signedOut && (
        <p>
          {signedOutText(state.ownHost)}{' '}
          <button type="button" className="btn small" disabled={busy} onClick={onConnect}>
            {msg('Sign this app in')}
          </button>
        </p>
      )}
      {(state.phase === 'running' || state.phase === 'backing-up') && (
        <div className="host-row">
          <button type="button" className="btn small" onClick={onAccounts}>
            {msg('Accounts…')}
          </button>
        </div>
      )}
      {backups}
      {onlyHere && <p className="host-hint">{msg('You chose to use only this computer for now, so others cannot connect.')}</p>}
      {(state.phase === 'running' || state.phase === 'backing-up' || controls.asking) && <NetworkPanel controls={controls} allowAbove={allowAbove} others={{ people: state.people ?? 0, elsewhere: !!state.elsewhere }} />}
      <p>{msg('Closing the last window keeps hosting going, with redcolumn in the notification area. Quitting redcolumn stops it.')}</p>
      {state.projectCreation && (
        <div className="host-choice">
          <label className="host-check">
            {/* Not `disabled` while busy: the focus would leave it. */}
            <input
              type="checkbox"
              checked={state.projectCreation === 'everyone'}
              aria-disabled={busy}
              aria-describedby={state.activeProjectCreation ? 'host-creation-effect host-creation-pending' : 'host-creation-effect'}
              onChange={(e) => {
                if (!busy) onProjectCreation(e.target.checked ? 'everyone' : 'admins');
              }}
            />
            <span>{msg('Let other people create projects on this server')}</span>
          </label>
          <p id="host-creation-effect" className="host-hint">
            {msg('When this is off, only you and other server admins can create projects. Everyone else works in the projects they are invited to.')}
          </p>
          {state.activeProjectCreation && (
            <p id="host-creation-pending" role="status" className="host-warning">
              {state.activeProjectCreation === 'everyone'
                ? msg('The running server still lets other people create projects. Stop hosting and start it again to apply your choice.')
                : msg('The running server still lets only you and other server admins create projects. Stop hosting and start it again to apply your choice.')}
            </p>
          )}
        </div>
      )}
      {children}
      {/* Apart from the buttons below, so that it is not taken for Stop hosting. */}
      <div className="host-remove">
        <p className="host-hint">{msg('To stop using this computer for hosting at all:')}</p>
        <button type="button" className="btn small" disabled={busy || state.phase === 'stopping'} onClick={onRemove}>
          {msg('Stop hosting on this computer…')}
        </button>
      </div>
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          {msg('Close')}
        </button>
        {canStop(state) ? (
          <button type="button" className="btn" disabled={busy} onClick={onStop}>
            {msg('Stop hosting')}
          </button>
        ) : (
          <button type="button" className="btn primary" disabled={busy || controls.asking || state.phase === 'stopping'} onClick={onStart}>
            {msg('Start hosting')}
          </button>
        )}
      </div>
    </>
  );
}

/** Asked before stopping: who is connected, and what happens to their work. */
export function ConfirmStop({ people, busy, onStop, onKeep }: { people: number; busy: boolean; onStop: () => void; onKeep: () => void }) {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => keep.current?.focus(), []);
  return (
    <div role="group" aria-labelledby="host-stop-question" aria-describedby="host-stop-effect">
      <p id="host-stop-question" className="host-now">
        {people
          ? msg('{count, plural, one {# other person is connected.} other {# other people are connected.}} Stop hosting?', { count: people })
          : msg('Nobody else is connected. Stop hosting?')}
      </p>
      <p id="host-stop-effect">{msg('Others can keep working on documents they have opened. Their changes are kept on their computers and sync when you start again.')}</p>
      <div className="actions">
        <button type="button" className="btn" ref={keep} onClick={onKeep}>
          {msg('Keep hosting')}
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={onStop}>
          {msg('Stop hosting')}
        </button>
      </div>
    </div>
  );
}
