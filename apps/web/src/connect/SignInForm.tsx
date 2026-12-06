import { msg } from '@nb/i18n';
import { useState, type FormEvent } from 'react';
import type { ServerWorkspace } from '../review/serverWorkspace';
import { normalizeMfaCode } from './accountSecurity';
import { describeAuthError } from './authErrors';
import { MfaRequiredError, ServerClientError } from './client';
import { MfaCodeField, type MfaCodeMode } from './MfaCodeField';
import './connect.css';

export interface SignInFormProps {
  workspace: ServerWorkspace;
  /** Puts the cursor in Email as the form appears, for a form a button was pressed to show. */
  autoFocus?: boolean;
  /** Called when the server accepts the sign-in, just before the app is told. */
  onSigningIn?: () => void;
}

/** Email and password, then a code from the authenticator app when the account has one. */
export function SignInForm({ workspace, autoFocus = false, onSigningIn }: SignInFormProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  /** Set once the password was right and the account wants a second step. */
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [codeMode, setCodeMode] = useState<MfaCodeMode>('authenticator');
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const backToPassword = () => {
    setChallengeToken(null);
    setCode('');
    setCodeMode('authenticator');
    setError(null);
  };

  const finish = (user: Parameters<typeof workspace.signedIn>[0]) => {
    setPassword('');
    setCode('');
    onSigningIn?.();
    workspace.signedIn(user);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      if (challengeToken) {
        finish(await workspace.client.verifyMfa(challengeToken, normalizeMfaCode(code, codeMode)));
      } else {
        finish(await workspace.client.login(email.trim(), password));
      }
    } catch (err) {
      if (err instanceof MfaRequiredError) {
        setPassword('');
        setChallengeToken(err.challengeToken);
      } else {
        setError(describeAuthError(err));
        // A challenge that is spent or expired cannot be tried again: start over from the password.
        if (challengeToken && err instanceof ServerClientError && err.code === 'invalid_challenge') {
          setChallengeToken(null);
          setCode('');
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (challengeToken) {
    return (
      <form className="connect-form" onSubmit={submit}>
        <p className="connect-muted">{msg('Two-factor authentication is on for this account.')}</p>
        <MfaCodeField mode={codeMode} onModeChange={setCodeMode} value={code} onChange={setCode} />

        {error && (
          <div className="connect-error" role="alert">
            {error}
          </div>
        )}

        <div className="connect-actions">
          <button type="submit" className="btn primary connect-submit" disabled={submitting || code.trim() === ''}>
            {submitting ? msg('Signing in…') : msg('Verify and sign in')}
          </button>
          <button type="button" className="btn" onClick={backToPassword} disabled={submitting}>
            {msg('Start again')}
          </button>
        </div>
      </form>
    );
  }

  return (
    <form className="connect-form" onSubmit={submit}>
      <label className="connect-field">
        <span>{msg('Email')}</span>
        <input type="email" autoComplete="username" required autoFocus={autoFocus} value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label className="connect-field">
        <span>{msg('Password')}</span>
        <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>

      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}

      <button type="submit" className="btn primary connect-submit" disabled={submitting}>
        {submitting ? msg('Signing in…') : msg('Sign in')}
      </button>
    </form>
  );
}
