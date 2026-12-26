import { useEffect, useState } from 'react';
import { desktop } from '../desktop/host';
import type { ServerWorkspace } from './serverWorkspace';
import { useServerWorkspace } from './useServerWorkspace';
import { unreachableText } from './whoCanHelp';

/** What the computer hosting this server calls itself, as the app keeps it; null for another kind. */
export async function computerName(storageKey: string): Promise<string | null> {
  if (!storageKey.startsWith('host:')) return null;
  const state = await desktop()?.servers?.list().catch(() => undefined);
  return state?.servers.find((s) => `host:${s.hostId}` === storageKey)?.name ?? null;
}

/** What to say now that the workspace's server cannot be reached (whoCanHelp.ts). */
export function useUnreachableText(workspace: ServerWorkspace, projectId: string | null = null): string {
  const { list, user } = useServerWorkspace(workspace);
  const { storageKey } = workspace;
  const [computer, setComputer] = useState<{ of: string; name: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    void computerName(storageKey).then((name) => live && setComputer({ of: storageKey, name }));
    return () => {
      live = false;
    };
  }, [storageKey]);
  return unreachableText({ storageKey, computer: computer?.of === storageKey ? computer.name : null, list, projectId, self: user?.email ?? null });
}

/** As the hook, once, for a message that is not drawn again. */
export async function unreachableNow(workspace: ServerWorkspace, projectId: string | null): Promise<string> {
  const computer = await computerName(workspace.storageKey);
  const { list, user } = workspace.getSnapshot();
  return unreachableText({ storageKey: workspace.storageKey, computer, list, projectId, self: user?.email ?? null });
}
