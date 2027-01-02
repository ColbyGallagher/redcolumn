import { msg } from '@nb/i18n';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FolderIcon, PlusIcon, StudioHeader } from '../components/studio/chrome';
import type { ServerProjectSummary } from '../connect/client';
import type { ServerModeConfig } from '../connect/config';
import '../connect/connect.css';
import { HostEntry } from '../hosting/HostEntry';
import { AssignProjectAdminDialog } from './AssignProjectAdminDialog';
import { CreateProjectForm } from './CreateProjectForm';
import { NewProject } from './NewProject';
import { OfflineNotice } from './OfflineNotice';
import { projectRoleLabel } from './ProjectMembersPanel';
import { serverDirectory } from './serverDirectory';
import { createTargets, type ServerGroup } from './serverGroups';
import {
  askForProject,
  askForProjectAdmin,
  canAssignProjectAdmin,
  describeListError,
  mayCreateProjects,
  NO_UNSENT_WORK,
  projectHasNoAdmin,
  signOutAllowed,
  type UnsentWork,
} from './serverText';
import { isIssuingFor } from './issuingDrafts';
import { settleDraftsBeforeSignOut } from './signOutDrafts';
import { OVERVIEW, projectView, viewKey, type ServerView } from './serverViews';
import { serverWorkspace, type ServerWorkspace } from './serverWorkspace';
import { SignInPrompt } from './SignInPrompt';
import { changeServer, showOnceSignedIn } from './switchServer';
import { serverLabel, stateText, useServerGroups } from './useServerGroups';
import { useServerWorkspace } from './useServerWorkspace';
import { useServerName, useUnreachableText } from './useUnreachableText';
import './review.css';
import type { Outcome } from '../connect/attempt';
import { Retry } from '../connect/Retry';
import { outcomeOf, tryServer } from './tryServer';

export interface ServerProjectsProps {
  /** The selected server's; null with servers listed and none selected. */
  config: ServerModeConfig | null;
  workspace?: ServerWorkspace;
  /** What the documents open here have that the server has not confirmed, which signing out would leave behind. */
  unsentChanges?: () => Pick<UnsentWork, 'changes' | 'onlyInWindow'>;
}

function GridIcon() {
  return (
    <svg className="rc-ico" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path fill="none" stroke="currentColor" strokeWidth="1.2" d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z" />
    </svg>
  );
}

function OverviewRow({ current, onClick, buttonRef }: { current: boolean; onClick: () => void; buttonRef?: React.Ref<HTMLButtonElement> }) {
  return (
    <li>
      <button ref={buttonRef} type="button" className="server-nav-row server-overview-row" aria-current={current ? 'page' : undefined} onClick={onClick}>
        <GridIcon />
        <span className="rc-name">{msg('All projects')}</span>
      </button>
    </li>
  );
}

interface ProjectRowProps {
  project: ServerProjectSummary;
  current: boolean;
  onClick: () => void;
  /** What is said or offered under a project with no admin. */
  rescue?: ReactNode;
}

function ProjectRow({ project, current, onClick, rescue }: ProjectRowProps) {
  // A server admin is listed projects they are not on; those cannot be opened.
  const member = !!project.role;
  return (
    <li>
      <button
        type="button"
        className="server-nav-row server-project-row"
        aria-current={current ? 'page' : undefined}
        disabled={!member}
        title={member ? project.name : msg('You are not a member of this project.')}
        onClick={onClick}
      >
        <FolderIcon />
        <span className="rc-name">{project.name}</span>
        {project.role && <span className="connect-pill">{projectRoleLabel(project.role)}</span>}
        {projectHasNoAdmin(project) && <span className="connect-pill">{msg('No admin')}</span>}
      </button>
      {rescue}
    </li>
  );
}

/** Reads every server again, and says whether this one answered. */
async function readServerAgain(key: string): Promise<Outcome> {
  const directory = serverDirectory();
  if (!directory) return 'unreached';
  await directory.refresh();
  const read = directory.getSnapshot().reads[key];
  if (!read) return 'unreached';
  if (read.status === 'ok') return 'connected';
  return read.status === 'signed-out' ? 'signed-out' : outcomeOf(directory.failure(key));
}

/** A server that is not the one shown: what was last read from it, read only. Choosing anything changes to it. */
function OtherServer({ group, onOpen, onNewProject }: { group: ServerGroup; onOpen: (view: ServerView | null) => void; onNewProject: () => void }) {
  return (
    <>
      <p className="rc-note server-group-state">{stateText(group)}</p>
      {/* The panel says once, above every group, that the page is to be loaded again. */}
      {group.state !== 'needs-reload' && (
        <div className="server-group-actions">
          {group.state === 'signed-out' && (
            <button type="button" className="btn small" aria-label={msg('Sign in to {name}', { name: serverLabel(group) })} onClick={() => onOpen(null)}>
              {msg('Sign in')}
            </button>
          )}
          {group.state === 'unreachable' && (
            <Retry attemptKey={group.key} server={serverLabel(group)} label={msg('Try again')} className="btn small" work={() => readServerAgain(group.key)} />
          )}
          {group.canCreate && (
            <button type="button" className="btn small" onClick={onNewProject}>
              {msg('New project')}
            </button>
          )}
        </div>
      )}
      {group.projects && (
        <ul className="server-project-list" aria-label={msg('Projects on {server}', { server: serverLabel(group) })}>
          <OverviewRow current={false} onClick={() => onOpen(OVERVIEW)} />
          {group.projects.map((project) => (
            <ProjectRow key={project.id} project={project} current={false} onClick={() => onOpen(projectView(project.id))} />
          ))}
        </ul>
      )}
    </>
  );
}

