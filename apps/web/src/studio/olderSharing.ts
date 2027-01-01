// Live Sessions and Projects in OneDrive or shared folders are the older ways of sharing. Where this
// computer can host, they are shown only to somebody who already has one here.
import { currentSessions, readLocal, recentSessions } from './local.ts';
import { knownProjects, projectLinks } from './projects/local.ts';

/** `as-before`: hosting is not offered. `older`: kept for what is here, with no new ones. */
export type OlderShown = 'as-before' | 'older' | 'hidden';

export function olderSharing(hosting: boolean): { sessions: OlderShown; projects: OlderShown } {
  if (!hosting) return { sessions: 'as-before', projects: 'as-before' };
  const sessions = recentSessions().length > 0 || currentSessions().length > 0;
  const projects =
    knownProjects().length > 0 || Object.keys(projectLinks()).length > 0 || readLocal<unknown[]>('nb.projects.queue', []).length > 0;
  return { sessions: sessions ? 'older' : 'hidden', projects: projects ? 'older' : 'hidden' };
}
