import { msg } from '@nb/i18n';
import { useEffect, useMemo, useRef } from 'react';
import type { CreateProjectResponse } from '../connect/client';
import { desktop } from '../desktop/host';
import { announce } from './announce';
import { CreateProjectForm } from './CreateProjectForm';
import { requestMembers } from './newProjectRequest';
import { pinnedClient, serverDirectory } from './serverDirectory';
import { createTargets, targetFor, type ServerGroup } from './serverGroups';
import { projectView } from './serverViews';
import { serverWorkspace, type ServerWorkspace } from './serverWorkspace';
import { changeServer, showOnceSignedIn } from './switchServer';
import { serverLabel } from './useServerGroups';

interface Props {
  workspace?: ServerWorkspace;
  groups: readonly ServerGroup[];
  /** The key of the server the form is for. */
  chosen: string;
  onChoose: (key: string) => void;
  onClose: () => void;
  /** Go on to invite people once it is made. */
  thenInvite?: boolean;
}

/** The new-project form in the desktop app, which says which server the project is made on, and makes it on no other. */
export function NewProject({ workspace = serverWorkspace, groups, chosen, onChoose, onClose, thenInvite = false }: Props) {
  const targets = createTargets(groups);
  const target = targetFor(targets, chosen);
  const shown = groups.find((g) => g.key === chosen);
  const origin = shown?.origin;
  const hostId = shown?.hostId;
  // Its own connection, whichever server the window is on by the time it is sent.
  const client = useMemo(() => {
    const bridge = desktop()?.servers;
    if (!bridge || !origin) return null;
    return pinnedClient({ origin, hostId: hostId ?? null }, bridge);
  }, [origin, hostId]);

  // What was typed belongs to whoever was signed in there.
  const owners = useRef(new Map<string, string>());
  const userId = shown?.user?.id;
  useEffect(() => {
    if (!userId) return;
    const before = owners.current.get(chosen);
    owners.current.set(chosen, userId);
    if (before && before !== userId) onClose();
  }, [chosen, userId, onClose]);

  if (!shown || !client) return null;

  const created = async ({ project }: CreateProjectResponse) => {
    onClose();
    announce(msg('Created on {server}', { server: serverLabel(shown) }));
    if (thenInvite) requestMembers(project.id);
    if (workspace.storageKey === shown.key && workspace.userId) {
      workspace.showNewProject(workspace.userId, project.id);
    } else if (await changeServer(shown.key, serverLabel(shown))) {
      showOnceSignedIn(workspace, shown.key, projectView(project.id));
    }
    void serverDirectory()?.refresh();
  };

  const option = (group: ServerGroup) =>
    group.thisComputer ? msg('{server}, this computer', { server: serverLabel(group) }) : serverLabel(group);
  const several = targets.some((g) => g.key !== chosen);
  return (
    <CreateProjectForm
      client={client}
      disabled={!target}
      where={
        <>
          {several ? (
            <label className="connect-field">
              <span>{msg('Create on:')}</span>
              <select value={chosen} onChange={(e) => onChoose(e.target.value)}>
                {!target && <option value={chosen}>{option(shown)}</option>}
                {targets.map((g) => (
                  <option key={g.key} value={g.key}>
                    {option(g)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="create-on">
              {msg('Create on: {server}', { server: option(shown) })}
            </p>
          )}
          {!target && (
            <p className="connect-error" role="alert">
              {msg('A project cannot be created on {server} just now.', { server: serverLabel(shown) })}
            </p>
          )}
        </>
      }
      onCreated={(result) => void created(result)}
      onCancel={onClose}
      onRefused={() => {
        void serverDirectory()?.refresh();
        if (workspace.storageKey === shown.key) void workspace.refresh();
      }}
    />
  );
}
