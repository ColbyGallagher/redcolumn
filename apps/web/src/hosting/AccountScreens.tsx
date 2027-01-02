// The accounts of this computer's own server, in the hosting window: signing this app in, resetting a
// password and making an admin account. A password typed here goes to the main process and is dropped.
import { FormField } from '../connect/FormField';
import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { DesktopHostAccount, DesktopHostAccountInput, DesktopHostAccounts, DesktopHostAccountsRefusal, DesktopHostBridge, DesktopHostState } from '../desktop/host';
import { createErrors, newPasswordErrors, type DetailError } from './model';
import { errorText } from './SetupScreens';
import { signedOutText } from './StatusScreen';

/** Why signing in did not work; `null` where nothing was wrong. */
export function signInText(ownHost: DesktopHostState['ownHost']): string | null {
  switch (ownHost) {
    case 'wrong_password':
      return msg('That email and password were not accepted.');
    case 'locked':
      return msg('This account is locked after too many wrong passwords. Wait a while, or reset its password.');
    case 'disabled':
      return msg('This account has been turned off, so it cannot be used to sign in. Use another account, or create a new one.');
    case 'provider':
      return msg('This account signs in through another provider and has no password here. Use another account, or create a new one.');
    case 'too_many':
      return msg('Too many tries. Wait a few minutes, then try again.');
    case 'email_used':
      return msg('That address already has an account. Sign in with it, or reset its password.');
    case 'wrong_code':
      return msg('That code was not accepted.');
    case 'failed':
      return msg('Signing in did not work. Try again.');
    default:
      return null;
  }
}

function accountsText(code: DesktopHostAccountsRefusal): string {
  switch (code) {
    case 'busy':
      return msg('redcolumn is still busy with the last request. Wait a moment, then try again.');
    case 'not_running':
      return msg('Hosting has to be running for this. Start it, then try again.');
    case 'account_disabled':
      return msg('This account has been turned off, so its password was not changed.');
    case 'account_provider':
      return msg('This account signs in through another provider, so it has no password to reset.');
    case 'no_account':
      return msg('That account is no longer there.');
    case 'invalid_input':
      return msg('One of your details was not accepted. Check them and try again.');
    case 'failed':
      return msg('That could not be done. Try again.');
  }
}

function Field({ id, label, type, autoComplete, value, onChange, error, hint }: { id: string; label: string; type: string; autoComplete: string; value: string; onChange: (value: string) => void; error?: DetailError | 'missing'; hint?: string }) {
  return <FormField className="host-field" id={id} label={label} type={type} autoComplete={autoComplete} value={value} onChange={onChange} error={error && errorText(error)} hint={hint} />;
}

const submitting = (work: () => void) => (e: FormEvent) => {
  e.preventDefault();
  work();
};

/** What was typed, apart from passwords: the dialog's, so that it outlasts this form. */
export interface Kept {
  name: string;
  email: string;
}

interface AccountFormProps {
  kept: Kept;
  /** The window's own title already says whose account this is. */
  titled?: boolean;
  /** Why the last try did not work. */
  problem: string | null;
  onSignIn: (account: DesktopHostAccountInput) => void;
  /** Creating one, where the person asks for that. */
  onCreate: (account: DesktopHostAccountInput) => void;
  onForgot: () => void;
  /** Leaves without signing in. */
  onBack: () => void;
  backLabel: string;
}

