import { msg } from '@nb/i18n';
import { ServerClientError, type ServerProjectSummary, type ServerSessionsResponse, type ServerSessionSummary } from '../connect/client.ts';
import type { ServerView } from './serverViews.ts';

/** What the Projects panel and the server's views call things. */

export function describeListError(err: unknown): string {
  if (err instanceof ServerClientError) return msg('Request failed ({code}).', { code: err.code });
  return msg('Could not reach the server. Check your connection and try again.');
}

/** Whether to offer creating a project: not until the server's list is here, and not when it says no. */
export function mayCreateProjects(list: ServerSessionsResponse | null): boolean {
  return !!list && list.canCreateProjects !== false;
}

/** What to do about a new project asked for from elsewhere, once the server's list says. */
export function answerNewProject(list: ServerSessionsResponse | null): 'wait' | 'form' | 'ask' {
  if (!list) return 'wait';
  return mayCreateProjects(list) ? 'form' : 'ask';
}

/** For somebody with no project who may not create one: whom to ask. */
export function askForProject(list: ServerSessionsResponse): string {
  return list.serverAdminName
    ? msg("Ask a project's Admin to invite you, or ask {name} or a server admin to create a project.", { name: list.serverAdminName })
    : msg("Ask a project's Admin to invite you, or ask a server admin to create a project.");
}

/** Whether to offer assigning an admin to this project: only when the server explicitly says yes. */
export function canAssignProjectAdmin(project: ServerProjectSummary): boolean {
  return project.canAssignAdmin === true;
}

/** Whether the server explicitly reported that this project has no active admin. */
export function projectHasNoAdmin(project: ServerProjectSummary): boolean {
  return project.hasActiveAdmin === false;
}

/** For a member of a project with no active admin: whom to ask. */
export function askForProjectAdmin(list: ServerSessionsResponse): string {
  return list.serverAdminName
    ? msg('This project has no admin. Ask {name} or a server admin to assign one.', { name: list.serverAdminName })
    : msg('This project has no admin. Ask a server admin to assign one.');
}

/** Whether the server reported that the signed-in member is not on any side of this project yet. */
export function projectNeedsSide(project: ServerProjectSummary): boolean {
  return project.needsSide === true;
}

/** Plain-language notice for a member who is not on any side of a project yet. */
export function needsSideNotice(project: ServerProjectSummary): string {
  if (project.oneSide) {
    return project.role === 'project_admin'
      ? msg('You do not have access to this project’s documents yet. Open Process and give yourself access.')
      : msg('You do not have access to this project’s documents yet. Ask a project Admin to give you access in Process.');
  }
  if (project.role === 'project_admin') {
    return msg('You are not on a side in this project yet. Open Process and add yourself to a side to see its documents and comments.');
  }
  return msg('You are not on a side in this project yet. Ask a project Admin to add you to a side in Process so you can see its documents and comments.');
}

export function sessionStateLabel(state: ServerSessionSummary['state']): string {
  if (state === 'open') return msg('Open');
  if (state === 'locked') return msg('Locked');
  if (state === 'closed') return msg('Closed');
  return msg('Active');
}

/** A view's tab title. A project is named only while `projects`, the signed-in person's, lists it. */
export function viewTitle(view: ServerView, projects: readonly ServerProjectSummary[] | undefined): string {
  if (view.kind === 'projects') return msg('All projects');
  return projects?.find((p) => p.id === view.projectId)?.name ?? msg('Project');
}

/** What signing out would leave unfinished here. */
export interface UnsentWork {
  /** Changes to a server document that the server has not confirmed, or refused. */
  changes: boolean;
  /** Whether some of them are not saved on this device, so closing this window loses them. */
  onlyInWindow: boolean;
  /** A PDF still being sent to a project. */
  upload: boolean;
}

export const NO_UNSENT_WORK: UnsentWork = { changes: false, onlyInWindow: false, upload: false };

/**
 * Whether signing out may go ahead. With changes the server has not confirmed, or a PDF still
 * being sent, the person is asked first, since they wait for the same person to sign in here
 * again. `ask` shows the question.
 */
export function signOutAllowed(work: UnsentWork, name: string, ask: (question: string) => boolean): boolean {
  if (!work.changes && !work.upload) return true;
  const parts: string[] = [];
  if (work.changes && work.onlyInWindow) {
    parts.push(msg('Some changes have not been sent to the server yet. They are kept in this window until it closes, and will be sent if {name} signs in here again before then.', { name }));
  } else if (work.changes) {
    parts.push(msg('Some changes have not been sent to the server yet. They are kept on this device and will be sent if {name} signs in here again and opens the drawing.', { name }));
  }
  if (work.upload) {
    parts.push(msg('A PDF is still being sent. It stops, and can be resumed if {name} signs in here again before this page is reloaded.', { name }));
  }
  parts.push(msg('Sign out now?'));
  return ask(parts.join(' '));
}
