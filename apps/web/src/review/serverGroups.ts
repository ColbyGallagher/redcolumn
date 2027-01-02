// The servers in the desktop app's list, as the Projects panel and the sign-in screens show them: what
// each is called, how it stands, its projects, and where a new project may be made.
import type { ServerProjectSummary, ServerSessionsResponse } from '../connect/client.ts';
import { storageKeyOf } from '../connect/serverAddress.ts';
import type { DesktopServerInfo, DesktopServerUser } from '../desktop/host.ts';

const MAX_NAME = 60;

/** A name another computer chose, as one line of plain text: no control or direction characters, and cut when long. */
export function cleanServerName(text: string): string {
  const plain = text
    .replace(/\s+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();
  const chars = [...plain];
  return chars.length > MAX_NAME ? `${chars.slice(0, MAX_NAME - 1).join('')}…` : plain;
}

export function serverAddressText(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return cleanServerName(origin);
  }
}

export interface ServerName {
  name: string;
  address: string;
  /** Another server has the same name, so the address tells them apart. */
  showAddress: boolean;
}

export const keyOfServer = (server: Pick<DesktopServerInfo, 'origin' | 'hostId'>): string => storageKeyOf(server.origin, server.hostId);

/** By key. `known` is what the selected server calls itself, where the list has no name for it. */
export function serverNames(servers: readonly DesktopServerInfo[], known?: { key: string; name: string | undefined }): ReadonlyMap<string, ServerName> {
  const names = servers.map((server) => {
    const key = keyOfServer(server);
    const address = serverAddressText(server.origin);
    const given = server.name ?? (known?.key === key ? known.name : undefined);
    return { key, address, name: (given && cleanServerName(given)) || address };
  });
  const count = new Map<string, number>();
  for (const { name } of names) count.set(name.toLowerCase(), (count.get(name.toLowerCase()) ?? 0) + 1);
  return new Map(names.map(({ key, name, address }) => [key, { name, address, showAddress: count.get(name.toLowerCase())! > 1 && name !== address }]));
}

/** What was read from a server that is not the selected one. */
export interface ServerRead {
  status: 'ok' | 'signed-out' | 'unreachable';
  /** For a server that is away, the last list kept for the same person. */
  list: ServerSessionsResponse | null;
}

export type ServerGroupState = 'loading' | 'signed-in' | 'signed-out' | 'unreachable' | 'needs-reload' | 'stopped';

/** The selected server as the workspace has it. `key` is the server the workspace is on. */
export interface LiveServer {
  key: string;
  phase: 'unknown' | 'checking' | 'signed-in' | 'signed-out' | 'unreachable';
  list: ServerSessionsResponse | null;
  offline: boolean;
}

export interface GroupsInput {
  servers: readonly DesktopServerInfo[];
  /** The selected server's key. */
  selected: string | null;
  /** The key of the server this computer hosts, and whether it is being hosted now. */
  own: string | null;
  hosting: boolean;
  reads: Readonly<Record<string, ServerRead | undefined>>;
  live: LiveServer | null;
  knownName?: string | undefined;
}

export interface ServerGroup extends ServerName {
  key: string;
  origin: string;
  hostId: string | null;
  selected: boolean;
  thisComputer: boolean;
  state: ServerGroupState;
  user: DesktopServerUser | null;
  projects: readonly ServerProjectSummary[] | null;
  canCreate: boolean;
}

export function serverGroups({ servers, selected, own, hosting, reads, live, knownName }: GroupsInput): ServerGroup[] {
  const names = serverNames(servers, selected === null ? undefined : { key: selected, name: knownName });
  return servers.map((server) => {
    const key = keyOfServer(server);
    const isSelected = key === selected;
    const thisComputer = key === own;
    // Right after a switch the workspace may still be on the server before.
    const here = isSelected && live?.key === key ? live : null;
    const read = isSelected ? undefined : reads[key];
    const list = here ? here.list : (read?.list ?? null);
    const answered: ServerGroupState = isSelected
      ? !here || here.phase === 'unknown' || here.phase === 'checking'
        ? 'loading'
        : here.phase
      : !server.signedIn
        ? 'signed-out'
        : !read
          ? 'loading'
          : read.status === 'ok'
            ? 'signed-in'
            : read.status;
    const state: ServerGroupState = thisComputer && !hosting ? 'stopped' : server.needsReload ? 'needs-reload' : answered;
    return {
      ...names.get(key)!,
      key,
      origin: server.origin,
      hostId: server.hostId,
      selected: isSelected,
      thisComputer,
      state,
      user: server.user,
      projects: state === 'signed-out' ? null : (list?.projects ?? null),
      canCreate: state === 'signed-in' && !here?.offline && !!list && list.canCreateProjects !== false,
    };
  });
}

export const createTargets = (groups: readonly ServerGroup[]): ServerGroup[] => groups.filter((g) => g.canCreate);

/** The server a new-project form is for. Null once that one no longer takes it: never another in its place. */
export const targetFor = (targets: readonly ServerGroup[], chosen: string): ServerGroup | null => targets.find((g) => g.key === chosen) ?? null;
