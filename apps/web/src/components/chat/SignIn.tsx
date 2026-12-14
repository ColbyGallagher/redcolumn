import { msg } from '@nb/i18n';
import { useState } from 'react';
import type { ChatConnector } from '../../chat/connector';
import type { ChatAccount } from '../../desktop/host';
import { SparkIcon } from './ChatPane';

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

const fieldKey = (provider: string, field: string) => `redcolumn.chat.${provider}.${field}`;

/**
 * Signing in to a chat service: which service, then its form (an API key, an address, a token,
 * or a button that signs in through the service in the system browser). Keys and tokens are never
 * remembered by the page; addresses and model names are, for next time.
 */
export function SignInForm({
  connectors,
  connector,
  onPick,
  error,
  onError,
  onSignedIn,
}: {
  connectors: readonly ChatConnector[];
  connector: ChatConnector;
  onPick: (connector: ChatConnector) => void;
  error: string | null;
  onError: (text: string | null) => void;
  onSignedIn: (a: ChatAccount) => void;
}) {
  const methods = connector.methods();
  const [methodId, setMethodId] = useState(methods[0]?.id ?? '');
  const method = methods.find((m) => m.id === methodId) ?? methods[0]!;
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // What a field shows: what was typed now, or what was remembered from last time.
  const value = (id: string, rememberIt?: boolean) => values[`${connector.id}.${id}`] ?? (rememberIt ? remembered(fieldKey(connector.id, id)) : '');
  const set = (id: string, text: string) => setValues((v) => ({ ...v, [`${connector.id}.${id}`]: text }));
  const filled = Object.fromEntries(method.fields.map((f) => [f.id, value(f.id, f.remember)]));
  const ready = !busy && method.fields.every((f) => f.optional || filled[f.id]!.trim());
  const go = async () => {
    setBusy(true);
    onError(null);
    try {
      const account = await connector.signIn(method.id, filled);
      for (const f of method.fields) if (f.remember && !f.secret) remember(fieldKey(connector.id, f.id), filled[f.id]!.trim());
      // The key or token is gone from the form once it is handed over.
      setValues((v) => Object.fromEntries(Object.entries(v).filter(([k]) => !method.fields.some((f) => f.secret && k === `${connector.id}.${f.id}`))));
      onSignedIn(account);
    } catch (err) {
      onError(err instanceof Error && err.message ? err.message : msg('Sign-in did not finish.'));
    } finally {
      setBusy(false);
    }
  };
  const other = methods.find((m) => m.id !== method.id && m.switchLabel);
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
            if (ready) void go();
          }}
        >
          {connectors.length > 1 && (
            <label className="chat-field">
              <span>{msg('Service')}</span>
              <select
                value={connector.id}
                disabled={busy}
                onChange={(e) => {
                  const next = connectors.find((c) => c.id === e.target.value);
                  if (next) {
                    setMethodId(next.methods()[0]?.id ?? '');
                    onPick(next);
                  }
                }}
              >
                {connectors.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {method.fields.map((f) => (
            <label key={`${connector.id}.${f.id}`} className="chat-field">
              <span>{f.label}</span>
              <input
                type={f.secret ? 'password' : 'text'}
                value={value(f.id, f.remember)}
                placeholder={f.placeholder ?? ''}
                onChange={(e) => set(f.id, e.target.value)}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
              />
            </label>
          ))}
          {error && (
            <p className="chat-signin-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="chat-cta" disabled={!ready}>
            {busy ? <span className="chat-cta-spinner" aria-hidden="true" /> : null}
            {busy && method.busy ? method.busy : method.submit}
          </button>
        </form>
        {other && (
          <button type="button" className="chat-signin-switch" onClick={() => setMethodId(other.id)} disabled={busy}>
            {other.switchLabel}
          </button>
        )}
        <p className="chat-signin-foot">{connector.note()}</p>
      </div>
    </div>
  );
}
