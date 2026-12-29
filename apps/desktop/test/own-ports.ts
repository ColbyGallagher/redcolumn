// Integration test files run side by side, and each starts a real server. One that took another's
// port would fail where it has no fault, so each test uses ports of its own.
import type { HostParts } from '../src/host/controller';

/** Setup takes the first free port from 47321 up to 47341: a range in there, five long. */
export const PORTS = { controller: 47321, update: 47326, restore: 47331 } as const;

export function useOwnPorts(parts: HostParts, first: number): void {
  const { serverPortFree } = parts;
  parts.serverPortFree = async (port) => port >= first && port < first + 5 && serverPortFree(port);
}
