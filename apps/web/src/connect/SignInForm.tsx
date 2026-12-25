import { msg } from '@nb/i18n';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ServerWorkspace } from '../review/serverWorkspace';
import { describeOidcError } from './authErrors';
import {
  buildOidcStartUrl,
  clearOidcErrorFromUrl,
  parseOidcError,
  type AuthProviderInfo,
} from './config';
import { MfaCodeField, type MfaCodeMode } from './MfaCodeField';
import { submitSignIn, type SignInClient } from './signInStep';
import './connect.css';

export interface SignInFormProps {
  workspace: ServerWorkspace;
  /** Optional external identity providers advertised by `/config.json`. */
  authProviders?: readonly AuthProviderInfo[];
  /** Whether local email/password sign-in is enabled (default `true`). */
  localAuth?: boolean;
  /** Puts the cursor in Email as the form appears, for a form a button was pressed to show. */
  autoFocus?: boolean;
  /** Called when the server accepts the sign-in, just before the app is told. */
  onSigningIn?: () => void;
  /** Where the two steps are sent. Default: the server's own API. */
  client?: SignInClient;
  /** Empties Password after a sign-in that failed, as well as after one that did not. */
  clearPasswordOnError?: boolean;
  onError?: (error: unknown) => void;
}

/** Email and password, then a code from the authenticator app when the account has one. */
export function SignInForm({
  workspace,
  authProviders = [],
  localAuth = true,
  autoFocus = false,
  onSigningIn,
  client = workspace.client,
  clearPasswordOnError = false,
  onError,
}: SignInFormProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  /** Set once the password was right and the account wants a second step. */
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [codeMode, setCodeMode] = useState<MfaCodeMode>('authenticator');
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const oidcErr = parseOidcError(window.location);
    return oidcErr ? describeOidcError(oidcErr) : null;
  });

  useEffect(() => {
    clearOidcErrorFromUrl();
  }, []);

  const passwordInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  /** Counts the times the cursor has to be put back: the button that had it is disabled or gone. */
  const [refocus, setRefocus] = useState(0);
  useEffect(() => {
    if (refocus) (codeInput.current ?? passwordInput.current)?.focus();
  }, [refocus]);

  const oidcProviders = authProviders.filter((p) => p.kind === 'oidc');

  const startOidcSignIn = () => {
    if (typeof window === 'undefined') return;
    const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.location.assign(buildOidcStartUrl(returnTo));
  };

  const backToPassword = () => {
    setChallengeToken(null);
    setCode('');
    setCodeMode('authenticator');
    setError(null);
    setRefocus((n) => n + 1);
  };

  const finish = (user: Parameters<typeof workspace.signedIn>[0]) => {
    setPassword('');
    setCode('');
    onSigningIn?.();
    workspace.signedIn(user);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    const step = await submitSignIn(client, { email, password, challengeToken, code, codeMode });
    if (step.kind === 'signed-in') {
      finish(step.user);
    } else if (step.kind === 'code') {
      setPassword('');
      setChallengeToken(step.challengeToken);
    } else {
      setError(step.message);
      if (clearPasswordOnError) setPassword('');
      // A challenge that is spent or expired cannot be tried again: start over from the password.
      if (step.restart) {
        setChallengeToken(null);
        setCode('');
      }
      onError?.(step.error);
      setRefocus((n) => n + 1);
    }
    setSubmitting(false);
  };

  if (challengeToken) {
    return (
      <form className="connect-form" onSubmit={submit}>
        <p className="connect-muted">{msg('Two-factor authentication is on for this account.')}</p>
        <MfaCodeField inputRef={codeInput} mode={codeMode} onModeChange={setCodeMode} value={code} onChange={setCode} />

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
    <div className="connect-stack">
      {oidcProviders.length > 0 && (
        <div className="connect-stack">
          {oidcProviders.map((provider) => (
            <button
              key={provider.id}
              type="button"
              className={localAuth ? 'btn connect-submit' : 'btn primary connect-submit'}
              disabled={submitting}
              onClick={startOidcSignIn}
            >
              {msg('Sign in with {name}', { name: provider.name })}
            </button>
          ))}
        </div>
      )}

      {oidcProviders.length > 0 && localAuth && (
        <div className="connect-divider">
          <span>{msg('or')}</span>
        </div>
      )}

      {localAuth ? (
        <form className="connect-form" onSubmit={submit}>
          <label className="connect-field">
            <span>{msg('Email')}</span>
            <input type="email" autoComplete="username" required autoFocus={autoFocus} value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="connect-field">
            <span>{msg('Password')}</span>
            <input ref={passwordInput} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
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
      ) : (
        error && (
          <div className="connect-error" role="alert">
            {error}
          </div>
        )
      )}
    </div>
  );
}
