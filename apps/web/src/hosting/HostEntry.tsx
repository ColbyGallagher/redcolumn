import './hostEntry.css';
import './attention.css';
import { useId } from 'react';
import type { DesktopHostBridge } from '../desktop/host';
import { entryLabel } from './attention';
import { AttentionNotice } from './AttentionNotice';
import { hostBridge, openHosting } from './bridge';
import { setOnlyThisComputer } from './onlyThisComputer';
import { useAttention } from './useAttention';
import { useHostNetwork } from './useHostNetwork';
import { useHostState } from './useHostState';

/** The way in from the Projects tab and Preferences › Servers. Nothing where hosting is not offered. */
export function HostEntry() {
  const bridge = hostBridge();
  return bridge ? <Entry bridge={bridge} /> : null;
}

function Entry({ bridge }: { bridge: DesktopHostBridge }) {
  const [state] = useHostState(bridge);
  const controls = useHostNetwork(bridge, state);
  const { items } = useAttention(bridge, state);
  const notice = useId();
  const running = state?.phase === 'running' || state?.phase === 'backing-up';
  return (
    <div className="host-entry">
      {/* The rest is seen to in the hosting window. */}
      <AttentionNotice id={notice} items={items} controls={controls} onFix={openHosting} onOnlyThisComputer={() => setOnlyThisComputer(true)} sayAnswer />
      <button type="button" className="btn" aria-describedby={items.length ? notice : undefined} onClick={openHosting}>
        {running && <span className="host-entry-running" aria-hidden="true" />}
        {entryLabel(state)}
        {items.length > 0 && (
          <span className="host-entry-mark" aria-hidden="true">
            !
          </span>
        )}
      </button>
    </div>
  );
}
