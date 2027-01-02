// Beside the invite form of this computer's own server: an invite is no use while others cannot reach it.
import { useEffect, useRef } from 'react';
import type { DesktopHostBridge } from '../desktop/host';
import { networkTrouble } from './attention';
import { AttentionNotice } from './AttentionNotice';
import { hostBridge } from './bridge';
import { useHostNetwork } from './useHostNetwork';
import { useHostState } from './useHostState';

interface Props {
  /** `host:<hostId>` of the server the invite is for. Nothing is said where it is another computer's. */
  server: string;
  /** Others can reach it now. */
  onOpened: () => void;
}

export function InviteNetworkWarning(props: Props) {
  const bridge = hostBridge();
  return bridge ? <Warning bridge={bridge} {...props} /> : null;
}

function Warning({ bridge, server, onOpened }: Props & { bridge: DesktopHostBridge }) {
  const [state] = useHostState(bridge);
  const controls = useHostNetwork(bridge, state);
  const trouble = state?.server === server ? networkTrouble(state) : null;
  const before = useRef(trouble);
  useEffect(() => {
    if (before.current && !trouble) onOpened();
    before.current = trouble;
  }, [trouble, onOpened]);
  if (!trouble) return null;
  return <AttentionNotice items={[{ id: 'network', certain: trouble === 'certain' }]} controls={controls} onFix={() => {}} sayAnswer />;
}
