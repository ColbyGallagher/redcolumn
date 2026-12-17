import { defaultFetch, getJson, responseError, type FetchLike } from './documentsApi.ts';

export type UserNotificationKind =
  | 'item_submitted'
  | 'item_returned'
  | 'item_released'
  | 'checker_edited'
  | 'checker_deleted'
  | 'lane_join';

export interface UserNotification {
  id: string;
  projectId: string;
  scopeId: string | null;
  laneId: string | null;
  kind: UserNotificationKind;
  itemKind: string | null;
  itemId: string | null;
  title: string;
  body: string;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationsResponse {
  notifications: UserNotification[];
  unreadCount: number;
}

export async function listNotifications(
  options: { unreadOnly?: boolean; limit?: number } = {},
  fetchImpl: FetchLike = defaultFetch,
): Promise<NotificationsResponse> {
  const params = new URLSearchParams();
  if (options.unreadOnly) params.set('unreadOnly', 'true');
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  const qs = params.toString();
  const data = await getJson<NotificationsResponse>(
    qs ? `/api/notifications?${qs}` : '/api/notifications',
    fetchImpl,
  );
  return {
    notifications: Array.isArray(data.notifications) ? data.notifications : [],
    unreadCount: typeof data.unreadCount === 'number' ? data.unreadCount : 0,
  };
}

export async function markNotificationRead(
  notificationId: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<void> {
  const res = await fetchImpl(`/api/notifications/${encodeURIComponent(notificationId)}/read`, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw await responseError(res);
}

export async function markAllNotificationsRead(fetchImpl: FetchLike = defaultFetch): Promise<void> {
  const res = await fetchImpl('/api/notifications/read-all', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw await responseError(res);
}
