import { msg } from '@nb/i18n';
import { useEffect, useState } from 'react';
import { desktop } from '../desktop/host';
import type { ServerWorkspace } from './serverWorkspace';
import { useServerLabel } from './useServerGroups';
import { useServerWorkspace } from './useServerWorkspace';
import { unreachableText } from './whoCanHelp';

/** What the computer hosting this server calls itself, as the app keeps it; null for another kind. */
export async function computerName(storageKey: string): Promise<string | null> {
  if (!storageKey.startsWith('host:')) return null;
  const state = await desktop()?.servers?.list().catch(() => undefined);
  return state?.servers.find((s) => `host:${s.hostId}` === storageKey)?.name ?? null;
}

/** The workspace's server as a sentence names it: its name among several, the computer hosting it, or its address. */
export function useServerName(workspace: ServerWorkspace): string {
  useServerWorkspace(workspace);
  const label = useServerLabel();
  const computer = useComputerName(workspace.storageKey);
  if (label) return label;
  if (computer) return computer;
  const remote = workspace.remoteServer;
  // A hosted server's address is this computer's way to it, which names nothing to anyone.
  const address = !remote ? window.location.host : remote.storageKey.startsWith('host:') ? '' : new URL(remote.origin).host;
  return address || msg('the server');
}

function useComputerName(storageKey: string): string | null {
  const [computer, setComputer] = useState<{ of: string; name: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    void computerName(storageKey).then((name) => live && setComputer({ of: storageKey, name }));
    return () => {
      live = false;
    };
  }, [storageKey]);
  return computer?.of === storageKey ? computer.name : null;
}

/** What to say now that the workspace's server cannot be reached (whoCanHelp.ts). */
export function useUnreachableText(workspace: ServerWorkspace, projectId: string | null = null): string {
  const { list, user } = useServerWorkspace(workspace);
  const { storageKey } = workspace;
  const computer = useComputerName(storageKey);
  return unreachableText({ storageKey, computer, list, projectId, self: user?.email ?? null });
}

/** As the hook, once, for a message that is not drawn again. */
export async function unreachableNow(workspace: ServerWorkspace, projectId: string | null): Promise<string> {
  const computer = await computerName(workspace.storageKey);
  const { list, user } = workspace.getSnapshot();
  return unreachableText({ storageKey: workspace.storageKey, computer, list, projectId, self: user?.email ?? null });
}
