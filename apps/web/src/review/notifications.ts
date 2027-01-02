import { formattingLocale, msg } from '@nb/i18n';
import type { DocumentSummary } from './documentsApi.ts';
import type { UserNotification, UserNotificationKind } from './notificationsApi.ts';

export type NotificationTarget =
  | { kind: 'review_session'; projectId: string; sessionId: string }
  | { kind: 'document'; projectId: string; documentId: string; revisionId?: string }
  | { kind: 'members'; projectId: string }
  | { kind: 'process'; projectId: string }
  | { kind: 'project'; projectId: string };

export interface NotificationAction {
  label: string;
  target: NotificationTarget;
}

export interface FormattedNotification {
  title: string;
  body: string;
  projectName: string | null;
}

/** Formats the unread badge label, returning `null` when there are no unread notifications. */
export function formatUnreadBadge(unreadCount: number): string | null {
  if (!Number.isFinite(unreadCount) || unreadCount <= 0) return null;
  const whole = Math.floor(unreadCount);
  if (whole <= 0) return null;
  return whole > 99 ? '99+' : String(whole);
}

/** Human-readable category label for a notification kind. */
export function notificationKindLabel(kind: UserNotificationKind | (string & {}), payload?: Record<string, unknown>): string {
  // A project with one side has no sides to name, so joining it is joining the project.
  if (kind === 'lane_join' && payload?.singleSide === true) return msg('Member joined');
  switch (kind) {
    case 'item_submitted':
      return msg('Submitted');
    case 'item_returned':
      return msg('Returned');
    case 'item_released':
      return msg('Released');
    case 'checker_edited':
      return msg('Edited by checker');
    case 'checker_deleted':
      return msg('Removed by checker');
    case 'lane_join':
      return msg('Side membership');
    case 'project_admin_assigned':
      return msg('Project admin');
    case 'review_session_assigned':
      return msg('Review session');
    case 'review_session_due_date_changed':
      return msg('Review due date');
    case 'review_session_documents_changed':
      return msg('Review documents updated');
    case 'document_added':
      return msg('Documents');
    case 'revision_added':
      return msg('New revision');
    case 'derived_revision_issued':
      return msg('Issued revision');
    case 'sheet_match_confirmed':
      return msg('Sheets confirmed');
    case 'scope_revision_added':
      return msg('Included revision');
    case 'review_session_created':
      return msg('Review session');
    case 'review_session_updated':
      return msg('Review updated');
    case 'review_session_closed':
      return msg('Review closed');
    case 'review_session_reopened':
      return msg('Review reopened');
    case 'review_session_reviewer_finished':
      return msg('Review finished');
    case 'member_joined':
      return msg('Member joined');
    case 'member_removed':
      return msg('Member removed');
    case 'member_role_changed':
      return msg('Role changed');
    case 'process_updated':
      return msg('Process');
    default:
      return msg('Notification');
  }
}

function str(payload: Record<string, unknown> | undefined, key: string): string {
  const v = payload?.[key];
  return typeof v === 'string' ? v.trim() : '';
}

