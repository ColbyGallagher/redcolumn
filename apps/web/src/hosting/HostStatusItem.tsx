import { msg } from '@nb/i18n';
import type { DesktopHostBridge } from '../desktop/host';
import { openHosting } from './bridge';
import { statusItem } from './statusItem';
import { useHostState } from './useHostState';

/** The status bar's note that this computer is hosting, which opens the hosting window. */
export function HostStatusItem({ bridge }: { bridge: DesktopHostBridge }) {
  const [state] = useHostState(bridge);
  const item = state && statusItem(state);
  if (!item) return null;
  return (
    // The text is announced as it changes; the button's own role would otherwise hide that.
    <span className="status-hosting" role="status">
      <button type="button" className={`status-toggle on${item.problem ? ' problem' : ''}`} title={msg('{state} (open the hosting window)', { state: item.text })} onClick={openHosting}>
        {item.text}
      </button>
    </span>
  );
}
