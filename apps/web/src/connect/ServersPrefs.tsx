import { msg, msgParts } from '@nb/i18n';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { desktop, type DesktopServerInfo, type DesktopServersState } from '../desktop/host';
import { MANAGED_NOTE } from '../desktop/policy';
import { keyed } from '../i18n/keyed';
import { serverDirectory, useServerDirectory } from '../review/serverDirectory';
import { serverWorkspace } from '../review/serverWorkspace';
import { changeServer } from '../review/switchServer';
import { settleDraftsBeforeSignOut } from '../review/signOutDrafts';
import { askToRemove } from './askToRemove';
import { notifyDesktopServerChanged, signInThroughBrowser } from './desktopServer';
import { HostEntry } from '../hosting/HostEntry';
import { requestJoin } from './joinRequest';
import { ReloadNotice } from './ReloadNotice';
import { storageKeyOf } from './serverAddress';
import { removeServer, signOutServer } from './signOutServer';
import './connect.css';

/**
 * File › Preferences › Servers (desktop app only).
 * Lets users view, add, remove, sign in to, switch, and sign out of configured redcolumn review
 * servers while respecting managed-policy restrictions (`PresetServers` / `AllowedServers`).
 */
export function ServersPrefs() {
  const bridge = desktop()?.servers;
  const [state, setState] = useState<DesktopServersState | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Set after Sign in for a hosted server, whose sign-in is on the screen behind these. */
  const [signInElsewhere, setSignInElsewhere] = useState(false);
  const [pendingReloadOrigins, setPendingReloadOrigins] = useState<ReadonlySet<string>>(() => new Set());

  // Which of these this computer hosts, and whether that has been found out.
  const { own, listed } = useServerDirectory();

  const refresh = useCallback(async () => {
    if (!bridge) return;
    try {
      setState(await bridge.list());
    } catch (err) {
      setError(err instanceof Error ? err.message : msg('Could not load servers.'));
    }
  }, [bridge]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!bridge) {
    return <p className="pref-note">{msg('Review server connections are managed in the desktop app.')}</p>;
  }

  if (!state) {
    return <p className="pref-note">{msg('Loading…')}</p>;
  }

  const allBlocked = state.managed.allowedServers !== null && state.managed.allowedServers.length === 0;
  const needsReload = pendingReloadOrigins.size > 0 || state.servers.some((s) => s.needsReload);

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    const raw = urlInput.trim();
    if (!raw || busy) return;
    setBusy(true);
    setError(null);
    try {
      const existing = new Set(state.servers.map((s) => s.origin));
      const next = await bridge.add(raw);
      setState(next);
      setUrlInput('');
      const added = next.servers.map((s) => s.origin).filter((origin) => !existing.has(origin));
      if (added.length > 0) {
        setPendingReloadOrigins((prev) => new Set([...prev, ...added]));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : msg('Could not add server.'));
    } finally {
      setBusy(false);
    }
  };

  // The main process is told which server is meant by this, not by its address: a hosted one's may
  // be another computer's since the list was read.
  const nameOf = (server: DesktopServerInfo) => storageKeyOf(server.origin, server.hostId);
  const picked = (server: DesktopServerInfo) => ({ key: nameOf(server), userId: server.user?.id ?? null });
  const settle = () => settleDraftsBeforeSignOut(serverWorkspace);

  const handleSelect = async (server: DesktopServerInfo | null) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setSignInElsewhere(false);
    try {
      if (!(await changeServer(server && nameOf(server), server ? (server.name ?? server.origin) : ''))) return;
      setState(await bridge.list());
    } catch (err) {
      setError(err instanceof Error ? err.message : msg('Could not switch server.'));
    } finally {
      setBusy(false);
    }
  };

  const handleSignIn = async (server: DesktopServerInfo) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setSignInElsewhere(false);
    try {
      // A hosted server's certificate is one the browser refuses: it is chosen here, and signed in to on the screen for it.
      const signIn = async () => void (server.hostId || (await signInThroughBrowser(bridge, nameOf(server))));
      if (!(await changeServer(nameOf(server), server.name ?? server.origin, undefined, signIn))) return;
      setState(await bridge.list());
      if (server.hostId) setSignInElsewhere(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : msg('Sign-in failed.'));
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async (server: DesktopServerInfo) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setSignInElsewhere(false);
    try {
      if (!(await signOutServer(picked(server), serverWorkspace, bridge, settle))) return;
      setState(await bridge.list());
    } catch (err) {
      setError(err instanceof Error ? err.message : msg('Could not sign out.'));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (server: DesktopServerInfo) => {
    const { origin } = server;
    if (busy || !(await askToRemove(server.name ?? origin))) return;
    setBusy(true);
    setError(null);
    setSignInElsewhere(false);
    try {
      const removed = await removeServer(picked(server), serverWorkspace, bridge, settle);
      if (!removed) return;
      const { state: next, wasHere } = removed;
      setState(next);
      setPendingReloadOrigins((prev) => {
        if (!prev.has(origin)) return prev;
        const copy = new Set(prev);
        copy.delete(origin);
        return copy;
      });
      if (wasHere) {
        notifyDesktopServerChanged(next);
      }
      // A server the window was not on is said to nobody else.
      void serverDirectory()?.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : msg('Could not remove server.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="servers-prefs">
      <p className="pref-note">
        {msg('Connect to a redcolumn review server to access shared projects and live markups. Local PDFs continue to work with no account.')}
      </p>

      {state.managed.allowedServers !== null && (
        <p className="pref-note managed-note" role="status">
          {allBlocked
            ? `${MANAGED_NOTE} ${msg('Review server connections are turned off on this computer.')}`
            : `${MANAGED_NOTE} ${msg('Only review servers approved by your organisation can be added.')}`}
        </p>
      )}

      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}

      {signInElsewhere && (
        <p className="pref-note" role="status">
          {keyed(msgParts('Close Preferences, open the {projects} panel and choose {signIn}.', { projects: <strong>{msg('Collaborate')}</strong>, signIn: <strong>{msg('Sign in')}</strong> }))}
        </p>
      )}

      {needsReload && <ReloadNotice />}

      {state.servers.length === 0 ? (
        <p className="pref-note">{msg('No review servers configured.')}</p>
      ) : (
        <ul className="servers-prefs-list">
          {state.servers.map((server) => {
            const active = state.selectedOrigin === server.origin;
            const awaitingReload = server.needsReload || pendingReloadOrigins.has(server.origin);
            return (
              <li key={server.origin} className={`servers-prefs-item${active ? ' active' : ''}`}>
                <div className="servers-prefs-meta">
                  <div className="servers-prefs-origin">
                    <strong>
                      <bdi>{server.name ?? server.origin}</bdi>
                    </strong>
                    {active && <span className="connect-badge">{msg('Active')}</span>}
                    {server.preset && <span className="connect-badge">{msg('Managed')}</span>}
                  </div>
                  {server.name && <div className="pref-note">{server.origin}</div>}
                  <div className="pref-note">
                    {awaitingReload
                      ? msg('Reload required before connecting. Choose Reload now above.')
                      : server.signedIn && server.user
                        ? msg('Signed in as {name} ({email})', { name: server.user.name, email: server.user.email })
                        : msg('Signed out')}
                  </div>
                </div>
                <div className="servers-prefs-actions">
                  {active ? (
                    <button type="button" className="btn small" disabled={busy} onClick={() => void handleSelect(null)}>
                      {msg('Disconnect')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn small"
                      disabled={busy || awaitingReload}
                      onClick={() => void handleSelect(server)}
                    >
                      {msg('Connect')}
                    </button>
                  )}
                  {server.signedIn ? (
                    <button type="button" className="btn small" disabled={busy} onClick={() => void handleSignOut(server)}>
                      {msg('Sign out')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn small primary"
                      disabled={busy || awaitingReload}
                      onClick={() => void handleSignIn(server)}
                    >
                      {msg('Sign in')}
                    </button>
                  )}
                  {!server.preset && listed && nameOf(server) !== own && (
                    <button type="button" className="btn small" disabled={busy} onClick={() => void handleRemove(server)}>
                      {msg('Remove')}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <HostEntry />
      {desktop()?.join && (
        <p className="servers-prefs-join">
          <button type="button" className="btn small" onClick={requestJoin}>
            {msg('Join a Shared Workspace…')}
          </button>
        </p>
      )}

      {state.managed.canAdd && !allBlocked && (
        <form className="servers-prefs-add" onSubmit={(e) => void handleAdd(e)}>
          <label className="connect-field">
            <span>{msg('Server address')}</span>
            <input
              type="url"
              placeholder="https://review.example.com"
              value={urlInput}
              disabled={busy}
              onChange={(e) => setUrlInput(e.target.value)}
            />
          </label>
          <button type="submit" className="btn primary" disabled={busy || !urlInput.trim()}>
            {msg('Add server')}
          </button>
        </form>
      )}
    </div>
  );
}
