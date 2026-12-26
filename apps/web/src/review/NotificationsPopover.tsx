import { formattingLocale, msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  applyMarkAllRead,
  applyMarkRead,
  formatUnreadBadge,
  notificationKindLabel,
} from './notifications';
import type { FetchLike } from './documentsApi';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  type UserNotification,
} from './notificationsApi';

export interface NotificationsPopoverProps {
  /** The signed-in person's `fetch`, asked for when a call is made: in the desktop app it goes to the chosen server. */
  getFetch: () => FetchLike;
  offline?: boolean;
  /** Increment to trigger a background refresh of the notification list and badge. */
  refreshKey?: number;
}

const formatTimestamp = (iso: string): string =>
  new Intl.DateTimeFormat(formattingLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

/** Header button with unread count pill and expandable notification panel. */
export function NotificationsPopover({ getFetch, offline = false, refreshKey = 0 }: NotificationsPopoverProps) {
  const fetchRef = useRef(getFetch);
  fetchRef.current = getFetch;
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<{ notifications: UserNotification[]; unreadCount: number }>({
    notifications: [],
    unreadCount: 0,
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const inFlightLoadsRef = useRef(0);

  const { notifications, unreadCount } = state;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (offline) return;
    const seq = ++requestSeqRef.current;
    inFlightLoadsRef.current += 1;
    setLoading(true);
    setError(null);
    try {
      const res = await listNotifications({ limit: 50 }, fetchRef.current());
      if (mountedRef.current && requestSeqRef.current === seq) {
        setState({ notifications: res.notifications, unreadCount: res.unreadCount });
      }
    } catch {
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
      setState((prev) => applyMarkRead(prev.notifications, prev.unreadCount, id));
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
      setState((prev) => applyMarkAllRead(prev.notifications));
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
            <ul className="notifications-list">
              {notifications.map((item) => {
                const unread = item.readAt === null;
                return (
                  <li key={item.id} className={unread ? 'notifications-item is-unread' : 'notifications-item'}>
                    <div className="notifications-item-meta">
                      <span className="connect-pill">{notificationKindLabel(item.kind)}</span>
                      <time className="notifications-item-time" dateTime={item.createdAt}>
                        {formatTimestamp(item.createdAt)}
                      </time>
                    </div>
                    <p className="notifications-item-title">{item.title}</p>
                    <p className="notifications-item-body">{item.body}</p>
                    {unread && (
                      <div className="notifications-item-actions">
                        <button
                          type="button"
                          className="btn small flat"
                          disabled={busyId === item.id}
                          onClick={() => void onMarkOne(item.id)}
                        >
                          {msg('Mark read')}
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
