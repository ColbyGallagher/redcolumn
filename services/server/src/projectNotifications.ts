import type { RecordNotificationInput } from './notificationStore.ts';
import type { ProjectRole } from './schema.ts';

export type ReviewSessionChangeKind = 'documents' | 'reviewers' | 'due_date';

function docLabel(documentNumber: string, documentTitle: string): string {
  const title = documentTitle.trim();
  const num = documentNumber.trim();
  return title || num || 'document';
}

export function buildDocumentAddedNotification(input: {
  projectId: string;
  projectName: string;
  actorUserId: string;
  actorName: string;
  documentId: string;
  documentNumber: string;
  documentTitle: string;
  revisionId: string;
  revisionLabel: string;
}): RecordNotificationInput {
  const label = docLabel(input.documentNumber, input.documentTitle);
  const payload = {
    actorName: input.actorName,
    projectName: input.projectName,
    documentId: input.documentId,
    documentNumber: input.documentNumber,
    documentTitle: input.documentTitle,
    revisionId: input.revisionId,
    revisionLabel: input.revisionLabel,
    count: 1,
  };
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'document_added',
    itemKind: 'document',
    itemId: input.documentId,
    title: `${input.actorName} added ${label}`,
    body: input.projectName,
    payload,
    groupKey: `document_added:${input.actorUserId}`,
    mergeGrouped: (_existing, nextCount) => ({
      payload: {
        actorName: input.actorName,
        projectName: input.projectName,
        count: nextCount,
      },
      title: `${input.actorName} added ${nextCount} documents`,
      body: input.projectName,
      itemKind: 'project',
      itemId: input.projectId,
    }),
  };
}

export function buildRevisionAddedNotification(input: {
  projectId: string;
  projectName: string;
  actorUserId: string;
  actorName: string;
  documentId: string;
  documentNumber: string;
  documentTitle: string;
  revisionId: string;
  revisionLabel: string;
}): RecordNotificationInput {
  const label = docLabel(input.documentNumber, input.documentTitle);
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'revision_added',
    itemKind: 'document',
    itemId: input.documentId,
    title: `${input.actorName} added revision ${input.revisionLabel} to ${label}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      documentId: input.documentId,
      documentNumber: input.documentNumber,
      documentTitle: input.documentTitle,
      revisionId: input.revisionId,
      revisionLabel: input.revisionLabel,
    },
  };
}

export function buildDerivedRevisionIssuedNotification(input: {
  projectId: string;
  projectName: string;
  actorUserId: string;
  actorName: string;
  documentId: string;
  documentNumber: string;
  documentTitle: string;
  revisionId: string;
  revisionLabel: string;
  sourceLabel?: string | null;
}): RecordNotificationInput {
  const label = docLabel(input.documentNumber, input.documentTitle);
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'derived_revision_issued',
    itemKind: 'document',
    itemId: input.documentId,
    title: `${input.actorName} issued revision ${input.revisionLabel} of ${label}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      documentId: input.documentId,
      documentNumber: input.documentNumber,
      documentTitle: input.documentTitle,
      revisionId: input.revisionId,
      revisionLabel: input.revisionLabel,
      ...(input.sourceLabel ? { sourceLabel: input.sourceLabel } : {}),
    },
  };
}

export function buildSheetMatchConfirmedNotification(input: {
  projectId: string;
  projectName: string;
  actorUserId: string;
  actorName: string;
  documentId: string;
  documentNumber: string;
  documentTitle: string;
  revisionId: string;
  revisionLabel: string;
}): RecordNotificationInput {
  const label = docLabel(input.documentNumber, input.documentTitle);
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'sheet_match_confirmed',
    itemKind: 'document',
    itemId: input.documentId,
    title: `${input.actorName} confirmed sheet matches for ${label} (rev ${input.revisionLabel})`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      documentId: input.documentId,
      documentNumber: input.documentNumber,
      documentTitle: input.documentTitle,
      revisionId: input.revisionId,
      revisionLabel: input.revisionLabel,
    },
  };
}

export function buildScopeRevisionAddedNotification(input: {
  projectId: string;
  projectName: string;
  scopeId: string;
  scopeName: string;
  actorUserId: string;
  actorName: string;
  documentId: string;
  documentNumber: string;
  documentTitle: string;
  revisionId: string;
  revisionLabel: string;
}): RecordNotificationInput {
  const label = docLabel(input.documentNumber, input.documentTitle);
  return {
    projectId: input.projectId,
    scopeId: input.scopeId,
    actorUserId: input.actorUserId,
    kind: 'scope_revision_added',
    itemKind: 'document',
    itemId: input.documentId,
    title: `${input.actorName} included revision ${input.revisionLabel} of ${label} in ${input.scopeName}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      scopeName: input.scopeName,
      documentId: input.documentId,
      documentNumber: input.documentNumber,
      documentTitle: input.documentTitle,
      revisionId: input.revisionId,
      revisionLabel: input.revisionLabel,
    },
  };
}

export function buildReviewSessionCreatedNotification(input: {
  projectId: string;
  projectName: string;
  sessionId: string;
  sessionName: string;
  actorUserId: string;
  actorName: string;
  documentCount: number;
  dueDate: string | null;
}): RecordNotificationInput {
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'review_session_created',
    itemKind: 'review_session',
    itemId: input.sessionId,
    title: `${input.actorName} created review session ${input.sessionName}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      sessionName: input.sessionName,
      documentCount: input.documentCount,
      ...(input.dueDate ? { dueDate: input.dueDate } : {}),
    },
  };
}

