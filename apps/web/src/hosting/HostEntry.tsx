import './hostEntry.css';
import { msg } from '@nb/i18n';
import { hostBridge, openHosting } from './bridge';

/** The way in from the Projects tab and Preferences › Servers. Nothing where hosting is not offered. */
export function HostEntry() {
  if (!hostBridge()) return null;
  return (
    <div className="host-entry">
      <button type="button" className="btn small" onClick={openHosting}>
        {msg('Host on This Computer…')}
      </button>
    </div>
  );
}
