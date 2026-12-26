// The names and addresses a colleague can reach this computer by (plan 3.4).
import { isIPv4 } from 'node:net';
import os from 'node:os';
import { isPinnableHost } from '../pins';
import { isHostName } from './certificate';

/** Adapters of virtual machines and containers, which no colleague can reach. */
const VIRTUAL = /vEthernet|Hyper-V|WSL|VirtualBox|VMware|Virtual|Loopback|^(docker|veth|br-|virbr|vmnet|vboxnet)/i;
const LIMIT = 8;

/**
 * The computer's name, `<name>.local`, then private IPv4 addresses. Anything a join link would refuse
 * (`isPinnableHost`) or a certificate cannot hold (`isHostName`) is left out, since one bad address
 * makes a whole link invalid. Adapters that are down are not listed by the system.
 */
export function candidateAddresses(hostname = os.hostname(), interfaces = os.networkInterfaces()): string[] {
  const names = hostname.includes('.') ? [hostname] : [hostname, `${hostname}.local`];
  const addresses = Object.entries(interfaces)
    .filter(([adapter]) => !VIRTUAL.test(adapter))
    .flatMap(([, list]) => list ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal)
    .map((a) => a.address);
  const usable = [...names.filter((n) => isHostName(n) && !isIPv4(n)), ...addresses].filter(isPinnableHost);
  return [...new Set(usable.map((host) => host.toLowerCase()))].slice(0, LIMIT);
}
