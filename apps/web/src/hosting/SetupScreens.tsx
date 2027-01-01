import { msg } from '@nb/i18n';
import { useRef, useState, type ReactNode } from 'react';
import type { DesktopHostCheck, DesktopHostRefusal, DesktopHostState } from '../desktop/host';
import type { HostNext } from './ownServer';
import { signedOutText } from './StatusScreen';
import { formatBytes } from '../offline/storage';
import { MicrosoftTerms } from './microsoftTerms';
import { canBegin, detailErrors, downloadPercent, notEnoughSpace, PROGRESS_STEPS, progressStep, shownFreeBytes, type DetailError, type DetailField, type Details } from './model';

export function refusalText(refused: DesktopHostRefusal): string {
  switch (refused) {
    case 'synced_folder':
      return msg('The folder for hosted data is kept in step by a program such as OneDrive or Dropbox, which would damage the database. Hosting cannot be set up there.');
    case 'network_drive':
      return msg('The folder for hosted data is on a network drive, which would damage the database. Hosting cannot be set up there.');
    case 'linked_folder':
      return msg('The folder for hosted data is a link to another place. Hosting cannot be set up there.');
    case 'unsupported_path':
      return msg('The database program cannot work in folders with these names. This comes from the Windows user name, so hosting cannot run on this account.');
    case 'check_failed':
      return msg('redcolumn could not check the folder for hosted data. Close this window and open it again. If it happens again, ask for help.');
    case 'not_enough_space':
      return msg('There is not enough free space on this computer.');
    case 'busy':
      return msg('redcolumn is still busy with the last request. Wait a moment, then try again.');
    case 'already_set_up':
      return msg('This computer is already set up to host.');
    case 'invalid_input':
      return msg('One of your details was not accepted. Check them and try again.');
    case 'not_saved':
      return msg('That choice could not be saved, so nothing has changed. Try again.');
    case 'not_applied':
      return msg('The choice is saved, but hosting did not take it. Stop hosting and start it again to apply it.');
    default:
      return msg('That could not be done. Try again.');
  }
}

export function Intro({ check, agreed, onAgree, onContinue, onClose }: { check: DesktopHostCheck | null; agreed: boolean; onAgree: (agreed: boolean) => void; onContinue: () => void; onClose: () => void }) {
  return (
    <>
      <p>{msg('This computer will hold your team’s projects, while it is on and redcolumn is running.')}</p>
      <p>{msg('For now it works on this computer only. Letting others on your network connect, and backups, come in later updates.')}</p>
      <p>{msg('Whoever can use this computer can read everything hosted on it.')}</p>
      {check && (
        <ul className="host-facts">
          <li>{msg('Download: {size}', { size: formatBytes(check.downloadBytes) })}</li>
          <li>{msg('Free space needed: {size}', { size: formatBytes(check.requiredBytes) })}</li>
          {check.freeBytes !== null && <li>{msg('Free space now: {size}', { size: formatBytes(shownFreeBytes(check.freeBytes, check.requiredBytes)) })}</li>}
        </ul>
      )}
      {check?.blocked && (
        <p className="host-error" role="alert">
          {refusalText(check.blocked)}
        </p>
      )}
      {check && notEnoughSpace(check) && (
        <p className="host-error" role="alert">
          {msg('Free up some space, then open this window again.')}
        </p>
      )}
      <MicrosoftTerms agreed={agreed} onAgree={onAgree} />
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          {msg('Cancel')}
        </button>
        <button type="button" className="btn primary" disabled={!canBegin(check, agreed)} onClick={onContinue}>
          {msg('Continue')}
        </button>
      </div>
    </>
  );
}

export function errorText(error: DetailError): string {
  switch (error) {
    case 'missing':
      return msg('Fill this in.');
    case 'too_long':
      return msg('This is too long.');
    case 'characters':
      return msg('Remove tabs, line breaks and characters that do not show.');
    case 'email':
      return msg('Enter an email address, such as name@example.com.');
    case 'short':
      return msg('Use at least 8 characters.');
    case 'mismatch':
      return msg('The two passwords are not the same.');
  }
}

const FIELDS: DetailField[] = ['displayName', 'name', 'email', 'password', 'again'];

