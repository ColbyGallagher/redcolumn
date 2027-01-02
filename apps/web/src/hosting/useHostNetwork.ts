import { useEffect, useState } from 'react';
import type { DesktopHostAllow, DesktopHostBridge, DesktopHostNetwork, DesktopHostOnly, DesktopHostState } from '../desktop/host';
import { setOnlyThisComputer } from './onlyThisComputer';

/** How the network step stands, and what can be done there. */
export function useHostNetwork(bridge: DesktopHostBridge, state: DesktopHostState | null) {
  const [network, setNetwork] = useState<DesktopHostNetwork | null>(null);
  const [asking, setAsking] = useState(false);
  const [closing, setClosing] = useState(false);
  const [answer, setAnswer] = useState<DesktopHostAllow | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const [refused, setRefused] = useState<Exclude<DesktopHostOnly, 'done'> | null>(null);
  const phase = state?.phase;
  const running = phase === 'running' || phase === 'backing-up';

  useEffect(() => {
    if (!running) return;
    let live = true;
    const look = () =>
      void bridge.network().then(
        (found) => live && setNetwork(found),
        () => {},
      );
    look();
    // The network or the firewall can be changed in Windows while this window stays open.
    window.addEventListener('focus', look);
    return () => {
      live = false;
      window.removeEventListener('focus', look);
    };
  }, [bridge, running, state?.reachable, state?.elsewhere]);

  return {
    network,
    /** Windows is being asked, or hosting is starting again because of the answer. */
    asking,
    /** What is waited for is others being shut out, not an answer from Windows. */
    closing,
    answer,
    copied,
    refused,
    onlyThisComputer() {
      setAsking(true);
      setClosing(true);
      setAnswer(null);
      setRefused(null);
      void bridge
        .onlyThisComputer()
        .then(
          (done) => {
            setNetwork(done.network);
            setRefused(done.result === 'done' ? null : done.result);
            // Chosen here: the notice about others is not to nag about it.
            if (done.result === 'done') setOnlyThisComputer(true);
          },
          () => setRefused('not_saved'),
        )
        .finally(() => setAsking(false));
    },
    allow() {
      setAsking(true);
      setClosing(false);
      setAnswer(null);
      setRefused(null);
      void bridge
        .allowNetwork()
        .then(
          (done) => {
            setNetwork(done.network);
            setAnswer(done.result);
            if (done.result === 'allowed') setOnlyThisComputer(false);
          },
          () => setAnswer('failed'),
        )
        .finally(() => setAsking(false));
    },
    copy() {
      setCopied(null);
      void bridge.copyItDetails().then(setCopied, () => setCopied(false));
    },
  };
}

export type HostNetworkControls = ReturnType<typeof useHostNetwork>;
