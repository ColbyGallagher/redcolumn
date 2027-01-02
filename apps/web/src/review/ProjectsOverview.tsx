import { formattingLocale, msg } from '@nb/i18n';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { ServerProjectSummary } from '../connect/client';
import '../connect/connect.css';
import { openServerChooser } from '../connect/chooserRequest';
import { AssignProjectAdminDialog } from './AssignProjectAdminDialog';
import { CreateProjectForm } from './CreateProjectForm';
import { NewProject } from './NewProject';
import { serverLabel, useServerGroups } from './useServerGroups';
import { NotificationsPopover } from './NotificationsPopover';
import { notificationAction, requestNotificationTarget } from './notifications';
import { requestReviewSessionFocus } from './reviewSessions';
import { onNewProjectRequested, requestMembers, takeNewProject } from './newProjectRequest';
import { movedFocus, readEach, SUMMARY_READS_AT_ONCE, summarizeDocuments, type ProjectSummary } from './projectSummaries';
import { projectRoleLabel } from './ProjectMembersPanel';
import {
  answerNewProject,
  askForProject,
  askForProjectAdmin,
  canAssignProjectAdmin,
  describeListError,
  mayCreateProjects,
  projectHasNoAdmin,
} from './serverText';
import { projectView } from './serverViews';
import type { ServerWorkspace } from './serverWorkspace';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';
import { Retry } from '../connect/Retry';
import { tryServer } from './tryServer';
import { useServerName } from './useUnreachableText';

export interface ProjectsOverviewProps {
  workspace: ServerWorkspace;
  /** Who is signed in. Mount with `key={userId}`: what is read here is theirs. */
  userId: string;
  /** The id for the view's heading, which names it. */
  headingId: string;
}

/** Each project's summary: absent while it is being read, null when it could not be. */
function useProjectSummaries(workspace: ServerWorkspace, userId: string, projectIds: readonly string[], activityTick: number) {
  const { refreshes, uploaded } = useServerWorkspace(workspace);
  const [summaries, setSummaries] = useState<Readonly<Record<string, ProjectSummary | null>>>(() => {
    const cached = projectIds.flatMap((id) => {
      const documents = workspace.cachedDocuments(id);
      return documents ? [[id, summarizeDocuments(documents)] as const] : [];
    });
    return Object.fromEntries(cached);
  });
  // By value: the list is a new array each time it is read, and is read again after a refusal.
  const wantedIds = projectIds.join('\n');
  const finished = Object.values(uploaded).reduce((sum, count) => sum + count, 0);
  useEffect(() => {
    let live = true;
    void readEach(
      wantedIds ? wantedIds.split('\n') : [],
      SUMMARY_READS_AT_ONCE,
      async (id) => summarizeDocuments(await workspace.listDocuments(id)),
      (id, summary) => setSummaries((read) => ({ ...read, [id]: summary })),
      () => live && workspace.userId === userId,
    );
    return () => {
      live = false;
    };
  }, [workspace, userId, wantedIds, refreshes, finished, activityTick]);
  return summaries;
}

const formatDate = (iso: string) => new Intl.DateTimeFormat(formattingLocale(), { dateStyle: 'medium' }).format(new Date(iso));

function ProjectFacts({ summary }: { summary: ProjectSummary | null | undefined }) {
  if (summary === undefined) return <p className="project-card-facts">{msg('Loading…')}</p>;
  if (summary === null) return <p className="project-card-facts">{msg('Its documents could not be read.')}</p>;
  return (
    <p className="project-card-facts">
      <span>{msg('{count, plural, one {# document} other {# documents}}', { count: summary.documents })}</span>
      {summary.latestRevisionAt && <span>{msg('Latest revision added {date}', { date: formatDate(summary.latestRevisionAt) })}</span>}
    </p>
  );
}

