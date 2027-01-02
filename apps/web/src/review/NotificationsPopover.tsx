import { formattingLocale, msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ServerClientError } from '../connect/client';
import {
  applyMarkAllRead,
  applyMarkRead,
  formatNotificationText,
  formatUnreadBadge,
  mergeNotificationPages,
  mergePolledNotifications,
  notificationAction,
  notificationKindLabel,
  type NotificationListSnapshot,
} from './notifications';
import type { FetchLike } from './documentsApi';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  type UserNotification,
} from './notificationsApi';

/** Background polling interval while the tab is visible so new notifications appear without reloading. */
const POLL_INTERVAL_MS = 30_000;
const PAGE_LIMIT = 25;

export interface NotificationsPopoverProps {
  /** The signed-in person's `fetch`, asked for when a call is made: in the desktop app it goes to the chosen server. */
  getFetch: () => FetchLike;
  offline?: boolean;
  /** Signed-in user's id, used to phrase notifications about their own role ("your role"). */
  currentUserId?: string;
  /** Increment to trigger a background refresh of the notification list and badge. */
  refreshKey?: number;
  /** Called when the user clicks to open a notification target (e.g. a document, review session, members or process). */
  /** Goes to what the notification is about, and calls `opened` if it does: the person may decide to stay. */
  onOpenNotification?: (item: UserNotification, opened: () => void) => void;
  /** Called when newly arrived or updated notifications are seen after initial load, so surrounding views can refresh. */
  onActivity?: (changed: readonly UserNotification[]) => void;
}

