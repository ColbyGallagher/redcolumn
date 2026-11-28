import { msg } from '@nb/i18n';
import { useState, type FormEvent } from 'react';
import type { ServerWorkspace } from '../review/serverWorkspace';
import { describeAuthError } from './authErrors';
import './connect.css';

/** Email and password, for the sign-in screen and the Projects panel. */
export function SignInForm({ workspace }: { workspace: ServerWorkspace }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const user = await workspace.client.login(email.trim(), password);
      setPassword('');
      workspace.signedIn(user);
    } catch (err) {
      setError(describeAuthError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="connect-form" onSubmit={submit}>
      <label className="connect-field">
        <span>{msg('Email')}</span>
        <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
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
