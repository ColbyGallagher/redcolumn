import { msg } from '@nb/i18n';
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { announce } from '../review/announce';
import { attempts, type Outcome } from './attempt';
import { failureText, type Failed } from './retryText';
import { say } from './say';
import './connect.css';

export interface RetryProps {
  /** Which server this is for, and what of it: buttons with the same key are busy together. */
  attemptKey: string;
  /** The server, as a sentence names it. */
  server: string;
  label: string;
  busyLabel?: string;
  /** What is said when it works. */
  done?: string;
  /** Tries, and says what came of it. */
  work: () => Promise<Outcome>;
  /** The page's own message that the server is not reached: shown above the button, in one place with a failure. */
  standing?: string;
  /** The server is known to answer: an old failure is no longer so. */
  reachable?: boolean;
  /** Nothing to try: there is no network at all, say. */
  disabled?: boolean;
  className?: string;
}

/** Reconnect, Refresh or Try again for a server: seen to be working, and always with a result. */
export function Retry({ attemptKey, server, label, busyLabel, done, work, standing, reachable = false, disabled, className = 'btn' }: RetryProps) {
  const attempt = useSyncExternalStore(attempts.subscribe, () => attempts.get(attemptKey));
  const busy = attempt?.phase === 'busy';
  const button = useRef<HTMLButtonElement>(null);
  useFocusLeftInPlace(button);

  useEffect(() => {
    // An error that was answered stays: the server was reachable then too.
    if (reachable && attempt?.phase === 'failed' && attempt.why !== 'error') attempts.forget(attemptKey);
  }, [reachable, attempt, attemptKey]);

  const failed = attempt?.phase === 'failed' ? failureText(attempt.why as Failed, server, attempt.at, standing) : null;

  const press = () => {
    if (busy) return;
    say(busyLabel ?? msg('Connecting…'));
    void attempts.run(attemptKey, work).then((outcome) => {
      if (outcome === null) return;
      const result = outcome === 'connected' ? (done ?? msg('Connected to {server}.', { server })) : failureText(outcome, server, attempts.get(attemptKey)?.at ?? Date.now());
      say(result);
      // The button may be gone once it works, or once nobody is signed in: the line that says so is the app's.
      if (outcome === 'connected' || outcome === 'signed-out') announce(result);
    });
  };

  const control = (
    <span className="retry">
      {/* Not `disabled`, which would move the focus off it. */}
      <button type="button" ref={button} className={className} aria-disabled={busy || undefined} disabled={disabled} onClick={press}>
        {busy && <span className="retry-spinner" aria-hidden="true" />}
        {busy ? (busyLabel ?? msg('Connecting…')) : label}
      </button>
      {failed && !standing && <span className="retry-failed">{failed}</span>}
    </span>
  );
  if (!standing) return control;
  return (
    <>
      {/* An alert only until a try: what a try found is said once, by say(). */}
      <div className={failed ? 'connect-error retry-failed' : 'connect-error'} role={failed ? undefined : 'alert'}>
        {failed ?? standing}
      </div>
      {control}
    </>
  );
}

/** Whether the last try did not reach the server: a page's own message of that gives way to the try's. */
export function useUnreachedTry(attemptKey: string): boolean {
  return useSyncExternalStore(attempts.subscribe, () => attempts.get(attemptKey)?.why === 'unreached');
}

/** Where the button was taken off the page while it had the focus, what held it takes the focus. */
function useFocusLeftInPlace(button: React.RefObject<HTMLButtonElement | null>): void {
  useLayoutEffect(() => {
    const element = button.current;
    return () => {
      if (!element || document.activeElement !== element) return;
      const holders: HTMLElement[] = [];
      for (let holder = element.parentElement; holder && holder !== document.body; holder = holder.parentElement) holders.push(holder);
      setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        const holder = holders.find((h) => h.isConnected);
        if (!holder) return;
        if (!holder.hasAttribute('tabindex')) holder.tabIndex = -1;
        holder.focus({ preventScroll: true });
      });
    };
  }, [button]);
}
