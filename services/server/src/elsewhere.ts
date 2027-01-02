import { networkInterfaces } from 'node:os';

const interfaces = () => Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address));
/** An address as one to compare: no IPv4-in-IPv6 prefix, no interface number, no case. */
const plain = (address: string) => address.replace(/^::ffff:/i, '').replace(/%.*$/, '').toLowerCase();

/**
 * Whether a connection comes from another device: not over the loopback, and not from one of this
 * computer's own addresses, which its own app may use. The hosting window waits for the first such
 * sign-in before it says anybody can connect, as a computer cannot try its own firewall.
 */
export function fromElsewhere(remote: string | undefined, local: string | undefined, own: () => string[] = interfaces): boolean {
  if (!remote) return false;
  const from = plain(remote);
  if (from.startsWith('127.') || from === '::1' || from === plain(local ?? '')) return false;
  return !own().some((address) => plain(address) === from);
}
