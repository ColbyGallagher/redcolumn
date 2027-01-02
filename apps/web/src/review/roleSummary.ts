import { msg } from '@nb/i18n';
import type { ProjectRole } from '../connect/client';

/**
 * What the role may and may not do, shown where one is chosen. The help page has the full table.
 * `reviewersMayEditAny` is the project's own setting, or undefined while that is not known.
 */
export function projectRoleSummary(role: ProjectRole, reviewersMayEditAny: boolean | undefined): string {
  switch (role) {
    case 'project_admin':
      return msg('Invites and removes people, sets roles and the Process and issues edited revisions, as well as adding PDFs, marking up, replying and changing statuses.');
    case 'reviewer':
      if (reviewersMayEditAny === true) {
        return msg('Adds PDFs and revisions, marks up, comments, replies and changes statuses. Can also change and delete the comments of other people. Cannot manage members.');
      }
      if (reviewersMayEditAny === false) {
        return msg('Adds PDFs and revisions, marks up, comments, replies and changes statuses. Cannot change the comments of other people or manage members.');
      }
      return msg("Adds PDFs and revisions, marks up, comments, replies and changes statuses. Changes other people's comments only if the Process settings allow it. Cannot manage members.");
    case 'viewer':
      return msg('Reads and exports what they are shown. Cannot add, change or reply to anything, but can approve or return comments if named as a checker.');
  }
}

/** What was read of one project's Process settings, for the role guide. */
export interface ReviewerSetting {
  projectId: string;
  mayEditAny: boolean;
  sides: number;
}

export function reviewerSetting(projectId: string, settings: { reviewersMayEditAny?: boolean; lanes: readonly unknown[] }): ReviewerSetting {
  // The server applies the setting only where the project has a single side.
  return { projectId, mayEditAny: settings.lanes.length === 1 && settings.reviewersMayEditAny === true, sides: settings.lanes.length };
}

export function reviewersMayEditAnyIn(known: ReviewerSetting | undefined, projectId: string): boolean | undefined {
  return known?.projectId === projectId ? known.mayEditAny : undefined;
}

/** How many sides that project has, where it has been read. */
export const sidesIn = (known: ReviewerSetting | undefined, projectId: string): number | undefined =>
  known?.projectId === projectId ? known.sides : undefined;