const formatTimestamp = (iso: string): string =>
  new Intl.DateTimeFormat(formattingLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

/** Header button with unread count pill and expandable notification panel. */
export function NotificationsPopover({
  getFetch,
  offline = false,
  currentUserId,
  refreshKey = 0,
  onOpenNotification,
  onActivity,
}: NotificationsPopoverProps) {
  const fetchRef = useRef(getFetch);
  fetchRef.current = getFetch;
  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<NotificationListSnapshot>({
    notifications: [],
    unreadCount: 0,
    hasMore: false,
    nextCursor: null,
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const inFlightLoadsRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);
  const pollStoppedRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;
  const busyRef = useRef(false);
  busyRef.current = loading || loadingMore || markingAll || busyId !== null;

  const { notifications, unreadCount, hasMore, nextCursor } = state;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (offline) return;
    pollStoppedRef.current = false;
    const seq = ++requestSeqRef.current;
    inFlightLoadsRef.current += 1;
    setLoading(true);
    setError(null);
    try {
      const res = await listNotifications({ limit: PAGE_LIMIT }, fetchRef.current());
      if (mountedRef.current && requestSeqRef.current === seq) {
        const wasLoaded = hasLoadedOnceRef.current;
        const changed = wasLoaded ? mergePolledNotifications(stateRef.current, res).changed : [];
        hasLoadedOnceRef.current = true;
        setState({
          notifications: res.notifications,
          unreadCount: res.unreadCount,
          hasMore: res.hasMore,
          nextCursor: res.nextCursor,
        });
        if (wasLoaded && changed.length > 0) {
          onActivityRef.current?.(changed);
        }
      }
    } catch (err) {
      if (err instanceof ServerClientError && (err.status === 401 || err.status === 403)) {
        pollStoppedRef.current = true;
      }
      if (mountedRef.current && requestSeqRef.current === seq) {
        setError(msg('Could not load notifications.'));
      }
    } finally {
      inFlightLoadsRef.current = Math.max(0, inFlightLoadsRef.current - 1);
      if (mountedRef.current && inFlightLoadsRef.current === 0) {
        setLoading(false);
      }
    }
  }, [offline]);

  const poll = useCallback(async () => {
    if (offline || pollStoppedRef.current || pollInFlightRef.current || busyRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    pollInFlightRef.current = true;
    const seqAtStart = requestSeqRef.current;
    try {
      const res = await listNotifications({ limit: PAGE_LIMIT, background: true }, fetchRef.current());
      // If a user-initiated load, loadMore, or mark-read ran while this poll was in flight,
      // do not overwrite or disturb its result.
      if (!mountedRef.current || requestSeqRef.current !== seqAtStart || busyRef.current) return;
      const wasLoaded = hasLoadedOnceRef.current;
      const { next, changed } = mergePolledNotifications(stateRef.current, res);
      hasLoadedOnceRef.current = true;
      setState(next);
      if (wasLoaded && changed.length > 0) {
        onActivityRef.current?.(changed);
      }
    } catch (err) {
      // Stop background polling if the session ended or access was revoked; never turn a
      // failed background poll into a sign-out, offline state, or overwrite a user-facing error.
      if (err instanceof ServerClientError && (err.status === 401 || err.status === 403)) {
        pollStoppedRef.current = true;
      }
    } finally {
      pollInFlightRef.current = false;
    }
  }, [offline]);

  const loadMore = async () => {
    if (offline || loadingMore || !hasMore || !nextCursor) return;
    const seq = ++requestSeqRef.current;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await listNotifications({ limit: PAGE_LIMIT, before: nextCursor }, fetchRef.current());
      if (mountedRef.current && requestSeqRef.current === seq) {
        setState((prev) => ({
          notifications: mergeNotificationPages(prev.notifications, res.notifications),
          unreadCount: res.unreadCount,
          hasMore: res.hasMore,
          nextCursor: res.nextCursor,
        }));
      }
    } catch {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setError(msg('Could not load more notifications.'));
      }
    } finally {
      if (mountedRef.current) {
        setLoadingMore(false);
      }
    }
  };

  useEffect(() => {
    if (offline) {
      requestSeqRef.current += 1;
      setOpen(false);
      setLoading(false);
      return;
    }
    void load();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [load, offline, refreshKey]);

  // Poll periodically while the page is visible and refresh on focus/visibility return.
  useEffect(() => {
    if (offline) return;
    const timer = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    const onFocus = () => void poll();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, [poll, offline]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const onToggle = () => {
    if (offline) return;
    const next = !open;
    setOpen(next);
    if (next) void load();
  };

  const onMarkOne = async (id: string) => {
    if (offline || busyId) return;
    requestSeqRef.current += 1;
    setBusyId(id);
    try {
      await markNotificationRead(id, fetchRef.current());
      if (!mountedRef.current) return;
      requestSeqRef.current += 1;
      setState((prev) => ({
        ...prev,
        ...applyMarkRead(prev.notifications, prev.unreadCount, id),
      }));
    } catch {
      if (mountedRef.current) {
        setError(msg('Could not update notification.'));
      }
    } finally {
      if (mountedRef.current) {
        setBusyId(null);
      }
    }
  };

  const onMarkAll = async () => {
    if (offline || markingAll || unreadCount === 0) return;
    requestSeqRef.current += 1;
    setMarkingAll(true);
    try {
      await markAllNotificationsRead(fetchRef.current());
      if (!mountedRef.current) return;
      requestSeqRef.current += 1;
      setState((prev) => ({
        ...prev,
        ...applyMarkAllRead(prev.notifications),
      }));
    } catch {
      if (mountedRef.current) {
        setError(msg('Could not update notifications.'));
      }
    } finally {
      if (mountedRef.current) {
        setMarkingAll(false);
      }
    }
  };

  const badge = formatUnreadBadge(unreadCount);

  return (
    <div ref={wrapRef} className="notifications-wrap">
      <button
        type="button"
        className="btn notifications-trigger"
        aria-expanded={open}
        aria-haspopup="true"
        disabled={offline}
        onClick={onToggle}
      >
        <span>{msg('Notifications')}</span>
        {badge && (
          <span
            className="connect-pill notifications-badge"
            aria-label={msg('{count, plural, one {# unread notification} other {# unread notifications}}', { count: unreadCount })}
          >
            {badge}
          </span>
        )}
      </button>
      {open && (
        <section className="notifications-panel" aria-label={msg('Notifications')}>
          <div className="notifications-panel-head">
            <h3>{msg('Notifications')}</h3>
            <button
              type="button"
              className="btn small flat"
              disabled={unreadCount === 0 || markingAll}
              onClick={() => void onMarkAll()}
            >
              {msg('Mark all read')}
            </button>
          </div>
          {error && (
            <p className="connect-error notifications-error" role="alert">
              {error}
            </p>
          )}
          {loading && notifications.length === 0 ? (
            <p className="connect-muted notifications-empty">{msg('Loading…')}</p>
          ) : notifications.length === 0 ? (
            <p className="connect-muted notifications-empty">{msg('No notifications yet.')}</p>
          ) : (
            <>
              <ul className="notifications-list">
                {notifications.map((item) => {
                  const unread = item.readAt === null;
                  const formatted = formatNotificationText(item, { currentUserId });
                  const action = onOpenNotification ? notificationAction(item) : null;
                  return (
                    <li key={item.id} className={unread ? 'notifications-item is-unread' : 'notifications-item'}>
                      <div className="notifications-item-meta">
                        <span className="connect-pill">{notificationKindLabel(item.kind, item.payload)}</span>
                        <time className="notifications-item-time" dateTime={item.createdAt}>
                          {formatTimestamp(item.createdAt)}
                        </time>
                      </div>
                      <p className="notifications-item-title">{formatted.title}</p>
                      {formatted.body && <p className="notifications-item-body">{formatted.body}</p>}
                      {(unread || action) && (
                        <div className="notifications-item-actions">
                          {action && onOpenNotification && (
                            <button
                              type="button"
                              className="btn small"
                              onClick={() => {
                                setOpen(false);
                                onOpenNotification(item, () => {
                                  if (unread) void onMarkOne(item.id);
                                });
                              }}
                            >
                              {action.label}
                            </button>
                          )}
                          {unread && (
                            <button
                              type="button"
                              className="btn small flat"
                              disabled={busyId === item.id}
                              onClick={() => void onMarkOne(item.id)}
                            >
                              {msg('Mark read')}
                            </button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              {hasMore && (
                <div className="notifications-footer">
                  <button
                    type="button"
                    className="btn small flat"
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                  >
                    {loadingMore ? msg('Loading…') : msg('Show more')}
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
