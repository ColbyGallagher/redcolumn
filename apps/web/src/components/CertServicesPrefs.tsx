import { msg } from '@nb/i18n';
import { useEffect, useState } from 'react';
import { desktop, type PkiNetwork } from '../desktop/host';
import { browserTsas } from './DigitalSignatures';

/**
 * File › Preferences › Signature › Certificate services: how the desktop app reaches time stamp
 * servers and certificate authorities (apps/desktop/src/pki.ts): through the system's proxy
 * settings, no proxy, a proxy server or a configuration script; and which servers are on the
 * company's own network. Kept by the desktop app when Apply is pressed. In the browser, says what
 * the browser can reach.
 */
export function CertServicesPrefs() {
  const host = desktop();
  const [settings, setSettings] = useState<PkiNetwork | null>(null);
  const [internal, setInternal] = useState('');
  const [status, setStatus] = useState<{ error: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void host?.pkiNetwork?.().then((s) => {
      setSettings(s);
      setInternal(s.internal.join('\n'));
    });
  }, [host]);

  if (!host) {
    const servers = browserTsas();
    return (
      <p className="pref-note">
        {servers.length
          ? msg('In the browser, time stamps come only from {servers}. Use the desktop app for other time stamp servers, a proxy or your company’s network.', { servers: servers.join(', ') })
          : msg('Trusted time stamps and revocation checks need the desktop app: browsers cannot reach time stamp servers or certificate authorities.')}
      </p>
    );
  }
  if (!host.setPkiNetwork) return null;
  if (!settings) return <p className="pref-note">{msg('Loading…')}</p>;

  const apply = () => {
    setBusy(true);
    setStatus(null);
    void host.setPkiNetwork!({ ...settings, internal: internal.split(/[\s,]+/).filter(Boolean) })
      .then((saved) => {
        setSettings(saved);
        setInternal(saved.internal.join('\n'));
        setStatus({ error: false, text: msg('Saved.') });
      })
      .catch((err: unknown) => setStatus({ error: true, text: err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err) }))
      .finally(() => setBusy(false));
  };

  return (
    <fieldset className="cert-services">
      <legend>{msg('Time stamp and revocation servers')}</legend>
      <label className="pref-field">
        <span className="pref-label">{msg('Connect')}</span>
        <select aria-label={msg('Connect')} value={settings.proxy} onChange={(e) => setSettings({ ...settings, proxy: e.target.value as PkiNetwork['proxy'] })}>
          <option value="system">{msg('Using the system’s proxy settings')}</option>
          <option value="direct">{msg('Directly, without a proxy')}</option>
          <option value="fixed">{msg('Through this proxy server')}</option>
          <option value="pac">{msg('With this proxy configuration script (PAC)')}</option>
        </select>
      </label>
      {settings.proxy === 'fixed' && (
        <label className="pref-field">
          <span className="pref-label">{msg('Proxy server')}</span>
          {/* i18n-ignore: an example address, not words */}
          <input aria-label={msg('Proxy server')} placeholder="proxy.example.com:8080" value={settings.server} onChange={(e) => setSettings({ ...settings, server: e.target.value })} />
        </label>
      )}
      {settings.proxy === 'pac' && (
        <label className="pref-field">
          <span className="pref-label">{msg('Configuration script')}</span>
          <input aria-label={msg('Configuration script')} placeholder="http://wpad.example.com/wpad.dat" value={settings.pac} onChange={(e) => setSettings({ ...settings, pac: e.target.value })} />
        </label>
      )}
      <label className="pref-field">
        <span className="pref-label">{msg('Servers on your company’s network')}</span>
        <textarea
          aria-label={msg('Servers on your company’s network')}
          rows={3}
          // i18n-ignore: example server names, not words
          placeholder={'tsa.example.com\n*.pki.example.com'}
          value={internal}
          onChange={(e) => setInternal(e.target.value)}
        />
      </label>
      <p className="pref-note">{msg('One server name per line (*.example.com for all its servers). Only these may be on your company’s private network; any other server must be on the internet. A proxy that asks for a password is used only if the system signs in to it.')}</p>
      <div className="row">
        <button type="button" className="btn small" disabled={busy} onClick={apply}>
          {msg('Apply')}
        </button>
        {status && (
          <span className={status.error ? 'print-error' : 'pref-note'} role="status">
            {status.text}
          </span>
        )}
      </div>
    </fieldset>
  );
}
