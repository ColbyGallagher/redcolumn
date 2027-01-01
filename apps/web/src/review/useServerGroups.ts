import { msg } from '@nb/i18n';
import { useServerDirectory } from './serverDirectory';
import { serverGroups, serverNames, type ServerGroup, type ServerName } from './serverGroups';
import { serverWorkspace, type ServerWorkspace } from './serverWorkspace';
import { useServerWorkspace } from './useServerWorkspace';

/** A server's name as said in a sentence: with its address where another has the same name. */
export const serverLabel = (server: ServerName): string =>
  server.showAddress ? msg('{name} ({address})', { name: server.name, address: server.address }) : server.name;

/** How a server in the list stands, in words. */
export function stateText(group: ServerGroup): string {
  if (group.state === 'signed-in' && group.user) return msg('Signed in as {name} ({email})', { name: group.user.name, email: group.user.email });
  if (group.state === 'signed-out') return msg('Signed out');
  if (group.state === 'unreachable') return msg('Cannot be reached');
  if (group.state === 'needs-reload') return msg('Reload needed');
  if (group.state === 'stopped') return msg('Hosting is stopped');
  return msg('Loading…');
}

const knownName = (known: Readonly<Record<string, string>>, selected: string | null) => (selected === null ? undefined : known[selected]);

/** The servers in the desktop app's list, each with its projects. Empty in a browser. */
export function useServerGroups(workspace: ServerWorkspace = serverWorkspace): ServerGroup[] {
  const { servers, selected, own, hosting, reads, known } = useServerDirectory();
  const { phase, list, offline } = useServerWorkspace(workspace);
  return serverGroups({
    servers,
    selected,
    own,
    hosting,
    reads,
    live: { key: workspace.storageKey, phase, list, offline: !!offline },
    knownName: knownName(known, selected),
  });
}

/** The name of the selected server, for places that name a project; null when there is only one. */
export function useServerLabel(): string | null {
  const { servers, selected, known } = useServerDirectory();
  if (servers.length < 2 || selected === null) return null;
  const name = serverNames(servers, { key: selected, name: knownName(known, selected) }).get(selected);
  return name ? serverLabel(name) : null;
}
