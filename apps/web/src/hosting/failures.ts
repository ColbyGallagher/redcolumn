// A plain reason for every way hosting can fail. The codes are the hosting controller's
// (apps/desktop/src/host/controller.ts, HostFailureCode); failures.test.ts fails when one is missing
// here.
import { msg } from '@nb/i18n';

const newer = () => msg('This was set up by a newer version of redcolumn. Update redcolumn, then open it again. Do not delete anything.');
const install = () => msg('The database program could not be installed. Try again.');
const connection = () => msg('The download did not finish. Check your internet connection, then try again.');
const badDownload = () => msg('What was downloaded is not what redcolumn expected, so it was not used. Try again later.');
const database = () => msg('The database could not be started. Try again, and look in the logs if it happens again.');
const otherData = () => msg('redcolumn found data here that it cannot safely use, so it has not touched it. Do not delete anything; ask for help.');
const files = () => msg('A file in the hosting folder could not be read or written. Check the disk, then try again.');

const REASONS = {
  config_damaged: () => msg('The settings file for hosting is damaged. Your projects have not been changed. Do not delete anything; ask for help.'),
  config_unknown_version: newer,
  config_unreadable: () => msg('The settings file for hosting could not be read.'),
  config_write_failed: () => msg('The settings for hosting could not be saved. Check that the disk is not full.'),
  secrets_missing: () => msg('The file holding the keys to your hosted data is missing, so the data cannot be opened. Do not delete anything; ask for help.'),
  secrets_damaged: () => msg('The file holding the keys to your hosted data is damaged, so the data cannot be opened. Do not delete anything; ask for help.'),
  secrets_unknown_version: newer,
  secrets_unreadable: () => msg('The file holding the keys to your hosted data could not be read. Try again.'),
  secrets_undecryptable: () => msg('The key that unlocks your hosted data is kept with redcolumn’s settings, and it has gone or changed. Do not delete anything. Restore redcolumn’s settings folder, or ask for help.'),
  secrets_write_failed: () => msg('The keys for your hosted data could not be saved. Check that the disk is not full.'),
  encryption_unavailable: () => msg('Windows cannot protect passwords and keys on this computer at the moment, so hosting cannot continue.'),
  instance_unreadable: () => msg('The hosting folder could not be read.'),
  instance_locked: () => msg('Another copy of redcolumn on this computer is already looking after hosting. Close it, then try again.'),
  lock_failed: () => msg('redcolumn could not reserve the hosting folder. Restart the computer, then try again.'),
  take_up_blocked: () => msg('The hosting folder holds files that belong to no finished setup, so the kept data was not opened. Nothing was changed. Keep the folder as it is, and ask for help.'),
  recovery_key_unconfirmed: () => msg('The only copy of a recovery key would be deleted, so nothing has been deleted. Confirm the recovery key first.'),
  postgres_missing: install,
  unsupported_path: () => msg('The database program cannot work in folders with these names. This comes from the Windows user name, so hosting cannot run on this account. Do not delete anything; ask for help.'),
  path_check_failed: () => msg('Windows did not answer a question about the hosting folder. Try again.'),
  pgdata_exists: otherData,
  pgdata_unknown: otherData,
  instance_exists: () => msg('There is already hosted data on this computer that redcolumn cannot match to a setup. It has not been touched. Do not delete it; ask for help.'),
  not_initialized: () => msg('The database was never finished, or part of it is missing. Do not delete anything; ask for help.'),
  version_mismatch: () => msg('The database was made by another version of the database program. Do not delete anything; ask for help.'),
  initdb_failed: () => msg('The database could not be created. Check that the disk is not full, then try again.'),
  port_in_use: () => msg('Another program is in the way of the database. Restart the computer, then try again.'),
  port_mismatch: database,
  start_failed: database,
  status_failed: database,
  stop_failed: () => msg('The database did not stop. Restart the computer before trying again.'),
  server_unproven: () => msg('redcolumn found a database program already running that it cannot be sure is its own, so it has left it alone. Restart the computer, then try again.'),
  files_failed: files,
  password_file_left: () => msg('A temporary file holding a password could not be removed, so setup stopped. Restart the computer, then try again.'),
  not_our_database: otherData,
  database_unreachable: () => msg('The database is not answering. Try again.'),
  database_failed: database,
  cancelled: () => msg('It was cancelled.'),
  disk_full: () => msg('The disk is full. Free some space, then try again.'),
  filesystem: files,
  redirect_refused: connection,
  download_failed: connection,
  download_stalled: connection,
  download_incomplete: connection,
  download_timeout: () => msg('The download took too long. Try again on a faster connection.'),
  proxy_auth_required: () => msg('Your network asked for a sign-in before the download. Sign in to your network’s proxy, then try again.'),
  size_mismatch: badDownload,
  hash_mismatch: badDownload,
  unsafe_archive: badDownload,
  unpack_failed: install,
  install_incomplete: install,
  wrong_version: install,
  path_too_long: () => msg('The path of the hosting folder is too long for Windows. Do not delete anything; ask for help.'),
  check_failed: () => msg('The database program could not be checked. Security software may be blocking it.'),
  in_use: () => msg('The database program is being used and could not be replaced. Restart the computer, then try again.'),
  database: () => msg('The server lost its database. Try again.'),
  database_sign_in_refused: () => msg('The database did not accept redcolumn’s password, so nothing was changed.'),
  newer_database: () => msg('A newer version of redcolumn has used this data. Update redcolumn, then open it again. Do not delete anything.'),
  config: () => msg('The server could not start with these settings. Look in the logs.'),
  unknown: () => msg('The server stopped with a problem it did not explain. Look in the logs.'),
  server_port_in_use: () => msg('Another program is using the connection that your invitations point to. Close it or restart the computer, then try again.'),
  no_free_port: () => msg('Other programs are using every connection redcolumn can host on. Close some, then try again.'),
  server_exited: () => msg('The server stopped unexpectedly. Try again.'),
  server_timeout: () => msg('The server took too long to start. Try again.'),
  server_unreachable: () => msg('The server started but did not answer. Security software may be blocking it.'),
  database_stopped: () => msg('The database stopped unexpectedly. Try again.'),
  identity_mismatch: () => msg('The keys do not match this hosted data, so redcolumn did not start. People you invited would not have been able to trust it. Do not delete anything; ask for help.'),
  update_backup_failed: () => msg('This version of redcolumn has to change the database, and it could not back it up first, so nothing has been changed. Do not delete anything. Check that the place for backups can be reached and has room, then try again. If it still fails, use the earlier version of redcolumn and ask for help.'),
  restore_unfinished: () => msg('A backup was being restored and it could not be finished, so hosting is off. Do not delete anything. Restart the computer, then try again.'),
  removal_unfinished: () => msg('Hosting was being taken off this computer and not everything could be deleted. Close any window or program that has these files open, or restart the computer, then try again.'),
  admin_failed: () => msg('Your account could not be created. Try again, and look in the logs if it happens again.'),
  unexpected: () => msg('Something went wrong. Try again, and look in the logs if it happens again.'),
} satisfies Record<string, () => string>;

export type HostFailureCode = keyof typeof REASONS;
export const HOST_FAILURE_CODES = Object.keys(REASONS) as HostFailureCode[];

export const failureReason = (code: string): string => (Object.hasOwn(REASONS, code) ? REASONS[code as HostFailureCode] : REASONS.unexpected)();
