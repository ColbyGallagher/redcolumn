// Integration test files run side by side, and each starts a real server. One that took another's
// port would fail where it has no fault, so each test uses ports of its own.
import type { HostParts } from '../src/host/controller';

/**
 * Ranges five long, away from 47321 to 47341, which a host takes: whoever runs the tests may be hosting on
 * the same computer.
 */
export const PORTS = { controller: 47421, update: 47426, restore: 47431, ownSignIn: 47436 } as const;

export function useOwnPorts(parts: HostParts, first: number): void {
  const { serverPortFree } = parts;
  parts.firstServerPort = first;
  parts.serverPortFree = async (port) => port >= first && port < first + 5 && serverPortFree(port);
}
