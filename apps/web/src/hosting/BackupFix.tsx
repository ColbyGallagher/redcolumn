// The ways out that need a screen of their own: checking the backups, files a backup had to leave out,
// and backups that appeared or went by themselves.
import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBackupStatus, DesktopHostBridge, DesktopShownFile } from '../desktop/host';
import { ErrorLine, useRequest, whenText } from './backupParts';
import { codeSaying, progressText, timeInName } from './backupText';

interface Props {
  bridge: DesktopHostBridge;
  status: DesktopBackupStatus;
  refresh: () => Promise<unknown>;
  onBack: () => void;
}

export const nameText = (name: string): string => {
  const time = timeInName(name);
  return time ? whenText(time) : msg('A backup with no date');
};

/** Of one backup: the general words for these would send the person to the check they are reading. */
const problemText = (problem: string) =>
  problem === 'damaged' || problem === 'missing' ? msg('Part of it is damaged or gone, so it cannot be restored.') : codeSaying(problem).text;

interface Checked {
  backups: { name: string; problem: string | null }[];
  damaged: number;
  missing: number;
}

export function BackupCheck({ bridge, status, refresh, onBack }: Props) {
  const [result, setResult] = useState<Checked | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const { busy, error, run } = useRequest();
  const started = useRef(false);

  const check = useCallback(async () => {
    setResult(null);
    const answer = await run(() => bridge.checkBackups());
    if (answer) setResult(answer);
    await refresh();
  }, [bridge, run, refresh]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void check();
  }, [check]);

  const remove = async (name: string) => {
    setRemoving(null);
    if (await run(() => bridge.removeBackup(name))) await check();
  };

  const bad = result?.backups.filter((b) => b.problem) ?? [];
  return (
    <>
      {busy && !result && <p role="status">{msg('Reading every backup. This can take a while.')}</p>}
      <ErrorLine code={error} />
      {result && (
        <div role="status">
          {bad.length === 0 ? (
            <p className="host-now">
              {msg('{count, plural, one {# backup was checked. It can be restored.} other {# backups were checked. All of them can be restored.}}', { count: result.backups.length })}
            </p>
          ) : (
            <p className="host-now">{msg('{bad} of {total} backups have a problem.', { bad: bad.length, total: result.backups.length })}</p>
          )}
        </div>
      )}
      {bad.length > 0 && (
        <>
          <p>{msg('Back up now to make a good one. A backup that cannot be used can then be removed.')}</p>
          <ul className="host-list">
            {bad.map((backup) => (
              <li key={backup.name}>
                <strong>{nameText(backup.name)}</strong>
                <span>{problemText(backup.problem!)}</span>
                {removing === backup.name ? (
                  <span className="host-row">
                    <span>{msg('Remove this backup for good?')}</span>
                    <button type="button" className="btn small" autoFocus onClick={() => setRemoving(null)}>
                      {msg('Keep it')}
                    </button>
                    <button type="button" className="btn small" disabled={busy} onClick={() => void remove(backup.name)}>
                      {msg('Remove')}
                    </button>
                  </span>
                ) : (
                  <button type="button" className="btn small" disabled={busy} onClick={() => setRemoving(backup.name)}>
                    {msg('Remove this backup…')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={onBack}>
          {msg('Back')}
        </button>
        {busy && !result ? (
          <button type="button" className="btn" onClick={() => void bridge.cancelBackupCheck()}>
            {msg('Cancel the check')}
          </button>
        ) : (
          <button type="button" className="btn" disabled={busy} onClick={() => void check()}>
            {msg('Check again')}
          </button>
        )}
        {bad.length > 0 && (
          <button type="button" className="btn primary" disabled={busy || status.running} onClick={() => void run(() => bridge.backUpNow()).then((ok) => ok && check())}>
            {status.running ? progressText(status.progress) : msg('Back up now')}
          </button>
        )}
      </div>
    </>
  );
}

const usesText = ({ uses }: DesktopShownFile) =>
  uses.map((use) => (use.document ? msg('{document} in the project {project}', { document: use.document, project: use.project }) : msg('A file in the project {project}', { project: use.project })));

export function LeftOutFiles({ bridge, status, refresh, onBack }: Props) {
  const { busy, error, run } = useRequest();
  const [accepted, setAccepted] = useState(false);
  const waiting = status.filesLeftOut.filter((f) => !f.accepted);
  const updateWaits = !!status.updateRefused;

  const accept = async () => {
    // Exactly the entries that were shown: the app refuses when one has changed since.
    const shown = waiting.map(({ sha256, reason, uses }) => ({ sha256, reason, uses }));
    if (await run(() => bridge.acceptLeftOut(shown))) {
      setAccepted(true);
      if (updateWaits) await bridge.retry().catch(() => null);
    }
    await refresh();
  };

  return (
    <>
      {status.filesLeftOut.length === 0 ? (
        <p role="status">{msg('No files are left out of the backups now.')}</p>
      ) : (
        <>
          <p>{msg('These files are part of your projects, but could not be copied. Backups are made without them: after a restore, these would not open.')}</p>
          <p>{msg('If you can get a file back, or close the program that is using it, then back up again. If it cannot be had back, you can go on without it.')}</p>
          <ul className="host-list">
            {status.filesLeftOut.map((file) => (
              <li key={file.sha256}>
                <strong>{file.reason === 'missing' ? msg('Missing') : msg('Cannot be read')}</strong>
                {usesText(file).map((use, i) => (
                  <span key={i}>{use}</span>
                ))}
                {file.accepted && <span className="host-hint">{msg('You chose to go on without this one.')}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      <ErrorLine code={error} />
      {accepted && <p role="status">{msg('Backups go on without these files.')}</p>}
      <div className="actions">
        <button type="button" className="btn" onClick={onBack}>
          {msg('Back')}
        </button>
        {status.filesLeftOut.length > 0 && (
          <button type="button" className="btn" disabled={busy || status.running} onClick={() => void run(() => bridge.backUpNow()).then(refresh)}>
            {status.running ? progressText(status.progress) : msg('Back up now')}
          </button>
        )}
        {waiting.length > 0 && (
          <button type="button" className="btn" disabled={busy || status.running} onClick={() => void accept()}>
            {msg('Go on without these files')}
          </button>
        )}
      </div>
    </>
  );
}

export function UnknownBackups({ bridge, status, refresh, onBack }: Props) {
  const { busy, error, run } = useRequest();
  const { unknownBackups: unknown, goneBackups: gone } = status;
  const list = (names: string[]) => (
    <ul className="host-list">
      {names.map((name) => (
        <li key={name}>{nameText(name)}</li>
      ))}
    </ul>
  );
  return (
    <>
      {unknown.length > 0 && (
        <>
          <p>{msg('These backups are in the folder, but this computer did not make them. Another computer may be using the same folder. Two computers must not.')}</p>
          {list(unknown)}
        </>
      )}
      {gone.length > 0 && (
        <>
          <p>{msg('These backups were made, but are no longer in the folder. Someone or something removed them.')}</p>
          {list(gone)}
        </>
      )}
      {unknown.length + gone.length === 0 ? (
        <p role="status">{msg('There is nothing left to decide.')}</p>
      ) : (
        <p>{msg('If this is as it should be, say so. redcolumn then looks after the backups that are there, and clears away old ones again.')}</p>
      )}
      <ErrorLine code={error} />
      <div className="actions">
        <button type="button" className="btn" onClick={onBack}>
          {msg('Back')}
        </button>
        {unknown.length + gone.length > 0 && (
          <button type="button" className="btn" disabled={busy} onClick={() => void run(() => bridge.decideBackups([...unknown, ...gone])).then(refresh)}>
            {msg('This is as it should be')}
          </button>
        )}
      </div>
    </>
  );
}
