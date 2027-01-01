import { msg } from '@nb/i18n';
import { useEffect, useRef, useState } from 'react';
import { FolderIcon, PlusIcon, StudioHeader } from '../components/studio/chrome';
import type { ServerProjectSummary } from '../connect/client';
import type { ServerModeConfig } from '../connect/config';
import '../connect/connect.css';
import { AssignProjectAdminDialog } from './AssignProjectAdminDialog';
import { CreateProjectForm } from './CreateProjectForm';
import { OfflineNotice } from './OfflineNotice';
import { projectRoleLabel } from './ProjectMembersPanel';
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
import { OVERVIEW, projectView, viewKey } from './serverViews';
import { serverWorkspace, type ServerWorkspace } from './serverWorkspace';
import { SignInPrompt } from './SignInPrompt';
import { useServerWorkspace } from './useServerWorkspace';
import { useUnreachableText } from './useUnreachableText';
import './review.css';

export interface ServerProjectsProps {
  config: ServerModeConfig;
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

/**
 * The server's section of the Projects panel: a short list of the signed-in person's projects,
 * which opens the overview of them, or one of them, in the main area. It stays beside an open
 * document.
 */
export function ServerProjects({ config, workspace = serverWorkspace, unsentChanges }: ServerProjectsProps) {
  const { phase, user, list, listing, listError, views, offline } = useServerWorkspace(workspace);
  const unreachable = useUnreachableText(workspace);
  const [creating, setCreating] = useState(false);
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
    void workspace.activate();
  }, [workspace]);

  // What was open belongs to whoever was signed in then.
  useEffect(() => {
    setCreating(false);
    setAssigningProject(null);
    setRefused(false);
    if (userId !== null) setSignedOutHere(false);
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

  return (
    <div className="sessions rc-studio server-projects">
      <StudioHeader
        title={msg('Server projects')}
        onRefresh={() => void workspace.refreshAll()}
        plus={
          signedIn && mayCreateProjects(list) ? (
            <button
              type="button"
              className={creating ? 'rc-icon-btn on' : 'rc-icon-btn'}
              aria-label={msg('New project')}
              title={msg('New project')}
              aria-expanded={creating}
              disabled={!!offline}
              onClick={() => setCreating((v) => !v)}
            >
              <PlusIcon />
            </button>
          ) : null
        }
      />
      <div className="rc-scroll">
        {phase === 'unknown' || phase === 'checking' ? (
          <p className="rc-empty">{msg('Connecting to server…')}</p>
        ) : phase === 'unreachable' ? (
          <div className="server-projects-prompt">
            <div className="connect-error" role="alert">
              {unreachable}
            </div>
            <button type="button" className="btn" onClick={() => void workspace.refreshAll()}>
              {msg('Try again')}
            </button>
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
            <ul className="server-project-list" aria-label={msg('Server projects')}>
              <li>
                <button
                  ref={overviewRow}
                  type="button"
                  className="server-nav-row server-overview-row"
                  aria-current={views.front === viewKey(OVERVIEW) ? 'page' : undefined}
                  onClick={() => workspace.showView(OVERVIEW)}
                >
                  <GridIcon />
                  <span className="rc-name">{msg('All projects')}</span>
                </button>
              </li>
              {list?.projects.map((project) => {
                // A server admin is listed projects they are not on; those cannot be opened.
                const member = !!project.role;
                const view = projectView(project.id);
                const canAssign = canAssignProjectAdmin(project);
                const noAdmin = projectHasNoAdmin(project);
                return (
                  <li key={project.id}>
                    <button
                      type="button"
                      className="server-nav-row server-project-row"
                      aria-current={views.front === viewKey(view) ? 'page' : undefined}
                      disabled={!member}
                      title={member ? project.name : msg('You are not a member of this project.')}
                      onClick={() => workspace.showView(view)}
                    >
                      <FolderIcon />
                      <span className="rc-name">{project.name}</span>
                      {project.role && <span className="connect-pill">{projectRoleLabel(project.role)}</span>}
                      {noAdmin && <span className="connect-pill">{msg('No admin')}</span>}
                    </button>
                    {canAssign ? (
                      <div className="server-project-rescue">
                        <span className="rc-note">{msg('This project has no admin.')}</span>
                        <button
                          type="button"
                          className="btn small"
                          aria-haspopup="dialog"
                          disabled={!!offline}
                          onClick={() => setAssigningProject(project)}
                        >
                          {msg('Assign admin')}
                        </button>
                      </div>
                    ) : noAdmin && list ? (
                      <p className="rc-note server-project-notice">{askForProjectAdmin(list)}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {!list ? (
              listing && <p className="rc-empty">{msg('Loading…')}</p>
            ) : (
              list.projects.length === 0 && (
                <>
                  <p className="rc-empty">{msg('No projects or review sessions yet.')}</p>
                  <p className="rc-empty">
                    {mayCreateProjects(list) ? msg('Projects and sessions assigned to your account will appear here.') : askForProject(list)}
                  </p>
                </>
              )
            )}
          </>
        )}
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
