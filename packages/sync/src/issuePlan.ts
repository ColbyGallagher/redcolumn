import type { StatusDef } from '@nb/ops';

/** An issue's title is taken from what its markup says, no longer than this. */
export const MAX_ISSUE_TITLE = 200;
/** The status an issue is raised with when the document was given no project statuses. */
export const FALLBACK_ISSUE_STATUS = 'open';

export interface IssuePlanMarkup {
  id: string;
  groupId?: string | null;
  authorId?: string | null;
  comment?: string | null;
  text?: string | null;
  subject?: string | null;
  mayEdit: boolean;
}

export interface IssuePlanExisting {
  id: string;
  raisedByUserId: string;
}

export type EnsureIssuePlan =
  | { kind: 'existing'; issueId: string }
  | { kind: 'link'; issueId: string; markupId: string }
  | { kind: 'create'; title: string; status: string; markupIds: string[] };

/**
 * Shared planning logic for raising or reusing a markup's issue across both `SyncDocument` (open
 * drawing) and the project comment register.
 *
 * Markups grouped together (`groupId`) are one comment:
 * - If this markup already has an issue, reuse it.
 * - If another markup in the same group already has an issue, reuse that issue and link this
 *   markup when the caller may edit the markup and change that issue.
 * - Otherwise raise one new issue with this markup first (so `raisedBy` is this markup's author)
 *   and include every other markup in the same group that is by the same author or that this
 *   person may edit.
 */
export function planEnsureIssue(params: {
  target: IssuePlanMarkup;
  existingIssue: IssuePlanExisting | null;
  groupIssue: IssuePlanExisting | null;
  siblings: readonly IssuePlanMarkup[];
  canChangeGroupIssue: boolean;
  statuses?: readonly StatusDef[];
}): EnsureIssuePlan {
  const { target, existingIssue, groupIssue, siblings, canChangeGroupIssue, statuses } = params;
  if (existingIssue) {
    return { kind: 'existing', issueId: existingIssue.id };
  }
  if (groupIssue) {
    if (target.mayEdit && canChangeGroupIssue) {
      return { kind: 'link', issueId: groupIssue.id, markupId: target.id };
    }
    return { kind: 'existing', issueId: groupIssue.id };
  }
  const initial = statuses?.find((s) => s.category === 'open') ?? statuses?.[0];
  const title = (target.comment || target.text || target.subject || '').trim().slice(0, MAX_ISSUE_TITLE);
  const rest = target.groupId
    ? siblings
        .filter(
          (m) =>
            m.groupId === target.groupId &&
            m.id !== target.id &&
            ((target.authorId != null && m.authorId === target.authorId) || m.mayEdit),
        )
        .map((m) => m.id)
    : [];
  return {
    kind: 'create',
    title,
    status: initial?.id ?? FALLBACK_ISSUE_STATUS,
    markupIds: [target.id, ...rest],
  };
}
