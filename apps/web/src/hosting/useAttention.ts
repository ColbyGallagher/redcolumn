import { useEffect, useState } from 'react';
import type { DesktopBackupStatus, DesktopHostBridge, DesktopHostState } from '../desktop/host';
import { attentionList, type Attention } from './attention';
import { useOnlyThisComputer } from './onlyThisComputer';

/** Said when the hosting window closes: what was done there can be told by no other event. */
export const HOSTING_LOOK_AGAIN = 'nb-host-look-again';

/** What needs the host's attention now (attention.ts). `look`: changes when the backups are to be asked about again. */
export function useAttention(bridge: DesktopHostBridge, state: DesktopHostState | null, look: unknown = null): { items: Attention[]; onlyHere: boolean } {
  const [backup, setBackup] = useState<DesktopBackupStatus | null>(null);
  const onlyHere = useOnlyThisComputer();
  const setUp = !!state && state.phase !== 'not-set-up';
  useEffect(() => {
    if (!setUp) return setBackup(null);
    let live = true;
    const ask = () =>
      void bridge.backupStatus().then(
        (found) => live && setBackup(found),
        () => {},
      );
    ask();
    // Not at each step of a backup, only when it ends.
    const off = bridge.onBackupChange((activity) => !activity.backup && !activity.restore && ask());
    window.addEventListener('focus', ask);
    window.addEventListener(HOSTING_LOOK_AGAIN, ask);
    return () => {
      live = false;
      off();
      window.removeEventListener('focus', ask);
      window.removeEventListener(HOSTING_LOOK_AGAIN, ask);
    };
  }, [bridge, setUp, state?.phase, look]);
  return { items: attentionList(state, backup, onlyHere), onlyHere };
}
