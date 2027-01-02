// The workspaces that restores set aside (plan 7.3): put one back, or delete it by name.
import { msg } from '@nb/i18n';
import { useCallback, useEffect, useState } from 'react';
import type { DesktopHostBridge, DesktopWorkspace } from '../desktop/host';
import { ErrorLine, useRequest, whenText } from './backupParts';
import { loseKeyLabel } from './removeText';
import { dateAndSize } from './RestoreScreens';

export function SetAside({ bridge, onBack }: { bridge: DesktopHostBridge; onBack: () => void }) {
  const [workspaces, setWorkspaces] = useState<DesktopWorkspace[] | null>(null);
  const [asking, setAsking] = useState<{ id: string; what: 'put_back' | 'delete' } | null>(null);
  const [done, setDone] = useState('');
  const [lose, setLose] = useState(false);
  const { busy, error, run } = useRequest();
  const load = useCallback(
    () => bridge.setAsideWorkspaces().then((answer) => setWorkspaces(answer.ok ? answer.workspaces : []), () => setWorkspaces([])),
    [bridge],
  );

  useEffect(() => void load(), [load]);

  const ask = (next: typeof asking) => {
    setAsking(next);
    setLose(false);
  };
  const act = async (id: string, what: 'put_back' | 'delete') => {
    const withKey = lose;
    ask(null);
    setDone('');
    const answer = await run(() => (what === 'delete' ? (withKey ? bridge.deleteSetAsideWorkspace(id, true) : bridge.deleteSetAsideWorkspace(id)) : bridge.putBackWorkspace(id)));
    if (answer) setDone(what === 'delete' ? msg('Deleted.') : msg('It has been put back. Hosting is stopped until you start it.'));
    await load();
  };

  return (
    <>
      <p>{msg('What a restore replaced, and data kept when hosting was removed, is listed here.')}</p>
      <p role="status">{done}</p>
      <ErrorLine code={error} />
      {workspaces === null && <p role="status">{msg('Loading…')}</p>}
      {workspaces?.length === 0 && <p>{msg('Nothing is set aside.')}</p>}
      {!!workspaces?.length && (
        <ul className="host-list">
          {workspaces.map((workspace) => {
            const name = workspace.label ?? msg('A workspace with no name');
            const question = asking?.id === workspace.id ? asking.what : null;
            return (
              <li key={workspace.id}>
                <strong>{name}</strong>
                <span>{dateAndSize(workspace)}</span>
                {!workspace.whole && <span className="host-hint">{msg('It is not complete, so it cannot be put back.')}</span>}
                {question ? (
                  <div role="group" aria-label={name}>
                    <p>
                      {question === 'delete'
                        ? msg('Delete {name} from {date} for good? It cannot be got back.', { name, date: workspace.date ? whenText(workspace.date) : msg('no date') })
                        : msg('Put {name} back? Hosting stops. What is hosted now is set aside in its place.', { name })}
                    </p>
                    {question === 'delete' && workspace.unconfirmedKey && (
                      <>
                        <p className="host-warning">{msg('It holds the only copy of the recovery key for its backups. If you delete it, its backups could never be opened. To keep them, put it back and confirm the key first.')}</p>
                        <label className="host-check">
                          <input type="checkbox" checked={lose} onChange={(e) => setLose(e.target.checked)} />
                          <span>{loseKeyLabel()}</span>
                        </label>
                      </>
                    )}
                    <span className="host-row">
                      <button type="button" className="btn small" autoFocus onClick={() => ask(null)}>
                        {msg('Cancel')}
                      </button>
                      <button type="button" className="btn small" disabled={busy || (question === 'delete' && !!workspace.unconfirmedKey && !lose)} onClick={() => void act(workspace.id, question)}>
                        {question === 'delete' ? msg('Delete {name}', { name }) : msg('Put it back')}
                      </button>
                    </span>
                  </div>
                ) : (
                  <span className="host-row">
                    {workspace.whole && (
                      <button type="button" className="btn small" disabled={busy} onClick={() => ask({ id: workspace.id, what: 'put_back' })}>
                        {msg('Put back…')}
                      </button>
                    )}
                    <button type="button" className="btn small" disabled={busy} onClick={() => ask({ id: workspace.id, what: 'delete' })}>
                      {msg('Delete…')}
                    </button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={onBack}>
          {msg('Back')}
        </button>
      </div>
    </>
  );
}
