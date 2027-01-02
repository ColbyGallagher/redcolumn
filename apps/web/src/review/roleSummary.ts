import { msg } from '@nb/i18n';
import type { ProjectRole } from '../connect/client';

/**
 * What the role may and may not do, shown where one is chosen. The help page has the full table.
 * `reviewersMayEditAny` is the project's own setting, or undefined while that is not known, and
 * `onlyAuthor` that nobody but the author may change or delete a comment.
 */
export function projectRoleSummary(role: ProjectRole, reviewersMayEditAny: boolean | undefined, onlyAuthor = false): string {
  switch (role) {
    case 'project_admin':
      if (onlyAuthor) {
        return msg('Invites and removes people, sets roles and the Process and issues edited revisions, as well as adding PDFs, marking up, replying and changing statuses. Cannot change or delete the comments of other people.');
      }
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
  onlyAuthor: boolean;
  sides: number;
}

export function reviewerSetting(
  projectId: string,
  settings: { reviewersMayEditAny?: boolean; onlyAuthorMayEdit?: boolean; lanes: readonly unknown[] },
): ReviewerSetting {
  // The server applies the setting only where the project has a single side.
  const single = settings.lanes.length === 1;
  return {
    projectId,
    mayEditAny: single && settings.reviewersMayEditAny === true,
    onlyAuthor: single && settings.onlyAuthorMayEdit === true,
    sides: settings.lanes.length,
  };
}

export function onlyAuthorMayEditIn(known: ReviewerSetting | undefined, projectId: string): boolean {
  return known?.projectId === projectId && known.onlyAuthor;
}

export function reviewersMayEditAnyIn(known: ReviewerSetting | undefined, projectId: string): boolean | undefined {
  return known?.projectId === projectId ? known.mayEditAny : undefined;
}

/** How many sides that project has, where it has been read. */
export const sidesIn = (known: ReviewerSetting | undefined, projectId: string): number | undefined =>
  known?.projectId === projectId ? known.sides : undefined;
