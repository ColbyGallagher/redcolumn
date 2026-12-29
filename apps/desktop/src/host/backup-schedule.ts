/**
 * When a backup is due, and what to warn about (plan 7.2). Times of day are the computer's own. A timer
 * that looks every minute covers sleep, being off and a changed clock: no long timer is trusted.
 */
import type { BackupClient } from './backup-client';
import { reasonOf, type Reason } from './backup-reason';
import type { BackupStatus, RunRequest } from './backup-runner';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const TICK_MS = MINUTE;

/** How long to wait after this many backups in a row that did not succeed. */
export function retryDelayMs(failures: number): number {
  return ([0, 5, 15][failures] ?? 60) * MINUTE;
}

/** The most recent time, up to `now`, at which the daily backup was to be made. `time` is HH:MM. */
export function lastSlot(time: string, now: Date): Date {
  const [hours, minutes] = time.split(':').map(Number);
  const slot = new Date(now);
  slot.setHours(hours!, minutes!, 0, 0);
  if (slot > now) slot.setDate(slot.getDate() - 1);
  return slot;
}

/** Whether a time is within `delay` before now. One in the future, from a clock that was wrong, is not. */
const within = (time: number, delay: number, now: Date) => time <= now.getTime() && now.getTime() < time + delay;

export function isDue(status: BackupStatus, time: string, now: Date): boolean {
  if (!status.folder) return false;
  if (status.lastAttempt && within(Date.parse(status.lastAttempt), retryDelayMs(status.failures), now)) return false;
  if (!status.lastSuccess) return true;
  const success = Date.parse(status.lastSuccess);
  // A success dated later than now says nothing about today.
  return success < lastSlot(time, now).getTime() || success > now.getTime() + 5 * MINUTE;
}

export type Warning =
  /** No backup for 2 days: show it. */
  | 'stale'
  /** No backup for 7 days: also say so at each start. */
  | 'very_stale'
  | 'near_limit'
  | 'clean_up_stopped'
  /** The clean-up or the daily check has not finished several times in a row. */
  | 'upkeep_failing'
  /**
   * Stored files are missing or damaged with no copy of them, and no person has accepted that: backups are
   * made without them, and one before an update is not made.
   */
  | 'files_missing'
  /** The same for stored files, or copies of them, that cannot be read now. */
  | 'files_unreadable'
  /** A standing reminder: backups are made without files whose loss a person has accepted. */
  | 'files_missing_accepted'
  /** Stored files are bad, and another stored file or the backups hold their content: they could be repaired. */
  | 'files_repairable'
  /** A check found stored files of the backups damaged or gone, which no backup has put right. */
  | 'damaged'
  | 'incomplete'
  | 'unreadable';

/** How many times in a row before it is worth saying. */
const UPKEEP_FAILURES = 3;

export function backupWarnings(status: BackupStatus, now: Date): Warning[] {
  const warnings: Warning[] = [];
  // A success dated ahead, by a clock that was wrong, says nothing of how old the last backup is.
  const ahead = !!status.lastSuccess && Date.parse(status.lastSuccess) > now.getTime() + 5 * MINUTE;
  const since = ahead ? status.since : (status.lastSuccess ?? status.since);
  const age = since ? now.getTime() - Date.parse(since) : 0;
  if (age > 7 * DAY) warnings.push('very_stale');
  else if (age > 2 * DAY || ahead) warnings.push('stale');
  // At once, and until the file is back. A person's yes makes it a quieter reminder.
  const waiting = status.leftOut.filter((file) => !file.accepted);
  const refused = status.lastError?.code;
  const missing = refused === 'files_missing' || refused === 'files_lost' || waiting.some((file) => file.reason === 'missing');
  const unreadable = refused === 'files_unreadable' || waiting.some((file) => file.reason === 'unreadable');
  if (missing) warnings.push('files_missing');
  if (unreadable) warnings.push('files_unreadable');
  if (status.leftOut.some((file) => file.accepted)) warnings.push('files_missing_accepted');
  if (!missing && !unreadable && status.badFiles > status.lostFiles + status.unreadableFiles) warnings.push('files_repairable');
  if (status.nearLimit) warnings.push('near_limit');
  if (status.unknown.length > 0 || status.missing.length > 0) warnings.push('clean_up_stopped');
  if (Math.max(status.cleanupFailures, status.checkFailures) >= UPKEEP_FAILURES) warnings.push('upkeep_failing');
  if (status.damaged > 0) warnings.push('damaged');
  if (status.incomplete.length > 0) warnings.push('incomplete');
  if (status.unreadable.length > 0) warnings.push('unreadable');
  return warnings;
}

/** `R`: what `request` gives and `client.backUp` takes, besides the kind. */
export interface SchedulerOptions<R extends object = Omit<RunRequest, 'kind'>> {
  client: { backUp(run: R & { kind: 'scheduled' }): Promise<unknown>; release: BackupClient['release'] };
  /** What is saved: `savedStatus` with the folder the settings name and `client.backingUp`, in the main process. */
  status: () => Promise<BackupStatus>;
  /** What to back up with, or `null` while the host is not running or no folder is chosen. */
  request: () => Promise<(R & { time: string }) | null>;
  /**
   * Told why a look or a backup failed, at each one that does: much of it is recorded nowhere, such as a
   * record that is lost or cannot be written, and a process that cannot start.
   */
  onProblem: (reason: Reason) => void;
  now?: () => Date;
}

/** Runs the daily backup, including one missed. Nothing starts until `start` is called. */
export class BackupScheduler<R extends object = Omit<RunRequest, 'kind'>> {
  private readonly options: SchedulerOptions<R>;
  private timer: ReturnType<typeof setInterval> | undefined;
  private checking: Promise<void> | null = null;
  /** Kept here too: a process that cannot start saves nothing. */
  private failed = { at: 0, count: 0 };

  constructor(options: SchedulerOptions<R>) {
    this.options = options;
  }

  start() {
    this.timer ??= setInterval(() => void this.check(), TICK_MS);
    this.timer.unref?.();
    void this.check();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Looks whether a backup is due: on each tick, and when the computer wakes. */
  check(): Promise<void> {
    this.checking ??= this.look()
      // The next tick looks again.
      .catch((err) => this.options.onProblem(reasonOf(err)))
      .finally(() => (this.checking = null));
    return this.checking;
  }

  private async look() {
    const { client, status, request, now = () => new Date() } = this.options;
    const wanted = await request();
    if (!wanted) return;
    const { time, ...run } = wanted;
    if (within(this.failed.at, retryDelayMs(this.failed.count), now()) || !isDue(await status(), time, now())) return;
    try {
      await client.backUp({ ...(run as unknown as R), kind: 'scheduled' });
      this.failed = { at: 0, count: 0 };
    } catch (err) {
      const reason = reasonOf(err);
      // Another backup is being made, or the app is closing: the next tick tries again.
      if (reason.code === 'busy' || reason.code === 'cancelled') return;
      this.failed = { at: now().getTime(), count: this.failed.count + 1 };
      this.options.onProblem(reason);
    } finally {
      client.release();
    }
  }
}
