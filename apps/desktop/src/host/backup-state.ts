/**
 * What the host remembers about its backups (plan 8, H4.2), in `instance/backup-state.json`. Only the
 * backup process writes it, each time before its next step, so that a crash at any point loses nothing
 * that a clean-up relies on. A file that cannot be read is never written over: with an empty list of known
 * backups, all of them would look like another computer's. It is only put aside when a person asks.
 */
import { randomBytes } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { writeAtomic } from '../atomic';
import { retrying } from './backup-io';
import { stamp, type LeftOutReason } from './backup-manifest';
import { RunnerError, type Reason } from './backup-reason';

/** Where a stored file is used, in the words a person knows. */
export interface FileUse {
  project: string;
  /** Absent for a file that is not a document's, such as a picture on a markup. */
  document?: string;
}

/** A stored file that backups are made without. */
export interface LeftOutFile {
  /** Of its content, which also names it. */
  sha256: string;
  /**
   * `missing`: there is no good copy of it anywhere. `unreadable`: it, or a copy of it, is there and cannot be
   * read now.
   */
  reason: LeftOutReason;
  uses: FileUse[];
  /** A person has said to go on without it, and nothing has changed since that asks again. */
  accepted: boolean;
  /** What they said yes to: a new use, or an unreadable file that is now missing, is asked about again. */
  acceptedAs?: { reason: LeftOutReason; uses: FileUse[] };
}

export interface BackupState {
  version: 1;
  /** The repository in use, and the text of its repo.json (see `openRepository`). */
  repo: { dir: string; repoFile: string; createdAt: string } | null;
  /** A backup whose snapshot is about to be written. */
  pending: string | null;
  /** The backups this host made, in the order it made them, less those removed. */
  known: string[];
  /** Backups a clean-up is about to delete. */
  removing: string[];
  /** Objects a check found damaged: the next backup writes them again. */
  damaged: string[];
  /** Those of them that no backup needed when last looked: kept to be written again, and not reported. */
  unneeded: string[];
  /** The object folder the daily check reads next. */
  checkFrom: number;
  /** Found in the folder but not made here, and made here but gone. Only a person's decision clears them. */
  unknown: string[];
  missing: string[];
  /** As found after the last backup. */
  incomplete: string[];
  unreadable: string[];
  limitUsed: number;
  /** When the last backup was started, and how many in a row have not succeeded since. */
  lastAttempt: string | null;
  failures: number;
  lastSuccess: string | null;
  lastError: Reason | null;
  /** A backup was started and has not ended. When none is running, its process ended part way. */
  running: boolean;
  /** Why the last clean-up or check, after a backup that was made, did not finish. */
  cleanupError: Reason | null;
  /** How many clean-ups, and how many daily checks, in a row did not finish. */
  cleanupFailures: number;
  checkFailures: number;
  /** Stored files the last backup found missing or damaged, and how many of them it had no copy of. */
  badFiles: number;
  lostFiles: number;
  /** What backups are made without, by content. */
  leftOut: LeftOutFile[];
  /** How many paths of those are `unreadable`; `lostFiles` counts the missing. */
  unreadableFiles: number;
}

export const emptyState = (): BackupState => ({
  version: 1,
  repo: null,
  pending: null,
  known: [],
  removing: [],
  damaged: [],
  unneeded: [],
  checkFrom: 0,
  unknown: [],
  missing: [],
  incomplete: [],
  unreadable: [],
  limitUsed: 0,
  lastAttempt: null,
  failures: 0,
  lastSuccess: null,
  lastError: null,
  running: false,
  cleanupError: null,
  cleanupFailures: 0,
  checkFailures: 0,
  badFiles: 0,
  lostFiles: 0,
  leftOut: [],
  unreadableFiles: 0,
});

const isText = (v: unknown) => typeof v === 'string';
const isTexts = (v: unknown) => Array.isArray(v) && v.every(isText);
const isTextOrNull = (v: unknown) => v === null || isText(v);
const isCount = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isReason = (v: unknown) => v === null || (isRecord(v) && isText(v.code) && (v.at === 'backup' || v.at === 'data'));

export const isFileUses = (v: unknown): v is FileUse[] =>
  Array.isArray(v) && v.every((use) => isRecord(use) && isText(use.project) && (use.document === undefined || isText(use.document)));