export function DetailsForm({ values, onChange, onBack, onSubmit }: { values: Details; onChange: (values: Details) => void; onBack: () => void; onSubmit: () => void }) {
  const [tried, setTried] = useState(false);
  const inputs = useRef<Partial<Record<DetailField, HTMLInputElement | null>>>({});
  const errors = tried ? detailErrors(values) : {};
  const field = (id: DetailField, label: string, type: string, autoComplete: string, hint?: ReactNode) => {
    const error = errors[id];
    const described = [error && `host-${id}-error`, hint && `host-${id}-hint`].filter(Boolean).join(' ');
    return (
      <div className="host-field">
        <label htmlFor={`host-${id}`}>{label}</label>
        <input
          id={`host-${id}`}
          ref={(el) => void (inputs.current[id] = el)}
          type={type}
          autoComplete={autoComplete}
          value={values[id]}
          aria-invalid={!!error}
          aria-describedby={described || undefined}
          onChange={(e) => onChange({ ...values, [id]: e.target.value })}
        />
        {hint && (
          <span id={`host-${id}-hint`} className="host-hint">
            {hint}
          </span>
        )}
        {error && (
          <span id={`host-${id}-error`} className="host-error">
            {errorText(error)}
          </span>
        )}
      </div>
    );
  };
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        const found = detailErrors(values);
        const first = FIELDS.find((f) => found[f]);
        if (first) inputs.current[first]?.focus();
        else onSubmit();
      }}
    >
      {field('displayName', msg('Name of this computer'), 'text', 'off', msg('Others see this name when you invite them.'))}
      {field('name', msg('Your name'), 'text', 'name')}
      {field('email', msg('Your email'), 'email', 'email')}
      {field('password', msg('Password'), 'password', 'new-password', msg('At least 8 characters. You will use it to sign in.'))}
      {field('again', msg('Password again'), 'password', 'new-password')}
      <div className="actions">
        <button type="button" className="btn" onClick={onBack}>
          {msg('Back')}
        </button>
        <button type="submit" className="btn primary">
          {msg('Set up hosting')}
        </button>
      </div>
    </form>
  );
}

function stepLabel(step: (typeof PROGRESS_STEPS)[number]): string {
  switch (step) {
    case 'program':
      return msg('Get the database program');
    case 'database':
      return msg('Set up the database');
    case 'account':
      return msg('Create your account');
    case 'start':
      return msg('Start hosting');
  }
}

export function Progress({ state, cancelling, onCancel, onClose }: { state: DesktopHostState; cancelling: boolean; onCancel: () => void; onClose: () => void }) {
  const current = progressStep(state);
  const percent = downloadPercent(state);
  const starting = current === PROGRESS_STEPS.length - 1;
  return (
    <>
      {/* Read out as each step begins; the percentage is not, which would never stop. */}
      <p role="status" className="host-now">
        {msg('Step {number} of {total}: {step}', { number: current + 1, total: PROGRESS_STEPS.length, step: stepLabel(PROGRESS_STEPS[current]!) })}
      </p>
      <ol className="host-steps">
        {PROGRESS_STEPS.map((step, index) => (
          <li key={step} className={index < current ? 'done' : index === current ? 'current' : undefined} aria-current={index === current ? 'step' : undefined}>
            <span>{stepLabel(step)}</span>
            {index < current && <span className="host-hint">{msg('Done')}</span>}
          </li>
        ))}
      </ol>
      {percent !== null && <progress className="host-progress" max={100} value={percent} aria-label={msg('Download')} />}
      <p>{msg('You can close this message, but keep redcolumn open. Setup carries on while it is.')}</p>
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          {msg('Close')}
        </button>
        {/* Once the server is starting, setup is finished and there is nothing to cancel. */}
        {!starting && (
          <button type="button" className="btn" disabled={cancelling} onClick={onCancel}>
            {cancelling ? msg('Cancelling…') : msg('Cancel setup')}
          </button>
        )}
      </div>
    </>
  );
}

/** Where signing this app in to its own server has got to. */
function ownHostText(ownHost: DesktopHostState['ownHost']): string {
  switch (ownHost) {
    case 'connected':
      return msg('It works on this computer only for now, and this app is signed in to it.');
    case 'connecting':
      return msg('It works on this computer only for now. Signing this app in to it…');
    case 'needs_sign_in':
    case 'failed':
      return msg('It works on this computer only for now. This app is not signed in to it yet.');
    case 'address_in_use':
    case 'not_allowed':
      return signedOutText(ownHost);
    default:
      return msg('It works on this computer only for now.');
  }
}

interface DoneProps {
  ownHost: DesktopHostState['ownHost'];
  /** False while no other computer could use an invitation. */
  reachable?: boolean;
  /** Goes to this computer's own server; absent where the app cannot. */
  onGo?: (next: HostNext) => void;
  onConnect: () => void;
  onClose: () => void;
}

export function Done({ ownHost, reachable, onGo, onConnect, onClose }: DoneProps) {
  const signedIn = ownHost === 'connected';
  return (
    <>
      <p>{msg('This computer is hosting.')}</p>
      <p role="status">{ownHostText(ownHost)}</p>
      <p className="host-warning">{msg('Backups are not set up. If this computer is lost or its disk fails, what is hosted on it is lost too.')}</p>
      <div className="actions">
        <button type="button" className={signedIn && onGo ? 'btn' : 'btn primary'} onClick={onClose}>
          {msg('Close')}
        </button>
        {ownHost === 'needs_sign_in' && onGo && (
          <button type="button" className="btn" onClick={() => onGo('sign-in')}>
            {msg('Sign in')}
          </button>
        )}
        {(ownHost === 'failed' || ownHost === 'address_in_use') && (
          <button type="button" className="btn" onClick={onConnect}>
            {msg('Sign this app in')}
          </button>
        )}
        {signedIn && onGo && (
          <>
            {reachable !== false && (
              <button type="button" className="btn" onClick={() => onGo('invite')}>
                {msg('Invite people')}
              </button>
            )}
            <button type="button" className="btn primary" onClick={() => onGo('create-project')}>
              {msg('Create a project')}
            </button>
          </>
        )}
      </div>
    </>
  );
}
