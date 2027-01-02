// What the person hosting has to see to, worked out in one place so that the hosting window, the
// Projects panel and the entry button show the same list. No React, so it runs under node --test.
import { msg } from '@nb/i18n';
import type { DesktopBackupStatus, DesktopHostState } from '../desktop/host.ts';
import { waitsForFolder } from './model.ts';

export type AttentionId = 'update' | 'disk' | 'backup_failed' | 'network' | 'backup_folder' | 'recovery_key';

export interface Attention {
  id: AttentionId;
  /** `false`: it may be so, and redcolumn cannot tell. */
  certain: boolean;
}

/** Whether other computers can reach the server that is running; `null` where they can, or nothing is served. */
export function networkTrouble(state: DesktopHostState | null): 'certain' | 'maybe' | null {
  if (!state || (state.phase !== 'running' && state.phase !== 'backing-up')) return null;
  if (state.reachable === false || state.others === 'local') return 'certain';
  return state.others === 'shut' || state.others === 'unsure' ? 'maybe' : null;
}

/**
 * Whether a start still has its last step to do. Not where redcolumn merely cannot tell: the notice says
 * that, and a step nothing can finish would be left at every start.
 */
export const stepUndone = (state: DesktopHostState | null, onlyThisComputer: boolean): boolean => !onlyThisComputer && state?.others !== 'unsure' && !!networkTrouble(state);

const FULL = new Set(['disk_full', 'not_enough_space']);

/** `onlyThisComputer`: the person said that is all they want for now. What is certain comes first. */
export function attentionList(state: DesktopHostState | null, backup: DesktopBackupStatus | null, onlyThisComputer: boolean): Attention[] {
  if (!state || state.phase === 'not-set-up') return [];
  const found: Attention[] = [];
  const add = (id: AttentionId, certain = true) => void found.push({ id, certain });
  const codes = [backup?.lastError, backup?.updateRefused, backup?.problem];
  const full = codes.some((code) => !!code && FULL.has(code));
  const update = waitsForFolder(state) || (!!backup?.updateRefused && !FULL.has(backup.updateRefused));
  if (update) add('update');
  if (full) add('disk');
  else if (backup?.lastError && !update) add('backup_failed');
  const network = onlyThisComputer ? null : networkTrouble(state);
  if (network) add('network', network === 'certain');
  if (backup?.warnings.includes('no_folder') && !update) add('backup_folder');
  if (backup?.warnings.includes('recovery_key_unconfirmed')) add('recovery_key');
  return found.sort((a, b) => Number(b.certain) - Number(a.certain));
}

export function attentionText({ id, certain }: Attention): { title: string; fix: string } {
  switch (id) {
    case 'update':
      return { title: msg('An update is waiting for a backup'), fix: msg('See to the update…') };
    case 'disk':
      return { title: msg('There is not enough free space for backups'), fix: msg('See the backup problem…') };
    case 'backup_failed':
      return { title: msg('The last backup did not work'), fix: msg('See the backup problem…') };
    case 'network':
      return { title: certain ? msg('Other computers can’t connect yet') : msg('Other computers may not be able to connect'), fix: msg('Allow on this network') };
    case 'backup_folder':
      return { title: msg('No backup folder is chosen'), fix: msg('Choose where backups go…') };
    case 'recovery_key':
      return { title: msg('The recovery key has not been kept'), fix: msg('Keep the recovery key…') };
  }
}

/** The button that leads to the hosting window. */
export function entryLabel(state: DesktopHostState | null): string {
  switch (state?.phase) {
    case 'downloading':
    case 'setting-up':
    case 'starting':
    case 'updating':
      return msg('Starting hosting on this computer…');
    case 'running':
    case 'backing-up':
      return msg('Hosting on this computer');
    case 'stopping':
      return msg('Stopping hosting on this computer…');
    case 'failed':
      return msg('Hosting on this computer failed');
    default:
      return msg('Start hosting on this computer');
  }
}