/** "Your account on this computer": the sign-in form, and the form for a new account. */
export function AccountForm({ kept, titled, problem, onSignIn, onCreate, onForgot, onBack, backLabel }: AccountFormProps) {
  const [creating, setCreating] = useState(false);
  const [values, setValues] = useState({ name: kept.name, email: kept.email, password: '', again: '' });
  const [tried, setTried] = useState(false);
  const set = (field: keyof typeof values) => (value: string) => {
    if (field === 'name' || field === 'email') kept[field] = value;
    setValues((v) => ({ ...v, [field]: value }));
  };
  const errors = !tried ? {} : creating ? createErrors(values) : { email: values.email.trim() ? undefined : ('missing' as const), password: values.password ? undefined : ('missing' as const), name: undefined, again: undefined };
  const forget = () => setValues((v) => ({ ...v, password: '', again: '' }));

  const send = () => {
    setTried(true);
    const { name, email, password } = values;
    if (creating) {
      if (Object.keys(createErrors(values)).length) return;
      onCreate({ name: name.trim(), email: email.trim(), password });
    } else {
      if (!email.trim() || !password) return;
      onSignIn({ email: email.trim(), password });
    }
    // The password is not kept once it has been sent.
    forget();
    setTried(false);
  };
  const change = (to: boolean) => {
    setCreating(to);
    setTried(false);
    forget();
  };

  return (
    <form noValidate onSubmit={submitting(send)} aria-labelledby="host-account-title">
      {/* Still names the form where it is not shown. */}
      <h4 id="host-account-title" className={titled && !creating ? 'host-sr' : undefined}>{creating ? msg('Create a new account') : msg('Your account on this computer')}</h4>
      {creating && <p>{msg('The new account is an admin of this server. It does not become a member of existing projects by itself.')}</p>}
      {problem && (
        <p className="host-error" role="alert">
          {problem}
        </p>
      )}
      {creating && <Field id="host-account-name" label={msg('Your name')} type="text" autoComplete="name" value={values.name} onChange={set('name')} error={errors.name} />}
      <Field id="host-account-email" label={msg('Your email')} type="email" autoComplete="username" value={values.email} onChange={set('email')} error={errors.email} />
      <Field id="host-account-password" label={msg('Password')} type="password" autoComplete={creating ? 'new-password' : 'current-password'} value={values.password} onChange={set('password')} error={errors.password} hint={creating ? msg('At least 8 characters. You will use it to sign in.') : undefined} />
      {creating && <Field id="host-account-again" label={msg('Password again')} type="password" autoComplete="new-password" value={values.again} onChange={set('again')} error={errors.again} />}
      {!creating && (
        <div className="host-row">
          <button type="button" className="btn small" onClick={onForgot}>
            {msg('Forgot your password?')}
          </button>
          <button type="button" className="btn small" onClick={() => change(true)}>
            {msg('Create a new account')}
          </button>
        </div>
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={creating ? () => change(false) : onBack}>
          {creating ? msg('Back') : backLabel}
        </button>
        <button type="submit" className="btn primary">
          {creating ? msg('Create account') : msg('Continue')}
        </button>
      </div>
    </form>
  );
}

export function CodeForm({ problem, onCode, onBack, backLabel }: { problem: string | null; onCode: (code: string) => void; onBack: () => void; backLabel: string }) {
  const [code, setCode] = useState('');
  return (
    <form
      noValidate
      aria-labelledby="host-code-title"
      onSubmit={submitting(() => {
        if (!code.trim()) return;
        onCode(code.trim());
        setCode('');
      })}
    >
      <h4 id="host-code-title">{msg('Two-factor code')}</h4>
      <p>{msg('Two-factor authentication is on for this account.')}</p>
      {problem && (
        <p className="host-error" role="alert">
          {problem}
        </p>
      )}
      <Field id="host-account-code" label={msg('Code from your authenticator app, or a recovery code')} type="text" autoComplete="one-time-code" value={code} onChange={setCode} />
      <div className="actions">
        <button type="button" className="btn" onClick={onBack}>
          {backLabel}
        </button>
        <button type="submit" className="btn primary">
          {msg('Continue')}
        </button>
      </div>
    </form>
  );
}

function accountNotes(account: DesktopHostAccount): string {
  return [account.admin && msg('Admin'), account.twoFactor && msg('Two-factor on'), account.locked && msg('Locked'), account.disabled && msg('Turned off'), account.provider && msg('Signs in through another provider')]
    .filter(Boolean)
    .join(' · ');
}

interface AccountsProps {
  bridge: DesktopHostBridge;
  /** This app signs in with the password it sets. */
  signIn: boolean;
  /** Where a password was changed. */
  onReset?: () => void;
  onBack: () => void;
  children?: ReactNode;
}

/** The accounts, and setting a new password for one of them. */
export function Accounts({ bridge, signIn, onReset, onBack, children }: AccountsProps) {
  const [found, setFound] = useState<DesktopHostAccounts | null>(null);
  const [chosen, setChosen] = useState<DesktopHostAccount | null>(null);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [tried, setTried] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [changed, setChanged] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  const look = useCallback(() => void bridge.accounts().then(setFound, () => setFound({ ok: false, code: 'failed' })), [bridge]);
  useEffect(() => look(), [look]);
  useEffect(() => heading.current?.focus(), [chosen]);

  const choose = (account: DesktopHostAccount | null) => {
    setChosen(account);
    setPassword('');
    setAgain('');
    setTried(false);
    setProblem(null);
  };
  const errors = tried ? newPasswordErrors(password, again) : {};

  const reset = async () => {
    setTried(true);
    if (!chosen || busy || Object.keys(newPasswordErrors(password, again)).length) return;
    setBusy(true);
    setProblem(null);
    const answer = await bridge.resetPassword({ email: chosen.email, password, ...(signIn && { signIn }) }).catch(() => ({ ok: false, code: 'failed' }) as const);
    setBusy(false);
    setPassword('');
    setAgain('');
    setTried(false);
    if (!answer.ok) return setProblem(accountsText(answer.code));
    setChanged(chosen.email);
    setChosen(null);
    look();
    onReset?.();
  };

  if (chosen) {
    return (
      <form noValidate aria-labelledby="host-reset-title" onSubmit={submitting(() => void reset())}>
        <h4 id="host-reset-title" ref={heading} tabIndex={-1}>
          {msg('Reset the password for {email}', { email: chosen.email })}
        </h4>
        <p>{msg('This signs that account out on every computer.')}</p>
        {chosen.twoFactor && <p>{msg('Two-factor authentication stays on, so its code is still asked for.')}</p>}
        {problem && (
          <p className="host-error" role="alert">
            {problem}
          </p>
        )}
        <Field id="host-reset-password" label={msg('New password')} type="password" autoComplete="new-password" value={password} onChange={setPassword} error={errors.password} hint={msg('At least 8 characters.')} />
        <Field id="host-reset-again" label={msg('New password again')} type="password" autoComplete="new-password" value={again} onChange={setAgain} error={errors.again} />
        <div className="actions">
          <button type="button" className="btn" onClick={() => choose(null)}>
            {msg('Back')}
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            {msg('Reset password')}
          </button>
        </div>
      </form>
    );
  }
  return (
    <div role="group" aria-labelledby="host-accounts-title">
      <h4 id="host-accounts-title" ref={heading} tabIndex={-1}>
        {signIn ? msg('Choose the account to reset') : msg('Accounts on this server')}
      </h4>
      {changed && <p role="status">{msg('The password for {email} was changed.', { email: changed })}</p>}
      {!found && <p role="status">{msg('Loading…')}</p>}
      {found && !found.ok && (
        <p className="host-error" role="alert">
          {accountsText(found.code)}
        </p>
      )}
      {found?.ok && (
        <ul className="host-list host-accounts">
          {found.accounts.map((account) => (
            <li key={account.email}>
              <span>{account.name}</span>
              <span className="host-hint">{account.email}</span>
              {accountNotes(account) && <span className="host-hint">{accountNotes(account)}</span>}
              {account.disabled || account.provider ? (
                <span className="host-hint">{accountsText(account.disabled ? 'account_disabled' : 'account_provider')}</span>
              ) : (
                <button type="button" className="btn small" aria-label={msg('Reset password for {email}', { email: account.email })} onClick={() => choose(account)}>
                  {msg('Reset password…')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {found?.ok && found.count > found.accounts.length && <p className="host-hint">{msg('Only the first {count} accounts are listed.', { count: found.accounts.length })}</p>}
      {children}
      <div className="actions">
        <button type="button" className="btn" onClick={onBack}>
          {msg('Back')}
        </button>
      </div>
    </div>
  );
}

interface SignInStepProps {
  kept: Kept;
  bridge: DesktopHostBridge;
  state: DesktopHostState;
  onForgot: () => void;
  onState: (state: DesktopHostState) => void;
  onNotNow: () => void;
}

/** The last step of a start, while it waits for the person. */
export function SignInStep({ kept, bridge, state, onForgot, onState, onNotNow }: SignInStepProps) {
  const { ownHost } = state;
  const ask = (work: () => Promise<DesktopHostState>) => void work().then(onState, () => {});
  // Not unmounted while it signs in, so that what was typed, other than the password, is still there.
  const waiting = ownHost === 'connecting';
  const notNow = msg('Not now');
  if (ownHost === 'address_in_use' || ownHost === 'not_allowed') {
    return (
      <>
        <p role="alert">{signedOutText(ownHost)}</p>
        <div className="actions">
          <button type="button" className="btn" onClick={onNotNow}>
            {notNow}
          </button>
          <button type="button" className="btn primary" onClick={() => ask(() => bridge.connect())}>
            {msg('Sign this app in')}
          </button>
        </div>
      </>
    );
  }
  if (ownHost === 'code_needed' || ownHost === 'wrong_code') return <CodeForm problem={signInText(ownHost)} onCode={(code) => ask(() => bridge.signInCode(code))} onBack={onNotNow} backLabel={notNow} />;
  return (
    <div hidden={waiting}>
      <AccountForm
        kept={kept}
        problem={signInText(ownHost)}
        onSignIn={(account) => ask(() => bridge.signIn(account))}
        onCreate={(account) => ask(() => bridge.signIn(account))}
        onForgot={onForgot}
        onBack={onNotNow}
        backLabel={notNow}
      />
    </div>
  );
}
