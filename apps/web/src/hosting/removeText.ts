// The words and the one rule of taking hosting off this computer. No React, so it runs under node --test.
import { msg } from '@nb/i18n';
import type { DesktopHostRemovalInfo } from '../desktop/host';

/** As the main process compares them (apps/desktop/src/host/bridge.ts), which has the last word. */
export const sameComputerName = (typed: string, name: string): boolean => {
  const plain = (text: string) => text.trim().normalize('NFC').toLocaleLowerCase();
  return plain(typed) === plain(name);
};

/** Removing the rule needs an administrator, so it is left to the person. */
export const firewallText = (): string =>
  msg('If you let others connect, the Windows Firewall rule named redcolumn host stays, as deleting it needs an administrator. To delete it, open Windows Defender Firewall with Advanced Security, choose Inbound Rules, select redcolumn host and choose Delete.');

export function leftText(left: DesktopHostRemovalInfo['left'][number]): string {
  switch (left) {
    case 'data':
      return msg('The hosted data');
    case 'set_aside':
      return msg('Data set aside');
    case 'program':
      return msg('The database program');
  }
}

export const loseKeyLabel = (): string => msg('Delete the key too. I understand that the backups can never be opened.');

export const removedText = (data: 'keep' | 'delete'): string =>
  data === 'keep'
    ? msg('This computer no longer hosts. The data is kept here.')
    : msg('This computer no longer hosts, and what was hosted here has been deleted. Backups in the folder you chose have not been touched.');
