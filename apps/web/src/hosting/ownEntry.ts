// This app's own entry for the server it hosts, as the window has it: what removing hosting does with it.
import { desktop } from '../desktop/host';
import { serverDirectory } from '../review/serverDirectory';
import { serverWorkspace } from '../review/serverWorkspace';
import { settleDraftsBeforeSignOut } from '../review/signOutDrafts';
import { forgetServer } from './ownServer';

/** `false`: the person chose to stay, with drafts unsent. */
export async function settleOwnServer(server: string): Promise<boolean> {
  return serverWorkspace.remoteServer?.storageKey === server ? settleDraftsBeforeSignOut(serverWorkspace) : true;
}

export async function forgetOwnServer(server: string): Promise<void> {
  const servers = desktop()?.servers;
  if (!servers) return;
  await forgetServer(server, servers, serverWorkspace);
  // A server the window was not on is said to nobody else.
  void serverDirectory()?.refresh();
}