/** All the signed-in person's projects, in the main area. */
export function ProjectsOverview({ workspace, userId, headingId }: ProjectsOverviewProps) {
  const { list, listing, listError, offline, refreshes } = useServerWorkspace(workspace);
  const serverName = useServerName(workspace);
  const [creating, setCreating] = useState(false);
  /** The form was asked for by "Invite people": an invitation belongs to a project. */
  const [thenInvite, setThenInvite] = useState(false);
  /** Asked for by the hosting window, and waiting for the list to say whether it may be used. */
  const [asked, setAsked] = useState<{ thenInvite: boolean } | null>(null);
  const [assigningProject, setAssigningProject] = useState<ServerProjectSummary | null>(null);
  /** It may not, or the list came to say no: who can is said in its place. */
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    const look = () => {
      const request = takeNewProject();
      if (request) setAsked(request);
    };
    look();
    return onNewProjectRequested(look);
  }, []);
  useEffect(() => {
    if (!asked) return;
    const answer = answerNewProject(list);
    if (answer === 'wait') return;
    setAsked(null);
    setRefused(answer === 'ask');
    if (answer === 'ask') return;
    setCreating(true);
    setThenInvite(asked.thenInvite);
  }, [asked, list]);
  // The list came to say no while the form was open: whom to ask is said in its place.
  if (creating && list && !mayCreateProjects(list)) {
    setCreating(false);
    setThenInvite(false);
    setRefused(true);
  }
  // In the desktop app: the list of servers, and the one the form is for when not this one.
  const groups = useServerGroups(workspace);
  const current = groups.find((g) => g.selected);
  const server = groups.length > 1 && current ? serverLabel(current) : null;
  const [createOn, setCreateOn] = useState<string | null>(null);
  const closeNew = useRef(() => {
    setCreating(false);
    setThenInvite(false);
    setCreateOn(null);
  }).current;
  const chosen = createOn ?? current?.key;
  const [activityTick, setActivityTick] = useState(0);
  const cards = useRef<HTMLUListElement>(null);
  const projects = list?.projects ?? [];
  const summaries = useProjectSummaries(workspace, userId, projects.filter((p) => p.role).map((p) => p.id), activityTick);

  const onCardKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const buttons = [...(cards.current?.querySelectorAll<HTMLButtonElement>('.project-card-open:not(:disabled)') ?? [])];
    const at = buttons.indexOf(e.target as HTMLButtonElement);
    const to = at < 0 ? null : movedFocus(e.key, at, buttons.length);
    if (to === null) return;
    e.preventDefault();
    buttons[to]?.focus();
  };

  const card = (project: ServerProjectSummary) => {
    const about = [project.number, project.description].filter(Boolean).join(' · ');
    const canAssign = canAssignProjectAdmin(project);
    const noAdmin = projectHasNoAdmin(project);
    return (
      <li key={project.id} className={project.role ? 'project-card' : 'project-card disabled'}>
        <div className="project-card-title">
          <h2>
            <button
              type="button"
              className="project-card-open"
              disabled={!project.role}
              onClick={() => workspace.showView(projectView(project.id))}
            >
              {project.name}
            </button>
          </h2>
          <div className="project-card-pills">
            {project.role && <span className="connect-pill">{projectRoleLabel(project.role)}</span>}
            {noAdmin && <span className="connect-pill">{msg('No admin')}</span>}
          </div>
        </div>
        {server && <p className="project-card-about">{msg('On {server}', { server })}</p>}
        {about && <p className="project-card-about">{about}</p>}
        {project.role ? (
          <ProjectFacts summary={summaries[project.id]} />
        ) : (
          <p className="project-card-facts">{msg('You are not a member of this project.')}</p>
        )}
        {canAssign ? (
          <div className="project-card-rescue">
            <p className="project-card-facts">{msg('This project has no admin.')}</p>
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
          <p className="project-card-facts">{askForProjectAdmin(list)}</p>
        ) : null}
      </li>
    );
  };

  return (
    <>
      <header className="server-view-header">
        <h1 id={headingId}>{msg('Projects')}</h1>
        <div className="server-view-actions">
          <NotificationsPopover
            getFetch={() => workspace.authenticatedFetch()}
            offline={!!offline}
            currentUserId={userId}
            refreshKey={refreshes}
            onActivity={() => {
              if (!creating && !assigningProject) {
                setActivityTick((n) => n + 1);
              }
            }}
            onOpenNotification={(item, opened) => {
              const action = notificationAction(item);
              if (!action) return;
              opened();
              if (action.target.kind === 'review_session') {
                requestReviewSessionFocus(action.target.projectId, action.target.sessionId);
              } else if (action.target.kind !== 'project') {
                requestNotificationTarget(action.target);
              }
              workspace.showView(projectView(action.target.projectId));
            }}
          />
          {mayCreateProjects(list) && (
            <button type="button" className="btn primary" aria-expanded={creating} disabled={!!offline} onClick={() => (creating ? closeNew() : setCreating(true))}>
              {msg('New project')}
            </button>
          )}
          <Retry
            attemptKey={`refresh:${workspace.storageKey}`}
            server={serverName}
            label={msg('Refresh')}
            busyLabel={msg('Refreshing…')}
            done={msg('Refreshed from {server}.', { server: serverName })}
            reachable={!offline}
            work={() => tryServer(workspace, 'refresh')}
          />
        </div>
      </header>
      {server && (
        <p className="connect-muted">
          {msg('These are the projects on {server}. Those on other servers are listed in the Collaborate panel.', { server })}{' '}
          <button type="button" className="link" onClick={openServerChooser}>
            {msg('Choose another server')}
          </button>
        </p>
      )}
      {!!listError && (
        <div className="connect-error" role="alert">
          {describeListError(listError)}
        </div>
      )}
      {/* With no projects, the empty list below already says it. */}
      {refused && list && !mayCreateProjects(list) && projects.length > 0 && (
        <p role="status" className="connect-muted">
          {askForProject(list)}
        </p>
      )}
      {creating && (
        <div className="server-view-create">
          {thenInvite && <p className="connect-muted">{msg('Invitations are made for a project. Create one, then invite people to it.')}</p>}
          {chosen !== undefined ? (
            <NewProject workspace={workspace} groups={groups} chosen={chosen} onChoose={setCreateOn} onClose={closeNew} thenInvite={thenInvite} />
          ) : (
          <CreateProjectForm
            client={workspace.client}
            onCreated={(created) => {
              setCreating(false);
              if (thenInvite) requestMembers(created.project.id);
              setThenInvite(false);
              workspace.showNewProject(userId, created.project.id);
            }}
            onCancel={() => {
              setCreating(false);
              setThenInvite(false);
            }}
            onRefused={() => void workspace.refresh()}
          />
          )}
        </div>
      )}
      {!list ? (
        listing && <p className="connect-muted">{msg('Loading…')}</p>
      ) : projects.length === 0 ? (
        <p className="connect-muted">
          {mayCreateProjects(list) ? msg('Projects assigned to your account will appear here.') : askForProject(list)}
        </p>
      ) : (
        <ul ref={cards} className="project-cards" aria-label={msg('All projects')} onKeyDown={onCardKey}>
          {projects.map(card)}
        </ul>
      )}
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
    </>
  );
}
