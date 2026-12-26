/**
 * The link an invite is shared as. A server reached over the network is named by its web address. One
 * hosted on someone's computer has none a browser can use, and its address can change, so its link is
 * for the desktop app (connect/joinLink.ts): the key this app holds it by, and where it says it is.
 */
import { parseInviteToken } from '../connect/config.ts';
import { parseHostBlock, type HostBlock } from '../connect/hostBlock.ts';
import { buildJoinLink } from '../connect/joinLink.ts';

export interface HostedInvites {
  /** `host:<hostId>`: what the server is held by here. */
  storageKey: string;
  /** The server's `/config.json` as it was when the app connected. */
  configured: HostBlock | undefined;
  fetch: (path: string) => Promise<Response>;
}

/**
 * Whether the hosted server answers and gives no address another computer could use, as one does
 * that only listens on its own computer. No answer is not that.
 */
export async function givesNoAddress(hosted: HostedInvites): Promise<boolean> {
  try {
    const res = await hosted.fetch('/config.json');
    if (!res.ok) return false;
    const host = parseHostBlock(((await res.json()) as { host?: unknown }).host, hosted.storageKey);
    return !host || !buildJoinLink({ hostId: host.id, addresses: host.addresses, token: 'x'.repeat(43) });
  } catch {
    return false;
  }
}

/** Null when the hosted server does not say where it is, so no link would work. */
export async function inviteLink(invitePath: string, origin: string, hosted: HostedInvites | null): Promise<string | null> {
  if (!hosted) {
    try {
      return new URL(invitePath, origin).toString();
    } catch {
      return invitePath;
    }
  }
  // Asked now: the computer may have changed networks since the app connected.
  const now = await hosted
    .fetch('/config.json')
    .then(async (res) => (res.ok ? parseHostBlock(((await res.json()) as { host?: unknown }).host, hosted.storageKey) : null))
    .catch(() => null);
  const host = now ?? (hosted.configured && `host:${hosted.configured.id}` === hosted.storageKey ? hosted.configured : undefined);
  if (!host) return null;
  let token: string | null = null;
  try {
    token = parseInviteToken(new URL(invitePath, 'https://host.invalid'));
  } catch {
    return null;
  }
  return token ? buildJoinLink({ hostId: host.id, addresses: host.addresses, token }) : null;
}
