import { useSyncExternalStore } from 'react';
import type { ServerWorkspace, WorkspaceState } from './serverWorkspace';

export function useServerWorkspace(workspace: ServerWorkspace): WorkspaceState {
  return useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
}
