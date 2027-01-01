// The way to hosting on this computer, small enough to be in the start-up bundle: whether it is
// offered, and how to open its dialog. The screens are loaded on demand.
import { desktop, type DesktopHostBridge } from '../desktop/host';

/**
 * The desktop app's bridge, or `undefined` where hosting is not offered: in a browser, on a computer
 * that cannot host, and in released builds. Development and end-to-end builds also take a stand-in
 * that a test puts on the window.
 */
export function hostBridge(): DesktopHostBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  const real = desktop()?.host;
  if (real) return real;
  if (import.meta.env.DEV || import.meta.env.VITE_E2E === '1') return (window as unknown as { __nbHost?: DesktopHostBridge }).__nbHost;
  return undefined;
}

export const OPEN_HOSTING_EVENT = 'nb-host-open';

/** Whether a restore is under way, or one has ended that no window has shown: the hosting window is opened for it. */
export const restoreWaiting = async (bridge: DesktopHostBridge): Promise<boolean> =>
  (await bridge.state()).busy === 'restore' || !!(await bridge.restoreOutcome());

export const openHosting = (): void => void window.dispatchEvent(new Event(OPEN_HOSTING_EVENT));

/** The hosting window, at resetting a password. */
export const openHostingReset = (): void => void window.dispatchEvent(new CustomEvent(OPEN_HOSTING_EVENT, { detail: 'reset' }));
