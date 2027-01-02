// What the person chooses about hosting on this computer. The main process keeps the answers.
import { msg } from '@nb/i18n';
import { useEffect, useState } from 'react';
import type { DesktopHostBridge, DesktopHostSettings } from '../desktop/host';
import { refusalText } from './SetupScreens';

export function HostOptions({ bridge }: { bridge: DesktopHostBridge }) {
  const [settings, setSettings] = useState<DesktopHostSettings | null>(null);
  useEffect(() => {
    let live = true;
    void bridge.settings().then((found) => live && setSettings(found));
    return () => void (live = false);
  }, [bridge]);
  if (!settings) return null;
  return (
    <div>
      <label className="host-check">
        <input type="checkbox" checked={settings.keepAwake} onChange={(e) => void bridge.setKeepAwake(e.target.checked).then(setSettings)} />
        {msg('Keep this computer awake while hosting')}
      </label>
      <p className="host-hint">{msg('Closing a laptop’s lid may still put it to sleep.')}</p>
      {settings.startAtSignIn === null ? (
        <p className="host-hint">{msg('Starting when you sign in to Windows is offered in the installed app only.')}</p>
      ) : (
        <label className="host-check">
          <input type="checkbox" checked={settings.startAtSignIn} onChange={(e) => void bridge.setStartAtSignIn(e.target.checked).then(setSettings)} />
          {msg('Start hosting when I sign in to Windows')}
        </label>
      )}
      {settings.refused && (
        <p className="host-warning" role="alert">
          {refusalText(settings.refused)}
        </p>
      )}
    </div>
  );
}
