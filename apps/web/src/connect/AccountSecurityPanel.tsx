import { msg } from '@nb/i18n';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  describeSessionDevice,
  formatSessionTime,
  groupTotpSecret,
  normalizeMfaCode,
  recoveryCodesText,
  sortSessions,
} from './accountSecurity';
import { describeAuthError } from './authErrors';
import type { AccountSession, ServerClient, TotpEnrollment, TotpStatus } from './client';
import { MfaCodeField, type MfaCodeMode } from './MfaCodeField';
import './connect.css';

export interface AccountSecurityPanelProps {
  client: ServerClient;
  /** The session this browser is using has ended (signed out, or signed out everywhere). */
  onSignedOut: () => void;
  onClose: () => void;
}

/** Copies text, saying whether it worked: clipboard access can be refused. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <button
      type="button"
      className="btn"
      onClick={() => {
        void copyText(text).then(setCopied);
      }}
    >
      {copied === true ? msg('Copied') : copied === false ? msg('Copy failed — select the text and copy it') : label}
    </button>
  );
}

type Enrollment =
  | { step: 'idle' }
  | { step: 'password' }
  | { step: 'confirm'; enrollment: TotpEnrollment }
  | { step: 'codes'; recoveryCodes: string[] };

function TwoFactorSection({ client, onSessionsChanged }: { client: ServerClient; onSessionsChanged: () => void }) {
  const [status, setStatus] = useState<TotpStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enrollment, setEnrollment] = useState<Enrollment>({ step: 'idle' });
  const [code, setCode] = useState('');
  const [disabling, setDisabling] = useState(false);
  const [password, setPassword] = useState('');
  const [codeMode, setCodeMode] = useState<MfaCodeMode>('authenticator');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await client.totpStatus());
      setLoadError(null);
    } catch (err) {
      setLoadError(describeAuthError(err));
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(describeAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const startEnrollment = (e: FormEvent) => {
    e.preventDefault();
    return run(async () => {
      const setup = await client.totpSetup(password);
      setPassword('');
      setCode('');
      setEnrollment({ step: 'confirm', enrollment: setup });
    });
  };

  const confirmEnrollment = (e: FormEvent) => {
    e.preventDefault();
    return run(async () => {
      const recoveryCodes = await client.totpConfirm(normalizeMfaCode(code, 'authenticator'));
      setCode('');
      setEnrollment({ step: 'codes', recoveryCodes });
      onSessionsChanged();
      await load();
    });
  };

  const turnOff = (e: FormEvent) => {
    e.preventDefault();
    return run(async () => {
      await client.totpDisable(password, normalizeMfaCode(code, codeMode));
      setDisabling(false);
      setPassword('');
      setCode('');
      setCodeMode('authenticator');
      onSessionsChanged();
      await load();
    });
  };

  let body;
  if (enrollment.step === 'codes') {
    body = (
      <div className="connect-stack">
        <p>
          <strong>{msg('Two-factor authentication is on.')}</strong>
        </p>
        <p className="connect-muted">
          {msg('Save these recovery codes somewhere safe. Each one signs you in once if you lose your authenticator app. They are not shown again.')}
        </p>
        <ul className="connect-recovery-codes" aria-label={msg('Recovery codes')}>
          {enrollment.recoveryCodes.map((recovery) => (
            <li key={recovery}>
              <code>{recovery}</code>
            </li>
          ))}
        </ul>
        <div className="connect-actions">
          <CopyButton text={recoveryCodesText(enrollment.recoveryCodes)} label={msg('Copy codes')} />
          <button type="button" className="btn primary" onClick={() => setEnrollment({ step: 'idle' })}>
            {msg('I have saved these codes')}
          </button>
        </div>
      </div>
    );
  } else if (loadError) {
    body = (
      <div className="connect-error" role="alert">
        {loadError}
      </div>
    );
  } else if (!status) {
    body = <p className="connect-muted">{msg('Loading…')}</p>;
  } else if (enrollment.step === 'password') {
    body = (
      <form className="connect-form" onSubmit={startEnrollment}>
        <p className="connect-muted">
          {msg('Enter your password to start setting up two-factor authentication.')}
        </p>
        <label className="connect-field">
          <span>{msg('Password')}</span>
          <input
            type="password"
            autoComplete="current-password"
            autoFocus
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <div className="connect-error" role="alert">
            {error}
          </div>
        )}
        <div className="connect-actions">
          <button type="submit" className="btn primary" disabled={busy || password === ''}>
            {busy ? msg('Checking…') : msg('Continue')}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              setEnrollment({ step: 'idle' });
              setPassword('');
              setError(null);
            }}
          >
            {msg('Cancel')}
          </button>
        </div>
      </form>
    );
  } else if (enrollment.step === 'confirm') {
    const { enrollment: setup } = enrollment;
    body = (
      <form className="connect-form" onSubmit={confirmEnrollment}>
        <p className="connect-muted">
          {msg('In your authenticator app, add an account using this key, then enter the 6-digit code it shows.')}
        </p>
        <div className="connect-field">
          <span>{msg('Setup key')}</span>
          <code className="connect-secret" data-testid="totp-secret">
            {groupTotpSecret(setup.secret)}
          </code>
        </div>
        <div className="connect-actions">
          <CopyButton text={setup.secret} label={msg('Copy key')} />
          <a className="btn" href={setup.otpauthUri}>
            {msg('Open in authenticator app')}
          </a>
        </div>
        <label className="connect-field">
          <span>{msg('Setup link')}</span>
          <input type="text" readOnly value={setup.otpauthUri} onFocus={(e) => e.currentTarget.select()} />
        </label>
        <MfaCodeField mode="authenticator" onModeChange={() => undefined} value={code} onChange={setCode} hideModeSwitch />
        {error && (
          <div className="connect-error" role="alert">
            {error}
          </div>
        )}
        <div className="connect-actions">
          <button type="submit" className="btn primary" disabled={busy || code.trim() === ''}>
            {busy ? msg('Checking…') : msg('Confirm and turn on')}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => setEnrollment({ step: 'idle' })}>
            {msg('Cancel')}
          </button>
        </div>
      </form>
    );
  } else if (status.enabled && disabling) {
    body = (
      <form className="connect-form" onSubmit={turnOff}>
        <p className="connect-muted">
          {msg('To turn off two-factor authentication, enter your password and a code from your authenticator app or a recovery code.')}
        </p>
        <label className="connect-field">
          <span>{msg('Password')}</span>
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <MfaCodeField mode={codeMode} onModeChange={setCodeMode} value={code} onChange={setCode} autoFocus={false} />
        {error && (
          <div className="connect-error" role="alert">
            {error}
          </div>
        )}
        <div className="connect-actions">
          <button type="submit" className="btn primary" disabled={busy || code.trim() === '' || password === ''}>
            {busy ? msg('Turning off…') : msg('Turn off two-factor authentication')}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              setDisabling(false);
              setPassword('');
              setCode('');
              setError(null);
            }}
          >
            {msg('Cancel')}
          </button>
        </div>
      </form>
    );
  } else if (status.enabled) {
    body = (
      <div className="connect-stack">
        <p>
          <span className="connect-pill">{msg('On')}</span>{' '}
          <span className="connect-muted">
            {msg('{count, plural, one {# recovery code left} other {# recovery codes left}}', { count: status.remainingRecoveryCodes })}
          </span>
        </p>
        <p className="connect-muted">{msg('You are asked for a code from your authenticator app each time you sign in.')}</p>
        <div className="connect-actions">
          <button type="button" className="btn" onClick={() => setDisabling(true)}>
            {msg('Turn off…')}
          </button>
        </div>
      </div>
    );
  } else if (!status.available) {
    body = (
      <p className="connect-muted">
        {msg('Two-factor authentication is not set up on this server. Ask an administrator to set it up.')}
      </p>
    );
  } else {
    body = (
      <div className="connect-stack">
        <p>
          <span className="connect-pill">{msg('Off')}</span>
        </p>
        <p className="connect-muted">
          {msg('Add a second step to signing in: a code from an authenticator app on your phone.')}
        </p>
        {error && (
          <div className="connect-error" role="alert">
            {error}
          </div>
        )}
        <div className="connect-actions">
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => {
              setError(null);
              setPassword('');
              setEnrollment({ step: 'password' });
            }}
          >
            {msg('Turn on two-factor authentication')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <section className="connect-section" aria-labelledby="two-factor-heading">
      <h2 id="two-factor-heading">{msg('Two-factor authentication')}</h2>
      {body}
    </section>
  );
}

function SessionsSection({
  client,
  onSignedOut,
  refreshKey,
}: {
  client: ServerClient;
  onSignedOut: () => void;
  refreshKey: number;
}) {
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmingAll, setConfirmingAll] = useState(false);

  const load = useCallback(async () => {
    try {
      setSessions(sortSessions(await client.listAccountSessions()));
      setError(null);
    } catch (err) {
      setError(describeAuthError(err));
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const signOutOne = async (session: AccountSession) => {
    setBusyId(session.id);
    setError(null);
    try {
      await client.revokeAccountSession(session.id);
      if (session.isCurrent) onSignedOut();
      else await load();
    } catch (err) {
      setError(describeAuthError(err));
    } finally {
      setBusyId(null);
    }
  };

  const signOutEverywhere = async () => {
    setBusyId('all');
    setError(null);
    try {
      await client.revokeAllAccountSessions();
      onSignedOut();
    } catch (err) {
      setError(describeAuthError(err));
      setConfirmingAll(false);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="connect-section" aria-labelledby="sessions-heading">
      <h2 id="sessions-heading">{msg('Where you are signed in')}</h2>
      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}
      {!sessions && !error && <p className="connect-muted">{msg('Loading…')}</p>}
      {sessions && (
        <ul className="connect-list">
          {sessions.map((session) => (
            <li key={session.id} className="connect-list-item">
              <div>
                <strong>{describeSessionDevice(session)}</strong>{' '}
                {session.isCurrent && <span className="connect-pill">{msg('Current session')}</span>}
                <div className="connect-item-meta">
                  {msg('Last active {time}', { time: formatSessionTime(session.lastSeenAt) })}
                </div>
              </div>
              <button type="button" className="btn" disabled={busyId !== null} onClick={() => void signOutOne(session)}>
                {busyId === session.id ? msg('Signing out…') : msg('Sign out')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {confirmingAll ? (
        <div className="connect-stack">
          <p className="connect-muted">
            {msg('This signs you out of every browser and desktop app, including this one.')}
          </p>
          <div className="connect-actions">
            <button type="button" className="btn primary" disabled={busyId !== null} onClick={() => void signOutEverywhere()}>
              {busyId === 'all' ? msg('Signing out…') : msg('Yes, sign out everywhere')}
            </button>
            <button type="button" className="btn" disabled={busyId !== null} onClick={() => setConfirmingAll(false)}>
              {msg('Cancel')}
            </button>
          </div>
        </div>
      ) : (
        <div className="connect-actions">
          <button type="button" className="btn" disabled={busyId !== null || !sessions} onClick={() => setConfirmingAll(true)}>
            {msg('Sign out everywhere…')}
          </button>
        </div>
      )}
    </section>
  );
}

/** Two-factor authentication and the places the account is signed in, for the signed-in person. */
export function AccountSecurityPanel({ client, onSignedOut, onClose }: AccountSecurityPanelProps) {
  const [sessionsVersion, setSessionsVersion] = useState(0);
  const refreshSessions = useCallback(() => setSessionsVersion((v) => v + 1), []);
  return (
    <div className="connect-screen">
      <div className="connect-card connect-card-wide">
        <div className="connect-header">
          <h1>{msg('Account security')}</h1>
        </div>
        <TwoFactorSection client={client} onSessionsChanged={refreshSessions} />
        <SessionsSection client={client} onSignedOut={onSignedOut} refreshKey={sessionsVersion} />
        <div className="connect-actions">
          <button type="button" className="btn" onClick={onClose}>
            {msg('Back')}
          </button>
        </div>
      </div>
    </div>
  );
}
