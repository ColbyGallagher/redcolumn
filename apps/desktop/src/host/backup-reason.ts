/**
 * Why a backup, or something done with the backups, did not happen. Like `BackupError`, a reason is a
 * code and the place at fault, so it can be saved, logged and shown: never a path, key or message.
 */
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { windowsPowerShell } from '../osStore';
import { BackupError, type BackupErrorCode } from './backup-error';

export type ReasonCode =
  | BackupErrorCode
  /** A network share that wants someone to sign in to it, or refuses the account signed in. */
  | 'share_sign_in'
  /** No backup folder has been set up. */
  | 'not_set_up'
  /** The database could not be reached or refused the sign-in. */
  | 'database_unavailable'
  | 'dump_failed'
  /** A file the database lists is missing from the blob folder, or is damaged. */
  | 'files_missing'
  /** A backup before an update: some stored files are lost for good, and no person has accepted that. */
  | 'files_lost'
  /** The same for files that cannot be read now. */
  | 'files_unreadable'
  /** A yes to going on without files no longer says all there is: show them again. */
  | 'files_changed'
  /** The programs that make the dump could not be run. */
  | 'tools_unavailable'
  /** The state file is damaged or from a newer version: nothing is changed until that is put right. */
  | 'state_unreadable'
  | 'state_write_failed'
  /** A folder was set up, and the record of it is gone. */
  | 'state_lost'
  /** The host's settings name a backup folder other than the one in the record. */
  | 'folder_mismatch'
  /** The backup folder chosen is inside the host's own data, or holds it. */
  | 'folder_in_data'
  /** A message between the app and the backup process was not understood. */
  | 'invalid_request'
  /** The backup process ended part way. */
  | 'process_crashed';

/** `data` is this computer's own disk: the database, the stored files and the staging folder. */
export type ReasonPlace = 'backup' | 'data';

export interface Reason {
  code: ReasonCode;
  at: ReasonPlace;
  /** `disk_full` before a restore: the bytes it needs free. */
  needed?: number;
  /** `source_invalid`: the two files that are one to Windows. For the log and the main process, never the page. */
  entries?: string[];
}

export class RunnerError extends Error {
  readonly reason: Reason;
  constructor(code: ReasonCode, at: ReasonPlace = 'backup', needed?: number, entries?: string[]) {
    super(code);
    this.name = 'RunnerError';
    this.reason = { code, at, ...(needed !== undefined && { needed }), ...(entries && { entries }) };
  }
}

export const reasonOf = (err: unknown): Reason => {
  if (err instanceof RunnerError) return err.reason;
  if (err instanceof BackupError) return { code: err.code, at: 'backup', ...(err.entries && { entries: err.entries }) };
  return { code: 'io_error', at: 'backup' };
};

/** The Windows error number that listing this folder gives: 0 if it works, null if it cannot be told. */
export type WindowsProbe = (folder: string) => Promise<number | null>;

// Access denied, bad password, not signed in, sign-in failure, account restrictions, expired or locked
// password, and a second set of credentials for one server.
const SIGN_IN = new Set([5, 86, 1219, 1244, 1312, 1326, 1327, 1328, 1329, 1330, 1331, 1907, 1909, 2202]);

/** Node names most of these `UNKNOWN`. .NET keeps Windows' own number, which no language setting changes. */
export const windowsProbe: WindowsProbe = (folder) =>
  new Promise((resolve) => {
    // The folder goes in an environment variable, never into the command.
    const script =
      'try { $null = [System.IO.Directory]::GetFileSystemEntries($env:RC_FOLDER); 0 } catch { $e = $_.Exception; ' +
      'if ($e.InnerException) { $e = $e.InnerException }; if ($e -is [System.UnauthorizedAccessException]) { 5 } else { $e.HResult -band 0xFFFF } }';
    const child = spawn(windowsPowerShell(process.env), ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, RC_FOLDER: folder },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 60_000,
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 && /^\d+\s*$/.test(out) ? Number(out) : null));
  });

const isShare = (folder: string) => /^[\\/]{2}(?![?.][\\/](?!UNC[\\/]))/i.test(folder);

/** Folder faults that a share which wants a sign-in can show up as. */
const UNCLEAR = new Set<ReasonCode>(['folder_unreachable', 'folder_not_writable', 'io_error']);

/**
 * Says `share_sign_in` in place of a vaguer reason when `folder` is a share that refuses us. A mapped
 * drive letter cannot be told apart from another drive, and stays `folder_unreachable`.
 */
export async function explainReason(
  reason: Reason,
  folder: string,
  { platform = process.platform, probe = windowsProbe, look = (path: string): Promise<unknown> => stat(path) } = {},
): Promise<Reason> {
  if (reason.at !== 'backup' || !UNCLEAR.has(reason.code) || !isShare(folder)) return reason;
  if (platform === 'win32') {
    const number = await probe(folder);
    return number !== null && SIGN_IN.has(number) ? { code: 'share_sign_in', at: 'backup' } : reason;
  }
  const refused = await look(folder).then(() => false, (err) => ['EACCES', 'EPERM'].includes(err?.code));
  return refused ? { code: 'share_sign_in', at: 'backup' } : reason;
}
