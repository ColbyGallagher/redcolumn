import { msg } from '@nb/i18n';
import { ServerClientError, type ServerProjectSummary, type ServerSessionSummary } from '../connect/client.ts';
import type { ServerView } from './serverViews.ts';

/** What the Projects panel and the server's views call things. */

export function describeListError(err: unknown): string {
  if (err instanceof ServerClientError) return msg('Request failed ({code}).', { code: err.code });
  return msg('Could not reach the server. Check your connection and try again.');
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

/**
 * Whether signing out may go ahead. With changes the server has not confirmed, the person is asked
 * first, since they are not sent until the same person signs in here again. `ask` shows the question.
 */
export function signOutAllowed(hasUnsentChanges: boolean, name: string, ask: (question: string) => boolean): boolean {
  if (!hasUnsentChanges) return true;
  return ask(msg('Some changes have not been sent to the server yet. They are kept on this device and will be sent if {name} signs in here again. Sign out now?', { name }));
}
