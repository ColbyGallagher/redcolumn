import { settings, type Settings } from '../settings/settings';
import type { RedcolumnDesktop } from './host';

/** The hot folder's timing as the desktop app takes it, from Preferences › Import/Export › Hot Folder. */
export function hotFolderTiming(s: Pick<Settings, 'hotFolderSettleSeconds' | 'hotFolderPollSeconds'>): { settleSeconds: number; pollSeconds: number } {
  return { settleSeconds: s.hotFolderSettleSeconds, pollSeconds: s.hotFolderPollSeconds };
}

/** Tells the desktop app the hot folder's timing now and whenever Preferences change it. */
export function installHotFolderTiming(host: Pick<RedcolumnDesktop, 'setHotFolderTiming'> | null, source: Pick<typeof settings, 'get' | 'subscribe'> = settings): void {
  if (!host?.setHotFolderTiming) return;
  let sent = '';
  const sync = () => {
    const timing = hotFolderTiming(source.get());
    const key = `${timing.settleSeconds}:${timing.pollSeconds}`;
    if (key === sent) return;
    sent = key;
    host.setHotFolderTiming?.(timing);
  };
  sync();
  source.subscribe(sync);
}
