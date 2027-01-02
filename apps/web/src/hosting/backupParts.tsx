// What the backup screens share: the status kept current, one request at a time, and how a folder and a
// time are written.
import { formattingLocale, msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBackupCode, DesktopBackupStatus, DesktopFolderLabel, DesktopHostBridge } from '../desktop/host';
import { codeSaying } from './backupText';

export const whenText = (time: string | Date): string =>
  new Date(time).toLocaleString(formattingLocale(), { dateStyle: 'medium', timeStyle: 'short' });

export function folderText({ name, drive, network }: DesktopFolderLabel): string {
  const where = network ? msg('on the network') : drive;
  if (!name) return where ?? msg('a folder');
  return where ? msg('{folder} ({where})', { folder: name, where }) : name;
}

/** `null` until the first answer. Progress comes with the activity; the rest is asked for again. */
export function useBackups(bridge: DesktopHostBridge) {
  const [status, setStatus] = useState<DesktopBackupStatus | null>(null);
  const live = useRef(true);
  const refresh = useCallback(
    () => bridge.backupStatus().then((found) => {
      if (live.current) setStatus(found);
      return found;
    }),
    [bridge],
  );
  useEffect(() => {
    live.current = true;
    let last = '';
    void refresh();
    const off = bridge.onBackupChange((activity) => {
      setStatus((s) => s && { ...s, running: !!activity.backup, progress: activity.backup, restoreStep: activity.restore });
      // A new step, and the end of the work, can change everything else.
      const step = `${activity.backup?.step} ${activity.restore}`;
      if (step !== last) void refresh();
      last = step;
    });
    // Hosting starting or stopping changes what can be done, and makes and ends backups.
    const offState = bridge.onChange(() => void refresh());
    return () => {
      live.current = false;
      off();
      offState();
    };
  }, [bridge, refresh]);
  return [status, refresh] as const;
}

/** One request at a time, and the code it was refused with. */
export function useRequest() {
  const [busy, setBusy] = useState(false);
  const [error, setRefusal] = useState<DesktopBackupCode | null>(null);
  const run = useCallback(async <T extends { ok: boolean }>(work: () => Promise<T>): Promise<Extract<T, { ok: true }> | null> => {
    setBusy(true);
    setRefusal(null);
    try {
      const answer = await work();
      if (answer.ok) return answer as Extract<T, { ok: true }>;
      setRefusal((answer as unknown as { code: DesktopBackupCode }).code);
    } catch {
      setRefusal('unexpected');
    } finally {
      setBusy(false);
    }
    return null;
  }, []);
  return { busy, error, setRefusal, run };
}

export function ErrorLine({ code }: { code: DesktopBackupCode | null }) {
  return code ? (
    <p className="host-error" role="alert">
      {codeSaying(code).text}
    </p>
  ) : null;
}
