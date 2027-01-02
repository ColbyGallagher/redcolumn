import { FormField } from './FormField';
import { msg } from '@nb/i18n';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { desktop } from '../desktop/host';
import { serverDirectory, useServerDirectory } from '../review/serverDirectory';
import type { ServerGroup } from '../review/serverGroups';
import { OVERVIEW } from '../review/serverViews';
import { serverWorkspace } from '../review/serverWorkspace';
import { settleDraftsBeforeSignOut } from '../review/signOutDrafts';
import { changeServer, showOnceSignedIn } from '../review/switchServer';
import { serverLabel, stateText, useServerGroups } from '../review/useServerGroups';
import { askToRemove } from './askToRemove';
import { onServerChooserRequested } from './chooserRequest';
import { notifyDesktopServerChanged } from './desktopServer';
import { requestJoin } from './joinRequest';
import { lastAccount } from './lastAccounts';
import { ReloadNotice } from './ReloadNotice';
import { removeServer } from './signOutServer';
import './connect.css';
import '../review/review.css';

interface Props {
  /** A server has been chosen: the Projects panel, where its sign-in or its projects are, is brought up. */
  onChosen: () => void;
}

/** Choose a server: those used before, then the ways to add one. The desktop app only. */
export function ServerChooser({ onChosen }: Props) {
  const [open, setOpen] = useState(false);
  useEffect(
    () =>
      onServerChooserRequested(() => {
        setOpen(true);
        void serverDirectory()?.refresh();
      }),
    [],
  );
  return open ? <ChooserDialog onClose={() => setOpen(false)} onChosen={onChosen} /> : null;
}

function ChooserDialog({ onClose, onChosen }: Props & { onClose: () => void }) {
  const bridge = desktop()?.servers;
  const groups = useServerGroups();
  const { managed, servers } = useServerDirectory();
  const [adding, setAdding] = useState(false);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  /** The question before Remove is up: Escape is its own. */
  const asking = useRef(false);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const box = dialog.current;
    (box?.querySelector<HTMLElement>('.server-choice:not(:disabled)') ?? box?.querySelector<HTMLElement>('button'))?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || asking.current) return;
      e.preventDefault();
      e.stopPropagation();
      close.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      before?.focus();
    };
  }, []);

  const keepFocusIn = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    const all = [...(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input') ?? [])];
    const edge = e.shiftKey ? all[0] : all[all.length - 1];
    if (document.activeElement !== edge) return;
    e.preventDefault();
    (e.shiftKey ? all[all.length - 1] : all[0])?.focus();
  };

  if (!bridge) return null;

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : msg('Could not switch server.'));
    } finally {
      setBusy(false);
    }
  };

  const choose = (group: ServerGroup) =>
    run(async () => {
      if (!(await changeServer(group.key, serverLabel(group)))) return;
      // Still signed in: straight in. Otherwise the panel and the main area ask to sign in to it.
      if (group.user && group.state !== 'signed-out') showOnceSignedIn(serverWorkspace, group.key, OVERVIEW);
      onClose();
      onChosen();
    });

  const remove = async (group: ServerGroup, button: HTMLElement) => {
    if (busy || asking.current) return;
    asking.current = true;
    const yes = await askToRemove(serverLabel(group));
    asking.current = false;
    if (!yes) return button.focus();
    await run(async () => {
      const removed = await removeServer({ key: group.key, userId: group.user?.id ?? null }, serverWorkspace, bridge, () =>
        settleDraftsBeforeSignOut(serverWorkspace),
      );
      if (!removed) return;
      if (removed.wasHere) notifyDesktopServerChanged(removed.state);
      await serverDirectory()?.refresh();
      dialog.current?.querySelector<HTMLElement>('button')?.focus();
    });
  };

  const add = (e: FormEvent) => {
    e.preventDefault();
    const raw = address.trim();
    if (!raw) return;
    void run(async () => {
      await bridge.add(raw);
      setAddress('');
      setAdding(false);
      await serverDirectory()?.refresh();
    });
  };

  const canAdd = !!managed?.canAdd && !(managed.allowedServers && managed.allowedServers.length === 0);
  const preset = new Set(servers.filter((s) => s.preset).map((s) => s.origin));
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={dialog}
        className="modal server-chooser"
        role="dialog"
        aria-modal="true"
        aria-labelledby="server-chooser-title"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={keepFocusIn}
      >
        <h3 id="server-chooser-title">{msg('Choose a server')}</h3>
        {error && (
          <div className="connect-error" role="alert">
            {error}
          </div>
        )}
        {groups.some((g) => g.state === 'needs-reload') && <ReloadNotice />}
        {groups.length === 0 ? (
          <p className="connect-muted">{msg('No review servers configured.')}</p>
        ) : (
          <ul className="server-choices">
            {groups.map((group) => {
              const email = group.user?.email ?? lastAccount(group.key);
              return (
                <li key={group.key}>
                  <button
                    type="button"
                    className="server-choice"
                    aria-current={group.selected ? 'true' : undefined}
                    disabled={busy || group.state === 'needs-reload'}
                    onClick={() => void choose(group)}
                  >
                    <strong>
                      <bdi>{group.name}</bdi>
                    </strong>
                    <span>
                      <bdi>{group.address}</bdi>
                    </span>
                    {group.thisComputer && <span>{msg('Hosted on this computer')}</span>}
                    {email && group.state !== 'signed-in' && (
                      <span>
                        <bdi>{email}</bdi>
                      </span>
                    )}
                    <span>{stateText(group)}</span>
                  </button>
                  {/* This computer's own goes by way of hosting, or it could not be reached to manage it. */}
                  {!preset.has(group.origin) && !group.thisComputer && (
                    <button
                      type="button"
                      className="btn small"
                      disabled={busy}
                      aria-label={msg('Remove {name}', { name: serverLabel(group) })}
                      onClick={(e) => void remove(group, e.currentTarget)}
                    >
                      {msg('Remove')}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {adding && (
          <form className="servers-prefs-add" onSubmit={add}>
            <FormField label={msg('Server address')} autoFocus type="url" autoComplete="url" placeholder="https://review.example.com" value={address} disabled={busy} onChange={setAddress} />
            <button type="submit" className="btn primary" disabled={busy || !address.trim()}>
              {msg('Add server')}
            </button>
          </form>
        )}
        <div className="connect-actions server-chooser-actions">
          {desktop()?.join && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                onClose();
                requestJoin();
              }}
            >
              {msg('Join with an invite link…')}
            </button>
          )}
          {canAdd && !adding && (
            <button type="button" className="btn" onClick={() => setAdding(true)}>
              {msg('Add a server by address…')}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            {msg('Close')}
          </button>
        </div>
      </div>
    </div>
  );
}