const isLeftOutReason = (v: unknown) => v === 'missing' || v === 'unreadable';
/** What of a left-out file a person is shown, and says yes to. */
export type ShownFile = Pick<LeftOutFile, 'sha256' | 'reason' | 'uses'>;

export const isShownFiles = (v: unknown): v is ShownFile[] =>
  Array.isArray(v) && v.every((file) => isRecord(file) && isText(file.sha256) && isLeftOutReason(file.reason) && isFileUses(file.uses));

export const isLeftOut = (v: unknown): v is LeftOutFile[] =>
  Array.isArray(v) && v.every((file) => isRecord(file) && isText(file.sha256) && isLeftOutReason(file.reason) && isFileUses(file.uses) && typeof file.accepted === 'boolean' &&
    (file.acceptedAs === undefined || (isRecord(file.acceptedAs) && isLeftOutReason(file.acceptedAs.reason) && isFileUses(file.acceptedAs.uses))));

const CHECKS: Record<Exclude<keyof BackupState, 'version'>, (v: unknown) => boolean> = {
  repo: (v) => v === null || (isRecord(v) && isText(v.dir) && isText(v.repoFile) && isText(v.createdAt)),
  pending: isTextOrNull,
  known: isTexts,
  removing: isTexts,
  damaged: isTexts,
  // Absent in a file from before it.
  unneeded: (v) => v === undefined || isTexts(v),
  checkFrom: isCount,
  unknown: isTexts,
  missing: isTexts,
  incomplete: isTexts,
  unreadable: isTexts,
  limitUsed: (v) => typeof v === 'number' && v >= 0,
  lastAttempt: isTextOrNull,
  failures: isCount,
  lastSuccess: isTextOrNull,
  lastError: isReason,
  // Absent in a file from before it.
  running: (v) => v === undefined || typeof v === 'boolean',
  cleanupError: isReason,
  cleanupFailures: isCount,
  checkFailures: isCount,
  badFiles: isCount,
  lostFiles: isCount,
  // Absent in a file from before it.
  leftOut: (v) => v === undefined || isLeftOut(v),
  unreadableFiles: (v) => v === undefined || isCount(v),
};

export function parseState(text: string): BackupState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RunnerError('state_unreadable', 'data');
  }
  if (!isRecord(raw) || raw.version !== 1) throw new RunnerError('state_unreadable', 'data');
  const state = raw as Record<string, unknown>;
  if (!Object.entries(CHECKS).every(([name, check]) => check(state[name]))) throw new RunnerError('state_unreadable', 'data');
  return { running: false, unneeded: [], leftOut: [], unreadableFiles: 0, ...state } as unknown as BackupState;
}

export interface StateStore {
  load(): Promise<BackupState>;
  save(state: BackupState): Promise<void>;
  /** Renames the file out of the way, keeping it. */
  putAside(): Promise<void>;
}

// On Windows a file that another process is reading cannot be replaced, and one being replaced cannot
// be read: the main process reads this one while the backup process writes it.

export function stateStore(file: string): StateStore {
  return {
    async load() {
      let text: string;
      try {
        text = await retrying(() => readFile(file, 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
        throw new RunnerError('state_unreadable', 'data');
      }
      return parseState(text);
    },
    async save(state) {
      try {
        await retrying(() => writeAtomic(file, JSON.stringify(state), { mode: 0o600, flush: true }));
      } catch (err) {
        throw new RunnerError((err as NodeJS.ErrnoException).code === 'ENOSPC' ? 'disk_full' : 'state_write_failed', 'data');
      }
    },
    async putAside() {
      const aside = `${file}.damaged-${stamp(new Date())}-${randomBytes(4).toString('hex')}`;
      try {
        await retrying(() => rename(file, aside));
      } catch {
        throw new RunnerError('state_write_failed', 'data');
      }
    },
  };
}

/**
 * Settles what a crash left open, from the names in the snapshots folder: a pending backup that is there
 * was made, and one being removed that is not there was removed.
 */
export function reconcile(state: BackupState, entries: readonly string[]): BackupState {
  const there = new Set(entries);
  const gone = new Set(state.removing.filter((name) => !there.has(name)));
  const known = state.known.filter((name) => !gone.has(name));
  if (state.pending && there.has(state.pending) && !known.includes(state.pending)) known.push(state.pending);
  return { ...state, known, pending: null, removing: [] };
}
