import { formattingLocale, msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  applyMarkAllRead,
  applyMarkRead,
  formatUnreadBadge,
  notificationKindLabel,
} from './notifications';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  type UserNotification,
} from './notificationsApi';

export interface NotificationsPopoverProps {
  offline?: boolean;
  /** Increment to trigger a background refresh of the notification list and badge. */
  refreshKey?: number;
}

const formatTimestamp = (iso: string): string =>
  new Intl.DateTimeFormat(formattingLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

/** Header button with unread count pill and expandable notification panel. */
export function NotificationsPopover({ offline = false, refreshKey = 0 }: NotificationsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notifications, setNotifications] = useState<UserNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const load = useCallback(
    async (isCancelled?: () => boolean) => {
      if (offline) return;
      setLoading(true);
      setError(null);
      try {
        const res = await listNotifications({ limit: 50 });
        if (!isCancelled?.()) {
          setNotifications(res.notifications);
          setUnreadCount(res.unreadCount);
        }
      } catch {
        if (!isCancelled?.()) {
          setError(msg('Could not load notifications.'));
        }
      } finally {
        if (!isCancelled?.()) {
          setLoading(false);
        }
      }
    },
    [offline],
  );

  useEffect(() => {
    let cancelled = false;
    if (offline) {
      setOpen(false);
      return;
    }
    void load(() => cancelled);
    return () => {
      cancelled = true;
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
    setBusyId(id);
    try {
      await markNotificationRead(id);
      const updated = applyMarkRead(notifications, unreadCount, id);
      setNotifications(updated.notifications);
      setUnreadCount(updated.unreadCount);
    } catch {
      setError(msg('Could not update notification.'));
    } finally {
      setBusyId(null);
    }
  };

  const onMarkAll = async () => {
    if (offline || markingAll || unreadCount === 0) return;
    setMarkingAll(true);
    try {
      await markAllNotificationsRead();
      const updated = applyMarkAllRead(notifications);
      setNotifications(updated.notifications);
      setUnreadCount(updated.unreadCount);
    } catch {
      setError(msg('Could not update notifications.'));
    } finally {
      setMarkingAll(false);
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
