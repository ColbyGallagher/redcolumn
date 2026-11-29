import { msg } from '@nb/i18n';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '../components/sessions/SessionDialogs';
import { Caret, FolderIcon, PlusIcon, StudioHeader } from '../components/studio/chrome';
import { ServerClientError, type ServerProjectSummary, type ServerSessionSummary } from '../connect/client';
import type { ServerModeConfig } from '../connect/config';
import { SignInForm } from '../connect/SignInForm';
import '../connect/connect.css';
import { CreateProjectForm } from './CreateProjectForm';
import type { RevisionTarget } from './documentsApi';
import { ProjectDocumentsPanel } from './ProjectDocumentsPanel';
import { ProjectMembersPanel, projectRoleLabel } from './ProjectMembersPanel';
import { serverWorkspace, type ServerWorkspace } from './serverWorkspace';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';

export interface ServerProjectsProps {
  config: ServerModeConfig;
  /** The tab id of the document in front. */
  activeFileId: string | null;
  /** Opens a server document's revision in the viewer. */
  onOpenRevision: (target: RevisionTarget) => Promise<void> | void;
  workspace?: ServerWorkspace;
}

function describeListError(err: unknown): string {
  if (err instanceof ServerClientError) return msg('Request failed ({code}).', { code: err.code });
  return msg('Could not reach the server. Check your connection and try again.');
}

function sessionStateLabel(state: ServerSessionSummary['state']): string {
  if (state === 'open') return msg('Open');
  if (state === 'locked') return msg('Locked');
  if (state === 'closed') return msg('Closed');
  return msg('Active');
}

function SignInPrompt({ config, workspace }: { config: ServerModeConfig; workspace: ServerWorkspace }) {
  const [signingIn, setSigningIn] = useState(false);
  return (
    <div className="server-projects-prompt">
      <p>{msg('Sign in to see your server projects.')}</p>
      {config.auth.local &&
        (signingIn ? (
          <SignInForm workspace={workspace} autoFocus />
        ) : (
          <button type="button" className="btn primary" onClick={() => setSigningIn(true)}>
            {msg('Sign in')}
          </button>
        ))}
    </div>
  );
}

/**
 * The server's section of the Projects panel: the signed-in person's projects, each with its
 * documents, revisions and members. It stays beside an open document, to move to another.
 */
export function ServerProjects({ config, activeFileId, onOpenRevision, workspace = serverWorkspace }: ServerProjectsProps) {
  const { phase, user, list, listing, listError, expanded } = useServerWorkspace(workspace);
  const [creating, setCreating] = useState(false);
  const [membersOf, setMembersOf] = useState<string | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const signedIn = phase === 'signed-in' && !!user;
  const userId = signedIn ? user.id : null;
  const membersProject = signedIn ? list?.projects.find((p) => p.id === membersOf) : undefined;

  useEffect(() => {
    void workspace.activate();
  }, [workspace]);

  // What was open belongs to whoever was signed in then.
  useEffect(() => {
    setCreating(false);
    setMembersOf(null);
    setAccessError(null);
  }, [userId]);

  const refresh = () => {
    setAccessError(null);
    void workspace.refreshAll();
  };

  const projectRow = (project: ServerProjectSummary) => {
    // A server admin is listed projects they are not on; those have no documents or member pages.
    const member = !!project.role;
    const open = member && expanded.includes(project.id);
    const sessions = list?.sessions.filter((s) => s.projectId === project.id) ?? [];
    return (
      <li key={project.id} className="server-project">
        <button
          type="button"
          className="server-project-row"
          aria-expanded={member ? open : undefined}
          disabled={!member}
          title={member ? project.name : msg('You are not a member of this project.')}
          onClick={() => workspace.setExpanded(project.id, !open)}
        >
          <Caret open={open} />
          <FolderIcon />
          <span className="rc-name">{project.name}</span>
          {project.role && <span className="connect-pill">{projectRoleLabel(project.role)}</span>}
        </button>
        {open && (
          <div className="server-project-body">
            {(project.number || project.description) && (
              <p className="connect-muted server-project-about">{[project.number, project.description].filter(Boolean).join(' · ')}</p>
            )}
            <ProjectDocumentsPanel
              workspace={workspace}
              project={project}
              activeFileId={activeFileId}
              onOpenRevision={onOpenRevision}
              actions={
                <button
                  type="button"
                  className="btn small"
                  aria-haspopup="dialog"
                  onClick={() => {
                    setAccessError(null);
                    setMembersOf(project.id);
                  }}
                >
                  {msg('Members')}
                </button>
              }
            />
            {sessions.length > 0 && (
              <div className="server-sessions">
                <span className="server-sessions-title">{msg('Review sessions')}</span>
                <ul aria-label={msg('Review sessions in {name}', { name: project.name })}>
                  {sessions.map((s) => (
                    <li key={s.id}>
                      <span className="rc-name" title={s.name}>
                        {s.name}
                      </span>
                      <span className="connect-pill">{sessionStateLabel(s.state)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="sessions rc-studio server-projects">
      <StudioHeader
        title={msg('Server projects')}
        onRefresh={refresh}
        plus={
          signedIn ? (
            <button
              type="button"
              className={creating ? 'rc-icon-btn on' : 'rc-icon-btn'}
              aria-label={msg('New project')}
              title={msg('New project')}
              aria-expanded={creating}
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
              {msg('Could not reach the server. Check your connection and try again.')}
            </div>
            <button type="button" className="btn" onClick={refresh}>
              {msg('Try again')}
            </button>
          </div>
        ) : !signedIn ? (
          <SignInPrompt config={config} workspace={workspace} />
        ) : (
          <>
            <p className="rc-note">{msg('Signed in as {name} ({email})', { name: user.name, email: user.email })}</p>
            {!!listError && (
              <div className="connect-error server-projects-error" role="alert">
                {describeListError(listError)}
              </div>
            )}
            {accessError && (
              <div className="connect-error server-projects-error" role="alert">
                {accessError}
              </div>
            )}
            {creating && (
              <div className="server-projects-create">
                <CreateProjectForm
                  key={user.id}
                  client={workspace.client}
                  onCreated={(created) => {
                    setCreating(false);
                    workspace.setExpanded(created.project.id, true);
                    void workspace.refresh();
                  }}
                  onCancel={() => setCreating(false)}
                />
              </div>
            )}
            {!list ? (
              listing && <p className="rc-empty">{msg('Loading…')}</p>
            ) : list.projects.length === 0 ? (
              <>
                <p className="rc-empty">{msg('No projects or review sessions yet.')}</p>
                <p className="rc-empty">{msg('Projects and sessions assigned to your account will appear here.')}</p>
              </>
            ) : (
              // Keyed by person, so nothing a row has read for one is shown to another.
              <ul key={user.id} className="server-project-list" aria-label={msg('Server projects')}>
                {list.projects.map(projectRow)}
              </ul>
            )}
          </>
        )}
      </div>
      {membersProject &&
        user &&
        // Outside the side panel, which on a narrow screen is a drawer the dialog would be held in.
        createPortal(
          <Dialog title={msg('Members')} className="wide server-members-dialog" onClose={() => setMembersOf(null)}>
            <ProjectMembersPanel
              key={`${user.id}:${membersProject.id}`}
              client={workspace.client}
              project={membersProject}
              currentUserId={user.id}
              serverOrigin={config.origin}
              onProjectAccessLost={(message) => {
                setMembersOf(null);
                setAccessError(message ?? null);
                workspace.setExpanded(membersProject.id, false);
                void workspace.refresh();
              }}
            />
          </Dialog>,
          document.body,
        )}
    </div>
  );
}