function num(payload: Record<string, unknown> | undefined, key: string): number | null {
  const v = payload?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function roleLabel(role: string): string {
  switch (role) {
    case 'project_admin':
      return msg('Admin');
    case 'reviewer':
      return msg('Reviewer');
    case 'viewer':
      return msg('Viewer');
    default:
      return role || msg('Member');
  }
}

function formatCalendarDate(ymd: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return ymd;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Intl.DateTimeFormat(formattingLocale(), { dateStyle: 'medium' }).format(date);
}

function documentDisplayName(payload: Record<string, unknown> | undefined): string {
  const title = str(payload, 'documentTitle');
  const number = str(payload, 'documentNumber');
  return title || number;
}

/**
 * Formats a notification's localized wording from its structured `payload` facts.
 * Never relies on server-authored English text for project notification kinds, while preserving
 * a sensible fallback to `item.title` / `item.body` for existing or unknown future kinds.
 */
export function formatNotificationText(
  item: UserNotification,
  options: { currentUserId?: string } = {},
): FormattedNotification {
  const p = item.payload;
  const actor = str(p, 'actorName') || msg('Someone');
  const projectName = (item.projectName?.trim() || str(p, 'projectName')) || null;
  const inProject = projectName ? msg('In {project}', { project: projectName }) : '';

  switch (item.kind) {
    case 'lane_join': {
      if (p?.singleSide === true) {
        return {
          title: msg('{actor} joined the project', { actor }),
          body: inProject,
          projectName,
        };
      }
      const laneName = str(p, 'laneName');
      if (p?.singleSide === false && laneName) {
        return {
          title: msg('{actor} joined your side ({side})', { actor, side: laneName }),
          body: inProject,
          projectName,
        };
      }
      return {
        title: item.title || notificationKindLabel(item.kind),
        body: item.body || inProject,
        projectName,
      };
    }
    case 'document_added': {
      const count = Math.max(1, Math.trunc(item.groupCount ?? num(p, 'count') ?? 1));
      if (count > 1) {
        return {
          title: msg('{actor} added {count, plural, one {# document} other {# documents}}', { actor, count }),
          body: inProject,
          projectName,
        };
      }
      const doc = documentDisplayName(p);
      return {
        title: doc ? msg('{actor} added {document}', { actor, document: doc }) : msg('{actor} added a document', { actor }),
        body: inProject,
        projectName,
      };
    }
    case 'revision_added': {
      const doc = documentDisplayName(p);
      const rev = str(p, 'revisionLabel');
      return {
        title:
          doc && rev
            ? msg('{actor} added revision {revision} to {document}', { actor, revision: rev, document: doc })
            : doc
              ? msg('{actor} added a revision to {document}', { actor, document: doc })
              : msg('{actor} added a new revision', { actor }),
        body: inProject,
        projectName,
      };
    }
    case 'derived_revision_issued': {
      const doc = documentDisplayName(p);
      const rev = str(p, 'revisionLabel');
      return {
        title:
          doc && rev
            ? msg('{actor} issued revision {revision} of {document}', { actor, revision: rev, document: doc })
            : doc
              ? msg('{actor} issued a new revision of {document}', { actor, document: doc })
              : msg('{actor} issued a new revision', { actor }),
        body: inProject,
        projectName,
      };
    }
    case 'sheet_match_confirmed': {
      const doc = documentDisplayName(p);
      const rev = str(p, 'revisionLabel');
      return {
        title:
          doc && rev
            ? msg('{actor} confirmed sheet matches for {document} (rev {revision})', { actor, document: doc, revision: rev })
            : doc
              ? msg('{actor} confirmed sheet matches for {document}', { actor, document: doc })
              : msg('{actor} confirmed sheet matches', { actor }),
        body: inProject,
        projectName,
      };
    }
    case 'scope_revision_added': {
      const doc = documentDisplayName(p);
      const rev = str(p, 'revisionLabel');
      const scopeName = str(p, 'scopeName');
      return {
        title:
          doc && rev && scopeName
            ? msg('{actor} included revision {revision} of {document} in {scope}', {
                actor,
                revision: rev,
                document: doc,
                scope: scopeName,
              })
            : doc
              ? msg('{actor} included a revision of {document}', { actor, document: doc })
              : msg('{actor} included a new revision', { actor }),
        body: inProject,
        projectName,
      };
    }
    case 'review_session_created': {
      const session = str(p, 'sessionName');
      const dueDate = str(p, 'dueDate');
      const title = session
        ? msg('{actor} created review session {session}', { actor, session })
        : msg('{actor} created a review session', { actor });
      const body =
        dueDate && projectName
          ? msg('In {project} · Due {date}', { project: projectName, date: formatCalendarDate(dueDate) })
          : dueDate
            ? msg('Due {date}', { date: formatCalendarDate(dueDate) })
            : inProject;
      return { title, body, projectName };
    }
    case 'review_session_updated': {
      const session = str(p, 'sessionName');
      const changes = Array.isArray(p?.changes) ? (p.changes as string[]) : [];
      const hasDocs = changes.includes('documents');
      const hasReviewers = changes.includes('reviewers');
      const hasDue = changes.includes('due_date');
      let title: string;
      if (hasDocs && !hasReviewers && !hasDue && session) {
        title = msg('{actor} updated documents in {session}', { actor, session });
      } else if (hasReviewers && !hasDocs && !hasDue && session) {
        title = msg('{actor} updated reviewers in {session}', { actor, session });
      } else if (hasDue && !hasDocs && !hasReviewers && session) {
        title = msg('{actor} updated the due date for {session}', { actor, session });
      } else if (session) {
        title = msg('{actor} updated review session {session}', { actor, session });
      } else {
        title = msg('{actor} updated a review session', { actor });
      }
      return { title, body: inProject, projectName };
    }
    case 'review_session_closed': {
      const session = str(p, 'sessionName');
      return {
        title: session
          ? msg('{actor} closed review session {session}', { actor, session })
          : msg('{actor} closed a review session', { actor }),
        body: inProject,
        projectName,
      };
    }
    case 'review_session_reopened': {
      const session = str(p, 'sessionName');
      return {
        title: session
          ? msg('{actor} reopened review session {session}', { actor, session })
          : msg('{actor} reopened a review session', { actor }),
        body: inProject,
        projectName,
      };
    }
    case 'review_session_reviewer_finished': {
      const session = str(p, 'sessionName');
      return {
        title: session
          ? msg('{actor} finished reviewing {session}', { actor, session })
          : msg('{actor} finished a review', { actor }),
        body: inProject,
        projectName,
      };
    }
    case 'member_joined': {
      return {
        title: projectName
          ? msg('{actor} joined {project}', { actor, project: projectName })
          : msg('{actor} joined the project', { actor }),
        body: inProject,
        projectName,
      };
    }
    case 'member_removed': {
      const targetName = str(p, 'targetName') || msg('a member');
      const selfRemoved = p?.selfRemoved === true;
      return {
        title: selfRemoved
          ? projectName
            ? msg('{actor} left {project}', { actor, project: projectName })
            : msg('{actor} left the project', { actor })
          : msg('{actor} removed {member}', { actor, member: targetName }),
        body: inProject,
        projectName,
      };
    }
    case 'member_role_changed': {
      const targetUserId = str(p, 'targetUserId');
      const targetName = str(p, 'targetName') || msg('a member');
      const nextRole = roleLabel(str(p, 'nextRole'));
      const isSelf = Boolean(options.currentUserId && targetUserId && targetUserId === options.currentUserId);
      return {
        title: isSelf
          ? msg('{actor} changed your role to {role}', { actor, role: nextRole })
          : msg('{actor} changed {member} to {role}', { actor, member: targetName, role: nextRole }),
        body: inProject,
        projectName,
      };
    }
    case 'process_updated': {
      return {
        title: msg('{actor} updated process settings', { actor }),
        body: inProject,
        projectName,
      };
    }
    default: {
      return {
        title: item.title || notificationKindLabel(item.kind),
        body: item.body || inProject,
        projectName,
      };
    }
  }
}

/** Determines where clicking a notification should navigate, and its localized action label. */
export function notificationAction(item: UserNotification): NotificationAction | null {
  if (!item.projectId) return null;

  if (item.itemKind === 'review_session' && item.itemId) {
    return {
      label: msg('Open session'),
      target: { kind: 'review_session', projectId: item.projectId, sessionId: item.itemId },
    };
  }
  if (item.itemKind === 'document' && item.itemId) {
    const revId = str(item.payload, 'revisionId');
    return {
      label: msg('Open document'),
      target: {
        kind: 'document',
        projectId: item.projectId,
        documentId: item.itemId,
        ...(revId ? { revisionId: revId } : {}),
      },
    };
  }
  if (item.itemKind === 'members' || item.kind === 'project_admin_assigned') {
    return {
      label: msg('Open members'),
      target: { kind: 'members', projectId: item.projectId },
    };
  }
  if (item.itemKind === 'process' || item.kind === 'process_updated' || item.kind === 'lane_join') {
    return {
      label: msg('Open process'),
      target: { kind: 'process', projectId: item.projectId },
    };
  }
  return {
    label: msg('Open project'),
    target: { kind: 'project', projectId: item.projectId },
  };
}

let pendingTarget: NotificationTarget | null = null;

/** Queues a notification navigation target for `ProjectHome` to consume once mounted. */
export function requestNotificationTarget(target: NotificationTarget): void {
  pendingTarget = target;
}

/** Returns the pending notification target for `projectId` without consuming it. */
export function peekNotificationTarget(projectId: string): NotificationTarget | null {
  return pendingTarget && pendingTarget.projectId === projectId ? pendingTarget : null;
}

/** Consumes a pending notification target for `projectId`, if one matches. */
export function takeNotificationTarget(projectId: string): NotificationTarget | null {
  if (!pendingTarget || pendingTarget.projectId !== projectId) return null;
  const target = pendingTarget;
  pendingTarget = null;
  return target;
}

/** Appends a page of older notifications while deduplicating by id. */
export function mergeNotificationPages(
  existing: readonly UserNotification[],
  incoming: readonly UserNotification[],
): UserNotification[] {
  if (incoming.length === 0) return [...existing];
  const seen = new Set(existing.map((n) => n.id));
  const out = [...existing];
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

export interface NotificationListSnapshot {
  notifications: UserNotification[];
  unreadCount: number;
  hasMore: boolean;
  nextCursor: string | null;
}

/**
 * Merges a background poll (first page) into the currently loaded list without discarding
 * additional pages loaded via "Show more". Also reports which notifications are newly arrived
 * or updated (e.g. a grouped upload whose count increased) so the surrounding view can refresh.
 */
export function mergePolledNotifications(
  prev: NotificationListSnapshot,
  incoming: NotificationListSnapshot,
): { next: NotificationListSnapshot; changed: UserNotification[] } {
  const prevById = new Map(prev.notifications.map((n) => [n.id, n]));
  const incomingById = new Map(incoming.notifications.map((n) => [n.id, n]));
  const changed: UserNotification[] = [];

  for (const item of incoming.notifications) {
    const old = prevById.get(item.id);
    if (
      !old ||
      (item.groupCount ?? 1) !== (old.groupCount ?? 1) ||
      (item.updatedAt ?? item.createdAt) !== (old.updatedAt ?? old.createdAt)
    ) {
      changed.push(item);
    }
  }

  // Keep brand-new items from incoming at the top, followed by existing items updated in place
  // so the reader's loaded older pages remain intact.
  const brandNew = incoming.notifications.filter((n) => !prevById.has(n.id));
  const updatedExisting = prev.notifications.map((old) => incomingById.get(old.id) ?? old);
  const merged = [...brandNew, ...updatedExisting];

  const hasExtraPagesLoaded = prev.notifications.length > incoming.notifications.length;
  return {
    next: {
      notifications: merged,
      unreadCount: incoming.unreadCount,
      hasMore: hasExtraPagesLoaded ? prev.hasMore : incoming.hasMore,
      nextCursor: hasExtraPagesLoaded ? prev.nextCursor : incoming.nextCursor,
    },
    changed,
  };
}

export type DocumentNotificationOpenResult =
  | { status: 'ready'; revisionId: string }
  | { status: 'preparing'; message: string }
  | { status: 'failed'; message: string }
  | { status: 'missing'; message: string };

/** Decides whether a document notification can be opened now, or why it cannot. */
export function resolveDocumentNotificationOpen(
  documents: readonly DocumentSummary[],
  documentId: string,
  revisionId?: string,
): DocumentNotificationOpenResult {
  const doc = documents.find((d) => d.id === documentId);
  if (!doc || doc.revisions.length === 0) {
    return { status: 'missing', message: msg('This document is no longer available.') };
  }
  const rev =
    (revisionId ? doc.revisions.find((r) => r.id === revisionId) : undefined) ??
    doc.revisions.at(-1);
  if (!rev) {
    return { status: 'missing', message: msg('This document revision is no longer available.') };
  }
  if (rev.processingStatus === 'ready') {
    return { status: 'ready', revisionId: rev.id };
  }
  if (rev.processingStatus === 'failed') {
    return { status: 'failed', message: msg('This document could not be prepared and cannot be opened.') };
  }
  return { status: 'preparing', message: msg('This document is still being prepared. Try again in a moment.') };
}

/** Optimistically marks one notification read in local state and updates `unreadCount`. */
export function applyMarkRead(
  items: readonly UserNotification[],
  unreadCount: number,
  id: string,
  nowIso: string = new Date().toISOString(),
): { notifications: UserNotification[]; unreadCount: number } {
  let decremented = false;
  const notifications = items.map((item) => {
    if (item.id !== id) return item;
    if (item.readAt === null) decremented = true;
    return item.readAt === null ? { ...item, readAt: nowIso } : item;
  });
  return {
    notifications,
    unreadCount: decremented ? Math.max(0, unreadCount - 1) : unreadCount,
  };
}

/** Optimistically marks all notifications read in local state. */
export function applyMarkAllRead(
  items: readonly UserNotification[],
  nowIso: string = new Date().toISOString(),
): { notifications: UserNotification[]; unreadCount: number } {
  return {
    notifications: items.map((item) => (item.readAt === null ? { ...item, readAt: nowIso } : item)),
    unreadCount: 0,
  };
}