/**
 * The server's section of the Projects panel: a short list of the signed-in person's projects,
 * which opens the overview of them, or one of them, in the main area. It stays beside an open
 * document. In the desktop app each server in its list has a group; one is selected, and the others
 * are only read.
 */
export function ServerProjects({ config, workspace = serverWorkspace, unsentChanges }: ServerProjectsProps) {
  const { phase, user, list, listing, listError, views, offline } = useServerWorkspace(workspace);
  const groups = useServerGroups(workspace);
  const unreachable = useUnreachableText(workspace);
  const serverName = useServerName(workspace);
  const [creating, setCreating] = useState(false);
  /** In the desktop app, the server the new-project form is for. */
  const [createOn, setCreateOn] = useState<string | null>(null);
  const closeNew = useRef(() => setCreateOn(null)).current;
  const [assigningProject, setAssigningProject] = useState<ServerProjectSummary | null>(null);
  /** The form was open when the list came to say no: whom to ask is said in its place. */
  const [refused, setRefused] = useState(false);
  if (creating && list && !mayCreateProjects(list)) {
    setCreating(false);
    setRefused(true);
  }
  const [signingOut, setSigningOut] = useState(false);
  /** Signed out with the button here, which goes with the session. */
  const [signedOutHere, setSignedOutHere] = useState(false);
  const signedIn = phase === 'signed-in' && !!user;
  const userId = signedIn ? user.id : null;
  /** Signed in with the prompt here, which goes: the first row of what replaces it takes the focus. */
  const signedInHere = useRef(false);
  const overviewRow = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (userId === null || !signedInHere.current) return;
    signedInHere.current = false;
    overviewRow.current?.focus();
  }, [userId]);

  useEffect(() => {
    if (config) void workspace.activate();
  }, [workspace, config]);

  // What was open belongs to whoever was signed in then. The server's entry in the list follows.
  useEffect(() => {
    setCreating(false);
    setAssigningProject(null);
    setRefused(false);
    if (userId !== null) setSignedOutHere(false);
    void serverDirectory()?.refresh();
  }, [userId]);

  const signOut = async () => {
    if (!user) return;
    // The server this was chosen for, should the window change while the questions are open.
    const on = workspace.storageKey;
    const upload =
      Object.values(workspace.getSnapshot().uploads).some((u) => u.busy) || isIssuingFor({ origin: workspace.storageKey, userId: user.id });
    if (!signOutAllowed({ ...NO_UNSENT_WORK, ...unsentChanges?.(), upload }, user.name, (question) => confirm(question))) return;
    if (!(await settleDraftsBeforeSignOut(workspace))) return;
    setSigningOut(true);
    setSignedOutHere(true);
    // A failure shows with the sign-in prompt (`signOutFailed`), or leaves who is signed in as it was.
    void workspace
      .signOut(on)
      .catch((err: unknown) => console.warn('Could not sign out:', err))
      .finally(() => setSigningOut(false));
  };

  const many = groups.length > 1;
  const single = groups.length === 1 ? groups[0]! : null;
  const current = groups.find((g) => g.selected);
  const targets = createTargets(groups);
  const desktopList = groups.length > 0;

  const open = async (group: ServerGroup, view: ServerView | null) => {
    if (!(await changeServer(group.key, serverLabel(group)))) return;
    if (view) showOnceSignedIn(workspace, group.key, view);
  };

  const selected: ReactNode = config && (
    <>
      {phase === 'unknown' || phase === 'checking' ? (
        <p className="rc-empty">{msg('Connecting to server…')}</p>
      ) : phase === 'unreachable' ? (
        <div className="server-projects-prompt">
          <Retry attemptKey={workspace.storageKey} server={serverName} label={msg('Try again')} standing={unreachable} work={() => tryServer(workspace, 'refresh')} />
        </div>
      ) : !signedIn ? (
        <SignInPrompt
          config={config}
          workspace={workspace}
          focusButton={signedOutHere}
          onSignedIn={() => {
            signedInHere.current = true;
          }}
        />
      ) : (
        <>
          <div className="server-projects-who">
            <p className="rc-note">{msg('Signed in as {name} ({email})', { name: user.name, email: user.email })}</p>
            <button type="button" className="btn small" disabled={signingOut} onClick={signOut}>
              {msg('Sign out')}
            </button>
          </div>
          {/* The main area shows it while one of its views is in front. */}
          {views.front === null && <OfflineNotice workspace={workspace} />}
          {!!listError && (
            <div className="connect-error server-projects-error" role="alert">
              {describeListError(listError)}
            </div>
          )}
          {/* With no projects, the empty list below already says it. */}
          {refused && list && !mayCreateProjects(list) && list.projects.length > 0 && (
            <p role="status" className="rc-note">
              {askForProject(list)}
            </p>
          )}
          {creating && (
            <div className="server-projects-create">
              <CreateProjectForm
                key={user.id}
                client={workspace.client}
                onCreated={(created) => {
                  setCreating(false);
                  workspace.showNewProject(user.id, created.project.id);
                }}
                onCancel={() => setCreating(false)}
                onRefused={() => void workspace.refresh()}
              />
            </div>
          )}
          <ul className="server-project-list" aria-label={many && current ? msg('Projects on {server}', { server: serverLabel(current) }) : msg('Server projects')}>
            <OverviewRow buttonRef={overviewRow} current={views.front === viewKey(OVERVIEW)} onClick={() => workspace.showView(OVERVIEW)} />
            {list?.projects.map((project) => (
              <ProjectRow
                key={project.id}
                project={project}
                current={views.front === viewKey(projectView(project.id))}
                onClick={() => workspace.showView(projectView(project.id))}
                rescue={
                  canAssignProjectAdmin(project) ? (
                    <div className="server-project-rescue">
                      <span className="rc-note">{msg('This project has no admin.')}</span>
                      <button type="button" className="btn small" aria-haspopup="dialog" disabled={!!offline} onClick={() => setAssigningProject(project)}>
                        {msg('Assign admin')}
                      </button>
                    </div>
                  ) : projectHasNoAdmin(project) ? (
                    <p className="rc-note server-project-notice">{askForProjectAdmin(list)}</p>
                  ) : null
                }
              />
            ))}
          </ul>
          {!list ? (
            listing && <p className="rc-empty">{msg('Loading…')}</p>
          ) : (
            list.projects.length === 0 && (
              <>
                <p className="rc-empty">{msg('No projects yet.')}</p>
                <p className="rc-empty">
                  {mayCreateProjects(list) ? msg('Projects assigned to your account will appear here.') : askForProject(list)}
                </p>
              </>
            )
          )}
        </>
      )}
    </>
  );

  const content = (group: ServerGroup) => (
    <>
      {group.selected && config ? (
        <>
          {group.state === 'stopped' && <p className="rc-note server-group-state">{stateText(group)}</p>}
          {many && group.canCreate && (
            <div className="server-group-actions">
              <button type="button" className="btn small" onClick={() => setCreateOn(group.key)}>
                {msg('New project')}
              </button>
            </div>
          )}
          {selected}
        </>
      ) : (
        <OtherServer group={group} onOpen={(view) => void open(group, view)} onNewProject={() => setCreateOn(group.key)} />
      )}
      {group.thisComputer && <HostEntry />}
    </>
  );

  const mayCreate = desktopList ? targets.length > 0 : signedIn && mayCreateProjects(list);
  const formOpen = desktopList ? createOn !== null : creating;
  return (
    <div className="sessions rc-studio server-projects">
      <StudioHeader
        title={single ? single.name : msg('Server projects')}
        onRefresh={() => {
          if (config) void workspace.refreshAll();
          void serverDirectory()?.refresh();
        }}
        plus={
          mayCreate ? (
            <button
              type="button"
              className={formOpen ? 'rc-icon-btn on' : 'rc-icon-btn'}
              aria-label={msg('New project')}
              title={msg('New project')}
              aria-expanded={formOpen}
              disabled={!desktopList && !!offline}
              onClick={() => {
                if (!desktopList) setCreating((v) => !v);
                else setCreateOn((v) => (v ? null : (current?.canCreate ? current : targets[0]!).key));
              }}
            >
              <PlusIcon />
            </button>
          ) : null
        }
      />
      <div className="rc-scroll">
        {createOn !== null && (
          <div className="server-projects-create">
            <NewProject workspace={workspace} groups={groups} chosen={createOn} onChoose={setCreateOn} onClose={closeNew} />
          </div>
        )}
        {single?.thisComputer && <p className="rc-note server-group-state">{msg('This computer')}</p>}
        {many
          ? groups.map((group, i) => (
              <section key={group.key} className="server-group" aria-labelledby={`server-group-${i}`}>
                <h3 id={`server-group-${i}`} className="server-group-name">
                  <bdi>{group.name}</bdi>
                  {group.thisComputer && <span className="connect-pill">{msg('This computer')}</span>}
                </h3>
                {group.showAddress && (
                  <p className="rc-note server-group-state">
                    <bdi>{group.address}</bdi>
                  </p>
                )}
                {content(group)}
              </section>
            ))
          : single
            ? content(single)
            : selected}
      </div>
      {assigningProject && (
        <AssignProjectAdminDialog
          key={assigningProject.id}
          client={workspace.client}
          project={assigningProject}
          onAssigned={() => {
            setAssigningProject(null);
            void workspace.refreshAll();
          }}
          onClose={() => setAssigningProject(null)}
          onRefused={() => void workspace.refresh()}
        />
      )}
    </div>
  );
}
