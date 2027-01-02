// What the network step says (NetworkPanel.tsx): how things stand, and what came of asking Windows.
import { msg } from '@nb/i18n';
import type { DesktopHostAllow, DesktopHostNetwork, DesktopHostState } from '../desktop/host.ts';

export type NetworkSituation = 'open' | 'ready' | 'public' | 'public_open' | 'policy' | 'rule_lost' | 'rule_changed' | 'restart' | 'local';

export function networkSituation(network: DesktopHostNetwork): NetworkSituation {
  if (network.publicNetwork) return network.listening ? 'public_open' : 'public';
  if (network.policy) return 'policy';
  const ruled = network.rule === 'ok' && !network.blocked;
  // A look that failed says nothing against a server that is already open.
  if (network.listening) return ruled || network.rule === 'unknown' ? 'open' : 'rule_lost';
  if (!network.chosen) return ruled ? 'ready' : 'local';
  return ruled ? 'restart' : 'rule_changed';
}

export function situationText(situation: NetworkSituation): string {
  switch (situation) {
    case 'open':
      return msg('Open to your network. Others must be on the same network as this computer, or connected to it by VPN. The firewall rule is for private and company networks only.');
    case 'ready':
      return msg('The Windows Firewall rule is still there, so letting others on your network connect again needs no permission.');
    case 'public_open':
      return msg(
        'Windows now treats the network you are on as public, so Windows Firewall keeps others out. If this is your own or your office network, open Windows Settings › Network & internet, choose the connection and set its network profile to Private. Do not do this on a network you do not trust.',
      );
    case 'public':
      return msg(
        'Windows treats the network you are on as public, and redcolumn does not open this computer to a public network. If this is your own or your office network, open Windows Settings › Network & internet, choose the connection, set its network profile to Private, then choose Allow on this network. Do not do this on a network you do not trust.',
      );
    case 'policy':
      return msg('Your organisation’s settings do not let this computer open its firewall to others. Send the details for IT to whoever looks after your computers.');
    case 'rule_lost':
      return msg('The Windows Firewall rule is missing or out of date, so others may not get in. Allow it again.');
    case 'rule_changed':
      return msg('You let others in before, but the firewall rule no longer matches this program or port, or Windows now blocks it. Allow it again.');
    case 'restart':
      return msg('The firewall rule is there, but hosting started without it. Choose Allow on this network to open this computer to your network.');
    case 'local':
      return msg('To let others on your network connect, Windows Firewall needs a rule for redcolumn. Windows asks for permission once. The rule is for private and company networks only.');
  }
}

/** The status line while hosting runs and nobody else is connected. The tray's words are the same. */
export function othersText({ others, reachable }: Pick<DesktopHostState, 'others' | 'reachable'>): string {
  if (others === 'local' || (!others && reachable === false)) return msg('Hosting. Only this computer can use it.');
  if (others === 'shut') return msg('Hosting. Windows may be keeping others out.');
  if (others === 'waiting' || others === 'unsure') return msg('Hosting. Waiting for the first person to connect.');
  return msg('Hosting. Nobody else is connected yet.');
}

/** `null` where how things stand already says it. */
export function answerText(answer: DesktopHostAllow): string | null {
  switch (answer) {
    case 'refused':
      return msg('Windows did not get permission, so nothing has changed. To try again, choose Allow on this network, then Yes when Windows asks.');
    case 'needs_admin':
      return msg('Adding the rule needs an administrator, and this account is not one. Ask an administrator, or send them the details for IT.');
    case 'elevation_blocked':
      return msg('Windows did not allow the request for administrator permission. Your organisation’s settings may block it. Send the details for IT to whoever looks after your computers.');
    case 'timeout':
      return msg('Windows did not answer in time. If it is still asking for permission, answer it, then choose Allow on this network again.');
    case 'failed':
      return msg('The firewall rule could not be added. Try again, or send the details for IT to whoever looks after your computers.');
    case 'busy':
      return msg('redcolumn is still busy with the last request. Wait a moment, then try again.');
    case 'allowed':
    case 'public_network':
    case 'policy':
      return null;
  }
}

/** The last screen of setup, on who can use it. `shut`: Windows may be keeping others out. */
export function doneText({ reachable, shut }: { reachable?: boolean; shut?: boolean }): string {
  if (!reachable) return msg('Only this computer can use it for now. To let others in, choose File › Host on This Computer.');
  if (shut) return msg('Windows may be keeping others out. To see why, choose File › Host on This Computer.');
  return msg('It is open to your network. Waiting for the first person to connect.');
}

/** Shown while the network step waits: `closing`, for hosting to take "stop letting others connect". */
export const askingText = (closing: boolean): string => (closing ? msg('Stopping others from connecting…') : msg('Waiting for Windows…'));
