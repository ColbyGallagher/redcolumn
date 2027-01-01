import { msg } from '@nb/i18n';
import { useEffect, useState } from 'react';
import { onDesktopServerChanged } from '../connect/desktopServer';
import { onJoinChanged } from '../connect/joinRequest';
import { desktop, type DesktopServersState } from '../desktop/host';
import { serverChoices } from './serverChoices';
import { serverWorkspace } from './serverWorkspace';
import { changeServer } from './switchServer';
import { useServerWorkspace } from './useServerWorkspace';

/** While the server chosen cannot be reached: the others listed, and Disconnect, without Preferences. */
export function ServerSwitch() {
  const state = useServerWorkspace(serverWorkspace);
  const [list, setList] = useState<DesktopServersState | null>(null);
  const [failed, setFailed] = useState(false);
  const away = serverChoices(state, null) !== null;
  const servers = desktop()?.servers;

  useEffect(() => {
    if (!away || !servers) return;
    let live = true;
    const look = () =>
      void servers.list().then(
        (found) => live && setList(found),
        () => undefined,
      );
    look();
    const offs = [onJoinChanged(look), onDesktopServerChanged(look)];
    return () => {
      live = false;
      offs.forEach((off) => off());
    };
  }, [away, servers]);

  const choices = serverChoices(state, list);
  if (!choices || !servers) return null;
  const go = (name: string | null, label = '') => {
    setFailed(false);
    void changeServer(name, label).catch(() => setFailed(true));
  };
  return (
    <>
      {choices.map((choice) => (
        <button key={choice.name} type="button" className="btn small" disabled={choice.waiting} onClick={() => go(choice.name, choice.label)}>
          {msg('Connect to {server}', { server: choice.label })}
        </button>
      ))}
      <button type="button" className="btn small" onClick={() => go(null)}>
        {msg('Disconnect')}
      </button>
      {failed && (
        <div className="connect-error" role="alert">
          {msg('Could not switch server.')}
        </div>
      )}
    </>
  );
}
