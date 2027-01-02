import { getJson, responseError, type FetchLike } from './documentsApi.ts';

export type UserNotificationKind =
  | 'item_submitted'
  | 'item_returned'
  | 'item_released'
  | 'checker_edited'
  | 'checker_deleted'
  | 'lane_join'
  | 'project_admin_assigned'
  | 'review_session_assigned'
  | 'review_session_due_date_changed'
  | 'review_session_documents_changed'
  | 'document_added'
  | 'revision_added'
  | 'derived_revision_issued'
  | 'sheet_match_confirmed'
  | 'scope_revision_added'
  | 'review_session_created'
  | 'review_session_updated'
  | 'review_session_closed'
  | 'review_session_reopened'
  | 'review_session_reviewer_finished'
  | 'member_joined'
  | 'member_removed'
  | 'member_role_changed'
  | 'process_updated';

export interface UserNotification {
  id: string;
  projectId: string;
  projectName?: string;
  scopeId: string | null;
  laneId: string | null;
  actorUserId?: string | null;
  kind: UserNotificationKind | (string & {});
  itemKind: string | null;
  itemId: string | null;
  title: string;
  body: string;
  payload?: Record<string, unknown>;
  groupCount?: number;
  readAt: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface NotificationsResponse {
  notifications: UserNotification[];
  unreadCount: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export async function listNotifications(
  options: { unreadOnly?: boolean; limit?: number; before?: string; background?: boolean } = {},
  fetchImpl: FetchLike,
): Promise<NotificationsResponse> {
  const params = new URLSearchParams();
  if (options.unreadOnly) params.set('unreadOnly', 'true');
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.before) params.set('before', options.before);
  if (options.background) params.set('background', '1');
  const qs = params.toString();
  const data = await getJson<Partial<NotificationsResponse>>(
    qs ? `/api/notifications?${qs}` : '/api/notifications',
    fetchImpl,
  );
  return {
    notifications: Array.isArray(data.notifications) ? data.notifications : [],
    unreadCount: typeof data.unreadCount === 'number' ? data.unreadCount : 0,
    hasMore: data.hasMore === true,
    nextCursor: typeof data.nextCursor === 'string' && data.nextCursor.length > 0 ? data.nextCursor : null,
  };
}

export async function markNotificationRead(
  notificationId: string,
  fetchImpl: FetchLike,
): Promise<void> {
  const res = await fetchImpl(`/api/notifications/${encodeURIComponent(notificationId)}/read`, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw await responseError(res);
}

export async function markAllNotificationsRead(fetchImpl: FetchLike): Promise<void> {
  const res = await fetchImpl('/api/notifications/read-all', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw await responseError(res);
}
