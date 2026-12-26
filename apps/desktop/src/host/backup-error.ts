/**
 * Why a backup could not be made or read. The code, and where the fault was, is all an error says: no
 * path, key, name or underlying error is kept, so it is safe to log and to show.
 */
export type BackupErrorCode =
  | 'folder_unreachable' // the drive or share is not there
  | 'folder_not_writable'
  | 'folder_not_ours' // something else is where the backups would go
  | 'disk_full'
  | 'file_too_large'
  | 'file_locked'
  | 'io_error'
  | 'busy' // another backup or clean-up is using the folder
  | 'cancelled'
  | 'wrong_key'
  | 'wrong_recovery_key'
  | 'damaged'
  | 'repo_damaged' // no copy of repo.json can be used
  | 'repo_mixed' // the two copies of repo.json are of different repositories
  | 'missing'
  | 'newer_version'
  | 'source_invalid' // what was to be backed up does not match its own list
  | 'destination_not_empty'
  | 'destination_in_backup' // restoring there would write into the repository
  | 'too_large';

export class BackupError extends Error {
  readonly code: BackupErrorCode;
  /** Whether it is the backup folder, or the folder being restored to. */
  readonly at: 'backup' | 'destination';
  /** `source_invalid` for two files that are one to Windows: their places in the backup, as the manifest has them. */
  readonly entries?: string[];
  constructor(code: BackupErrorCode, at: 'backup' | 'destination' = 'backup', entries?: string[]) {
    super(code);
    if (entries) this.entries = entries;
    this.name = 'BackupError';
    this.code = code;
    this.at = at;
  }
}