export function buildReviewSessionUpdatedNotification(input: {
  projectId: string;
  projectName: string;
  sessionId: string;
  sessionName: string;
  actorUserId: string;
  actorName: string;
  changes: readonly ReviewSessionChangeKind[];
  dueDate: string | null;
}): RecordNotificationInput {
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'review_session_updated',
    itemKind: 'review_session',
    itemId: input.sessionId,
    title: `${input.actorName} updated review session ${input.sessionName}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      sessionName: input.sessionName,
      changes: [...input.changes],
      ...(input.dueDate ? { dueDate: input.dueDate } : {}),
    },
  };
}

export function buildReviewSessionClosedNotification(input: {
  projectId: string;
  projectName: string;
  sessionId: string;
  sessionName: string;
  actorUserId: string;
  actorName: string;
}): RecordNotificationInput {
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'review_session_closed',
    itemKind: 'review_session',
    itemId: input.sessionId,
    title: `${input.actorName} closed review session ${input.sessionName}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      sessionName: input.sessionName,
    },
  };
}

export function buildReviewSessionReopenedNotification(input: {
  projectId: string;
  projectName: string;
  sessionId: string;
  sessionName: string;
  actorUserId: string;
  actorName: string;
}): RecordNotificationInput {
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'review_session_reopened',
    itemKind: 'review_session',
    itemId: input.sessionId,
    title: `${input.actorName} reopened review session ${input.sessionName}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      sessionName: input.sessionName,
    },
  };
}

export function buildReviewSessionReviewerFinishedNotification(input: {
  projectId: string;
  projectName: string;
  sessionId: string;
  sessionName: string;
  actorUserId: string;
  actorName: string;
}): RecordNotificationInput {
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'review_session_reviewer_finished',
    itemKind: 'review_session',
    itemId: input.sessionId,
    title: `${input.actorName} finished reviewing ${input.sessionName}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      sessionName: input.sessionName,
    },
  };
}

export function buildMemberJoinedNotification(input: {
  projectId: string;
  projectName: string;
  actorUserId: string;
  actorName: string;
  role: ProjectRole;
}): RecordNotificationInput {
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'member_joined',
    itemKind: 'members',
    itemId: input.actorUserId,
    title: `${input.actorName} joined ${input.projectName}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      role: input.role,
    },
  };
}

export function buildMemberRemovedNotification(input: {
  projectId: string;
  projectName: string;
  actorUserId: string;
  actorName: string;
  targetUserId: string;
  targetName: string;
  selfRemoved: boolean;
}): RecordNotificationInput {
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'member_removed',
    itemKind: 'members',
    itemId: input.targetUserId,
    title: input.selfRemoved
      ? `${input.actorName} left ${input.projectName}`
      : `${input.actorName} removed ${input.targetName}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      targetName: input.targetName,
      selfRemoved: input.selfRemoved,
    },
  };
}

export function buildMemberRoleChangedNotification(input: {
  projectId: string;
  projectName: string;
  actorUserId: string;
  actorName: string;
  targetUserId: string;
  targetName: string;
  previousRole: ProjectRole;
  nextRole: ProjectRole;
}): RecordNotificationInput {
  return {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    kind: 'member_role_changed',
    itemKind: 'members',
    itemId: input.targetUserId,
    title: `${input.actorName} changed ${input.targetName}'s role to ${input.nextRole}`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      targetUserId: input.targetUserId,
      targetName: input.targetName,
      previousRole: input.previousRole,
      nextRole: input.nextRole,
    },
  };
}

export function buildProcessUpdatedNotification(input: {
  projectId: string;
  projectName: string;
  scopeId: string;
  scopeName: string;
  actorUserId: string;
  actorName: string;
}): RecordNotificationInput {
  return {
    projectId: input.projectId,
    scopeId: input.scopeId,
    actorUserId: input.actorUserId,
    kind: 'process_updated',
    itemKind: 'process',
    itemId: input.scopeId,
    title: `${input.actorName} updated process settings`,
    body: input.projectName,
    payload: {
      actorName: input.actorName,
      projectName: input.projectName,
      scopeName: input.scopeName,
    },
  };
}
