// What the status bar says about hosting on this computer (HostStatusItem.tsx).
import { msg } from '@nb/i18n';
import type { DesktopHostState } from '../desktop/host.ts';
import { statusKind, waitsForFolder } from './model.ts';

export function statusItem(state: DesktopHostState): { text: string; problem: boolean } | null {
  if (waitsForFolder(state)) return { text: msg('Hosting needs your attention'), problem: true };
  if (state.phase === 'failed') return { text: msg('Hosting failed'), problem: true };
  if (state.phase !== 'running' && state.phase !== 'backing-up' && state.phase !== 'starting' && state.phase !== 'updating') return null;
  const kind = statusKind(state);
  if (kind === 'recovering' || kind === 'retrying') return { text: msg('Hosting stopped unexpectedly'), problem: true };
  if (kind === 'starting' || kind === 'updating') return { text: msg('Hosting is starting…'), problem: false };
  // This app's own sign-in is not counted.
  return { text: kind === 'hosting' ? msg('Hosting · {count} connected', { count: state.people ?? 0 }) : msg('Hosting'), problem: false };
}
