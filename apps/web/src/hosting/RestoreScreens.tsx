// Restoring from a backup (plan 7.3): folder, key, date, what it means, then how it went. And what a
// restore that was left half way needs. The window may be closed at any point: the app keeps how it
// went until a window has shown it.
import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBackupInfo, DesktopBackupStatus, DesktopFileUse, DesktopFolderLabel, DesktopHostBridge, DesktopRestoreOutcome, DesktopWorkspace } from '../desktop/host';
import { formatBytes } from '../offline/storage';
import { ErrorLine, folderText, useRequest, whenText } from './backupParts';
import { codeSaying, noticeText, restoreStepText } from './backupText';
import { nameText } from './BackupFix';

interface Props {
  bridge: DesktopHostBridge;
  status: DesktopBackupStatus;
  refresh: () => Promise<unknown>;
  /** Microsoft’s terms were agreed to in this window: a computer that does not host yet needs that. */
  agreed: boolean;
  onBack: () => void;
  /** To the hosting screens. */
  onLeave: () => void;
}

export function Restore({ bridge, status, refresh, agreed, onBack, onLeave, restoring = false }: Props & { restoring?: boolean }) {
  const [outcome, setOutcome] = useState<DesktopRestoreOutcome | null>();
  const [sent, setSent] = useState(false);
  // A restore is under way before it has a step: hosting is stopping for it.
  const running = sent || restoring || !!status.restoreStep;

  // Asked when the screen opens, and again whenever a restore ends.
  useEffect(() => {
    if (running) return;
    let live = true;
    void bridge.restoreOutcome().then((found) => live && setOutcome(found), () => live && setOutcome(null));
    return () => {
      live = false;
    };
  }, [bridge, running]);

  if (running) return <Running bridge={bridge} status={status} />;
  if (outcome === undefined) return <p role="status">{msg('Loading…')}</p>;
  if (outcome)
    return (
      <Outcome
        bridge={bridge}
        outcome={outcome}
        onSeen={async (then) => {
          await bridge.clearRestoreOutcome();
          setOutcome(null);
          (then === 'hosting' ? onLeave : onBack)();
        }}
      />
    );
  return (
    <Choose
      bridge={bridge}
      agreed={agreed}
      onBack={onBack}
      onRestore={async (input) => {
        setSent(true);
        const result = await bridge.restore(input).catch(() => ({ ok: false as const, code: 'unexpected' as const }));
        await refresh();
        // Refused before it began, it is not kept by the app.
        setOutcome((await bridge.restoreOutcome().catch(() => null)) ?? { at: new Date().toISOString(), kind: 'result', result });
        setSent(false);
      }}
    />
  );
}

function Running({ bridge, status }: { bridge: DesktopHostBridge; status: DesktopBackupStatus }) {
  const [cancelling, setCancelling] = useState(false);
  const now = useRef<HTMLParagraphElement>(null);
  // The button that began this is gone, and the dialog around it may not be drawn again for a while:
  // without the focus inside the dialog, Escape would not close it.
  useEffect(() => {
    const at = document.activeElement;
    if (!now.current?.closest('[role="dialog"]')?.contains(at) || at?.matches(':disabled')) now.current?.focus();
  });
  return (
    <>
      <p ref={now} tabIndex={-1} role="status" className="host-now">
        {restoreStepText(status.restoreStep)}
      </p>
      <progress className="host-progress" aria-label={msg('Restore')} />
      <p>{msg('This can take a long time. You can close this message, but keep redcolumn open.')}</p>
      <div className="actions">
        <button
          type="button"
          className="btn"
          disabled={cancelling || status.restoreStep === 'switching'}
          onClick={() => {
            setCancelling(true);
            void bridge.cancelRestore();
          }}
        >
          {cancelling ? msg('Cancelling…') : msg('Cancel the restore')}
        </button>
      </div>
    </>
  );
}

type Input = Parameters<DesktopHostBridge['restore']>[0];
interface Found {
  store: string;
  backup: DesktopBackupInfo;
}

