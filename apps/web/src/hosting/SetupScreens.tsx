import { FormField } from '../connect/FormField';
import { msg } from '@nb/i18n';
import { useRef, useState, type ReactNode } from 'react';
import type { DesktopHostCheck, DesktopHostRefusal, DesktopHostState } from '../desktop/host';
import type { HostNext } from './ownServer';
import { signedOutText } from './StatusScreen';
import { formatBytes } from '../offline/storage';
import { MicrosoftTerms } from './microsoftTerms';
import { firewallText, removedText } from './removeText';
import { canBegin, detailErrors, notEnoughSpace, shownFreeBytes, type DetailError, type DetailField, type Details } from './model';
import { doneText } from './networkText';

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
    case 'wrong_name':
      return msg('That is not this computer’s name, so nothing has been deleted.');
    case 'not_removed':
      return msg('Hosting could not be removed. Wait a moment, then try again.');
    case 'not_taken_up':
      return msg('The data kept here could not be opened. It has not been changed. Try again.');
    case 'take_up_blocked':
      return msg('The hosting folder holds files that belong to no finished setup, so the kept data was not opened. Nothing was changed. Keep the folder as it is, and ask for help.');
    case 'recovery_key_unconfirmed':
      return msg('The only copy of a recovery key would be deleted, so nothing has been deleted. Close this window, open it again and try once more.');
    case 'startup_refused':
      return msg('Windows did not allow that change, so nothing has changed.');
    case 'not_applied':
      return msg('The choice is saved, but hosting did not take it. Stop hosting and start it again to apply it.');
    default:
      return msg('That could not be done. Try again.');
  }
}

export function Intro({ check, agreed, onAgree, onContinue, onRestore, onClose, removed, busy, onTakeUp }: { check: DesktopHostCheck | null; agreed: boolean; onAgree: (agreed: boolean) => void; onContinue: () => void; onRestore: () => void; onClose: () => void; removed: 'keep' | 'delete' | null; busy: boolean; onTakeUp: () => void }) {
  return (
    <>
      {removed && (
        <>
          <p role="status">{removedText(removed)}</p>
          <p className="host-hint">{firewallText()}</p>
        </>
      )}
      {check?.kept && (
        <div className="host-kept">
          <p>{msg('The data from when this computer hosted before as “{name}” is still here.', { name: check.kept.name ?? msg('A workspace with no name') })}</p>
          <button type="button" className="btn" disabled={busy} onClick={onTakeUp}>
            {msg('Host that data again')}
          </button>
          <p className="host-hint">{msg('Setting up anew, below, leaves that data as it is.')}</p>
        </div>
      )}
      <p>{msg('This computer will hold your team’s projects, while it is on and redcolumn is running.')}</p>
      <p>{msg('After setup you choose a folder for backups, then whether others on your network can connect. Until you allow that, only this computer can use it.')}</p>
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
        <button type="button" className="btn" disabled={!canBegin(check, agreed)} onClick={onRestore}>
          {msg('Restore from a backup')}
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
  const field = (id: DetailField, label: string, type: string, autoComplete: string, hint?: ReactNode) => (
    <FormField
      className="host-field"
      id={`host-${id}`}
      inputRef={(el) => void (inputs.current[id] = el)}
      label={label}
      type={type}
      autoComplete={autoComplete}
      value={values[id]}
      onChange={(value) => onChange({ ...values, [id]: value })}
      error={errors[id] && errorText(errors[id])}
      hint={hint}
    />
  );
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

/** Where signing this app in to its own server has got to. */
function ownHostText(ownHost: DesktopHostState['ownHost']): string {
  switch (ownHost) {
    case 'connected':
      return msg('This app is signed in to it.');
    case 'connecting':
      return msg('Signing this app in to it…');
    case 'address_in_use':
    case 'not_allowed':
      return signedOutText(ownHost);
    case undefined:
      return '';
    default:
      return msg('This app is not signed in to it yet.');
  }
}

interface DoneProps {
  /** Windows would not say how its firewall stands: said, and invitations are still offered. */
  unsure?: boolean;
  ownHost: DesktopHostState['ownHost'];
  /** False while no other computer could use an invitation. */
  reachable?: boolean;
  /** Windows may be keeping others out, so an invitation would not work either. */
  shut?: boolean;
  /** Goes to this computer's own server; absent where the app cannot. */
  onGo?: (next: HostNext) => void;
  onConnect: () => void;
  onClose: () => void;
  /** Whether backups are set up, or the warning that they are not. */
  backups?: ReactNode;
}

export function Done({ ownHost, reachable, shut, unsure, onGo, onConnect, onClose, backups }: DoneProps) {
  const signedIn = ownHost === 'connected';
  return (
    <>
      <p>{msg('This computer is hosting.')}</p>
      <p>{doneText({ reachable, shut: shut || unsure })}</p>
      <p role="status">{ownHostText(ownHost)}</p>
      {backups}
      <div className="actions">
        <button type="button" className={signedIn && onGo ? 'btn' : 'btn primary'} onClick={onClose}>
          {msg('Close')}
        </button>
        {ownHost && ownHost !== 'connected' && ownHost !== 'connecting' && ownHost !== 'not_allowed' && (
          <button type="button" className="btn" onClick={onConnect}>
            {msg('Sign this app in')}
          </button>
        )}
        {signedIn && onGo && (
          <>
            {reachable !== false && !shut && (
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
