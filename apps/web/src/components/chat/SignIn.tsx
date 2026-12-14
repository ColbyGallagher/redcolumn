import { msg } from '@nb/i18n';
import { useState } from 'react';
import type { GleanSignIn } from '../../chat/session';
import type { GleanAccount } from '../../desktop/host';
import { SparkIcon } from './ChatPane';

export const INSTANCE_KEY = 'redcolumn.chat.gleanInstance';

export function remembered(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

export function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode: the choice is not kept.
  }
}

/** Signing in to Glean: through the browser (desktop), or with a token kept out of the way until asked for. */
export function SignInForm({ signIn, error, onError, onSignedIn }: { signIn: GleanSignIn; error: string | null; onError: (text: string | null) => void; onSignedIn: (a: GleanAccount) => void }) {
  const [instance, setInstance] = useState(() => remembered(INSTANCE_KEY));
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState<'browser' | 'token' | null>(null);
  // In a browser a token is the only way in, so its field shows from the start.
  const [useToken, setUseToken] = useState(!signIn.canBrowse);
  const go = async (how: 'browser' | 'token') => {
    setBusy(how);
    onError(null);
    try {
      const account = how === 'browser' ? await signIn.signIn(instance) : await signIn.useToken(instance, token);
      remember(INSTANCE_KEY, instance.trim());
      setToken('');
      onSignedIn(account);
    } catch (err) {
      onError(err instanceof Error && err.message ? err.message : msg('Sign-in did not finish.'));
    } finally {
      setBusy(null);
    }
  };
  const ready = !!instance.trim() && !busy;
  return (
    <div className="chat-panel chat-signin">
      <div className="chat-signin-card">
        <div className="chat-signin-mark" aria-hidden="true">
          <SparkIcon size={26} />
        </div>
        <h3 className="chat-signin-title">{msg('Your drawing assistant')}</h3>
        <p className="chat-signin-lede">{msg('Ask about the open drawings, measure, mark up and work out quantities. Every change shows live and can be undone from the chat.')}</p>
        <form
          className="chat-signin-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) void go(useToken ? 'token' : 'browser');
          }}
        >
          <label className="chat-field">
            <span>{msg('Glean instance')}</span>
            <input type="text" value={instance} placeholder={msg('acme, or acme-be.glean.com')} onChange={(e) => setInstance(e.target.value)} disabled={!!busy} spellCheck={false} autoComplete="off" />
          </label>
          {useToken && (
            <label className="chat-field">
              <span>{msg('Glean API token')}</span>
              <input type="password" value={token} autoComplete="off" onChange={(e) => setToken(e.target.value)} disabled={!!busy} spellCheck={false} />
            </label>
          )}
          {error && (
            <p className="chat-signin-error" role="alert">
              {error}
            </p>
          )}
          {useToken ? (
            <button type="submit" className="chat-cta" disabled={!ready || !token.trim()}>
              {busy === 'token' ? <span className="chat-cta-spinner" aria-hidden="true" /> : null}
              {msg('Sign in with token')}
            </button>
          ) : (
            <button type="submit" className="chat-cta" disabled={!ready}>
              {busy === 'browser' ? <span className="chat-cta-spinner" aria-hidden="true" /> : null}
              {busy === 'browser' ? msg('Finish signing in in your browser…') : msg('Sign in with Glean')}
            </button>
          )}
        </form>
        {signIn.canBrowse && (
          <button type="button" className="chat-signin-switch" onClick={() => setUseToken((v) => !v)} disabled={!!busy}>
            {useToken ? msg('Sign in with Glean instead') : msg('Use a token instead')}
          </button>
        )}
        <p className="chat-signin-foot">
          {signIn.canBrowse
            ? msg('The sign-in is kept encrypted on this computer. Glean only sees what you ask and what its tools read from the open drawings.')
            : msg('In a browser the token is kept only until this tab closes. Glean answers only its own websites, so this works through the desktop app or a proxy.')}
        </p>
      </div>
    </div>
  );
}