function Choose({ bridge, agreed, onBack, onRestore }: { bridge: DesktopHostBridge; agreed: boolean; onBack: () => void; onRestore: (input: Input) => Promise<void> }) {
  const [folder, setFolder] = useState<DesktopFolderLabel | null>(null);
  const [key, setKey] = useState('');
  const [found, setFound] = useState<Found[] | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [oldOff, setOldOff] = useState(false);
  const { busy, error, setRefusal, run } = useRequest();

  const choose = async () => {
    const label = await bridge.chooseRestoreFolder().catch(() => null);
    if (!label) return;
    setFolder(label);
    setFound(null);
    setPicked(null);
    setRefusal(null);
  };

  const list = async () => {
    const answer = await run(() => bridge.restorableBackups(key));
    if (!answer) return;
    const all = answer.stores.flatMap((store) => store.backups.map((backup) => ({ store: store.id, backup })));
    // Newest first, whatever set it is in.
    all.sort((a, b) => b.backup.name.localeCompare(a.backup.name));
    setFound(all);
    const usable = all.findIndex((f) => f.backup.status === 'ok');
    setPicked(usable < 0 ? null : usable);
  };

  const chosen = picked === null ? null : found![picked]!;

  if (confirming && chosen)
    return (
      <>
        <p className="host-now">{msg('Restore the backup of {time}?', { time: chosen.backup.createdAt ? whenText(chosen.backup.createdAt) : nameText(chosen.backup.name) })}</p>
        <ul className="host-facts">
          <li>{msg('Hosting stops.')}</li>
          <li>{msg('Everyone has to sign in again.')}</li>
          <li>{msg('What was done after this backup was made is not in it.')}</li>
          <li>{msg('What is hosted on this computer now is kept, and can be put back.')}</li>
          <li>{msg('Two computers must not host the same workspace.')}</li>
        </ul>
        <label className="host-check">
          <input type="checkbox" checked={oldOff} onChange={(e) => setOldOff(e.target.checked)} />
          <span>{msg('No other computer is still hosting this workspace')}</span>
        </label>
        <div className="actions">
          <button type="button" className="btn" autoFocus onClick={() => setConfirming(false)}>
            {msg('Back')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!oldOff}
            onClick={() => void onRestore({ store: chosen.store, name: chosen.backup.name, recoveryKey: key, confirmOldHostOff: oldOff, ...(agreed && { termsAccepted: true }) })}
          >
            {msg('Restore')}
          </button>
        </div>
      </>
    );

  return (
    <>
      <p>{msg('Choose the folder that holds your backups, and type the recovery key you kept.')}</p>
      <div className="host-row">
        <button type="button" className={folder ? 'btn' : 'btn primary'} onClick={() => void choose()}>
          {msg('Choose folder…')}
        </button>
        {folder && <span>{msg('Chosen: {folder}', { folder: folderText(folder) })}</span>}
      </div>
      {folder && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void list();
          }}
        >
          <div className="host-field">
            <label htmlFor="restore-key">{msg('Recovery key')}</label>
            <input
              id="restore-key"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setFound(null);
                setPicked(null);
              }}
            />
          </div>
          <button type="submit" className="btn" disabled={busy || !key.trim()}>
            {msg('Find backups')}
          </button>
        </form>
      )}
      {busy && <p role="status">{msg('Looking…')}</p>}
      <ErrorLine code={error} />
      {found && found.length === 0 && <p role="status">{msg('There are no backups in that folder.')}</p>}
      {found && found.length > 0 && (
        <fieldset className="host-dates">
          <legend>{msg('Which backup?')}</legend>
          {found.map(({ store, backup }, index) => (
            <label key={`${store}/${backup.name}`} className="host-check">
              <input type="radio" name="restore-backup" checked={picked === index} disabled={backup.status !== 'ok'} onChange={() => setPicked(index)} />
              <span>
                {backup.createdAt ? whenText(backup.createdAt) : nameText(backup.name)}
                {backup.status !== 'ok' && <span className="host-hint"> {msg('It cannot be restored.')}</span>}
                {!!(backup.missingFiles || backup.unreadableFiles) && <span className="host-hint"> {msg('Some files were already lost when it was made.')}</span>}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={onBack}>
          {msg('Back')}
        </button>
        <button type="button" className="btn primary" disabled={!chosen} onClick={() => setConfirming(true)}>
          {msg('Continue')}
        </button>
      </div>
    </>
  );
}

function Files({ uses, count }: { uses: DesktopFileUse[] | undefined; count: number | undefined }) {
  if (!uses?.length) return null;
  const more = (count ?? uses.length) - uses.length;
  return (
    <ul className="host-facts">
      {uses.map((use, i) => (
        <li key={i}>{use.document ? msg('{document} in the project {project}', { document: use.document, project: use.project }) : msg('A file in the project {project}', { project: use.project })}</li>
      ))}
      {more > 0 && <li>{msg('{count, plural, one {And # more.} other {And # more.}}', { count: more })}</li>}
    </ul>
  );
}

function Outcome({ bridge, outcome, onSeen }: { bridge: DesktopHostBridge; outcome: DesktopRestoreOutcome; onSeen: (then: 'backups' | 'hosting') => Promise<void> }) {
  const [starting, setStarting] = useState(false);
  const result = outcome.kind === 'result' ? outcome.result : null;
  const worked = outcome.kind === 'resumed' || !!result?.ok;
  const start = () => {
    setStarting(true);
    void bridge.start().catch(() => null).then(() => onSeen('hosting'));
  };
  return (
    <>
      {result?.ok && (
        <>
          <p role="status" className="host-now">
            {msg('The backup of {time} has been restored.', { time: whenText(result.madeAt) })}
          </p>
          <ul className="host-facts">
            {result.notices.map((notice) => noticeText(notice) && <li key={notice}>{noticeText(notice)}</li>)}
          </ul>
          <Files uses={result.missing} count={result.missingCount} />
          <Files uses={result.unreadable} count={result.unreadableCount} />
          {result.admins.length > 0 && (
            <>
              <p>{msg('These people can administer it. Check that each of them still should:')}</p>
              <ul className="host-facts">
                {result.admins.map((admin) => (
                  <li key={admin.email}>{msg('{name} ({email})', { name: admin.name, email: admin.email })}</li>
                ))}
                {(result.adminCount ?? 0) > result.admins.length && <li>{msg('{count, plural, one {And # more.} other {And # more.}}', { count: result.adminCount! - result.admins.length })}</li>}
              </ul>
            </>
          )}
          {!result.backups.ok && <p className="host-warning">{msg('Backups are not being made of it yet. {reason}', { reason: codeSaying(result.backups.code).text })}</p>}
          <p>{msg('Hosting is stopped until you start it.')}</p>
        </>
      )}
      {result && !result.ok && (
        <>
          <p role="alert" className="host-error">
            {result.code === 'cancelled' ? msg('The restore was cancelled. Nothing was changed.') : msg('The restore did not work. {reason}', { reason: codeSaying(result.code).text })}
          </p>
          {result.needed !== undefined && <p>{msg('It needs {size} of free space.', { size: formatBytes(result.needed) })}</p>}
        </>
      )}
      {outcome.kind === 'resumed' && (
        <p role="status" className="host-now">
          {msg('The restore was finished when redcolumn started again. Everyone has to sign in again, and work done after the backup is not in it.')}
        </p>
      )}
      {outcome.kind === 'interrupted' && (
        <p role="status" className="host-now">
          {msg('redcolumn closed before the restore was finished. Nothing was changed. You can restore again.')}
        </p>
      )}
      <div className="actions">
        <button type="button" className={worked ? 'btn' : 'btn primary'} onClick={() => void onSeen('backups')}>
          {msg('Done')}
        </button>
        {worked && (
          <button type="button" className="btn primary" disabled={starting} onClick={start}>
            {msg('Start hosting')}
          </button>
        )}
      </div>
    </>
  );
}

type Choice = DesktopWorkspace & { kind: 'current' | 'restored' | 'previous' };

function kindText(kind: Choice['kind']): string {
  switch (kind) {
    case 'current':
      return msg('What is in place now');
    case 'restored':
      return msg('The restored copy');
    case 'previous':
      return msg('What was there before the restore');
  }
}

export const workspaceText = ({ label, date, bytes }: DesktopWorkspace): string =>
  msg('{name}, {date}, {size}', { name: label ?? msg('A workspace with no name'), date: date ? whenText(date) : msg('no date'), size: formatBytes(bytes) });

/** Under its name. */
export const dateAndSize = ({ date, bytes }: DesktopWorkspace): string => msg('{date}, {size}', { date: date ? whenText(date) : msg('no date'), size: formatBytes(bytes) });

export function Unfinished({ bridge, status, refresh, onBack }: Omit<Props, 'agreed' | 'onLeave'>) {
  const [choices, setChoices] = useState<Choice[]>([]);
  const [finished, setFinished] = useState(false);
  const { busy, error, run } = useRequest();
  const load = useCallback(() => bridge.restoreChoices().then((answer) => setChoices(answer.ok ? answer.workspaces : []), () => {}), [bridge]);

  useEffect(() => void load(), [load]);

  const after = async (work: () => ReturnType<DesktopHostBridge['finishRestore']>) => {
    if (await run(work)) setFinished(true);
    await load();
    await refresh();
  };

  if (finished && !status.restoreUnfinished)
    return (
      <>
        <p role="status">{msg('The restore is finished. Hosting is stopped until you start it.')}</p>
        <div className="actions">
          <button type="button" className="btn primary" onClick={onBack}>
            {msg('Done')}
          </button>
        </div>
      </>
    );
  return (
    <>
      <p>{msg('A restore was not finished, so hosting cannot run. Nothing has been deleted.')}</p>
      {choices.length > 0 ? (
        <>
          <p>{msg('redcolumn cannot tell how far it got. Choose what to host:')}</p>
          <ul className="host-list">
            {choices.map((choice) => (
              <li key={choice.id}>
                <strong>{kindText(choice.kind)}</strong>
                <span>{workspaceText(choice)}</span>
                {choice.whole ? (
                  <button type="button" className="btn small" disabled={busy} onClick={() => void after(() => bridge.chooseRestore(choice.id))}>
                    {msg('Host this one')}
                  </button>
                ) : (
                  <span className="host-hint">{msg('It is not complete, so it cannot be hosted.')}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>{msg('Restart the computer if this keeps failing, then try again.')}</p>
      )}
      <ErrorLine code={error} />
      <div className="actions">
        <button type="button" className="btn" onClick={onBack}>
          {msg('Back')}
        </button>
        {choices.length === 0 && (
          <button type="button" className="btn primary" disabled={busy} onClick={() => void after(() => bridge.finishRestore())}>
            {msg('Finish the restore')}
          </button>
        )}
      </div>
    </>
  );
}
