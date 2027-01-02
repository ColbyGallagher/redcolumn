// What the backup screens say, and the way out of each thing they can say. The codes are the service's
// (apps/desktop/src/host/backup-service.ts, restore.ts, backup-schedule.ts); backupText.test.ts goes over
// all of them. No React, so it runs under node --test.
import { msg } from '@nb/i18n';
import type { DesktopBackupProgress, DesktopBackupStatus, DesktopRestoreStep } from '../desktop/host';
import { failureReason, HOST_FAILURE_CODES } from './failures.ts';

/**
 * What a person can do about it. The first group has a button that does it; for the rest the sentence
 * says what to do, and `none` has nothing that needs doing.
 */
export type WayOut =
  | 'choose_folder' | 'replace_record' | 'back_up' | 'check' | 'files' | 'unknown' | 'show_key' | 'finish_restore'
  | 'again' | 'wait' | 'fix' | 'type_key' | 'update' | 'help' | 'none';

export interface Saying {
  text: string;
  way: WayOut;
}

const say = (way: WayOut, text: () => string) => () => ({ way, text: text() });

const notSetUp = say('choose_folder', () => msg('No backup folder has been chosen.'));
const lostRecord = say('replace_record', () => msg('redcolumn cannot use its record of the backups. Choose the folder again to start a new record.'));
const otherFolder = say('choose_folder', () => msg('That folder cannot be used. Choose another folder.'));

/** Why a backup, a restore or a request did not work. */
const CODES: Record<string, () => Saying> = {
  folder_unreachable: say('back_up', () => msg('The backup folder could not be reached. Plug in the drive or reconnect to the network, then try again.')),
  folder_not_writable: say('choose_folder', () => msg('redcolumn cannot write to the backup folder. Choose another folder.')),
  folder_not_ours: say('choose_folder', () => msg('Something else is where the backups would go. Choose another folder.')),
  disk_full: say('back_up', () => msg('There is not enough free space. Free some space, then try again.')),
  file_too_large: say('choose_folder', () => msg('That drive cannot hold a file this large. Choose a folder on another drive.')),
  file_locked: say('again', () => msg('Another program has a file open. Close programs that may be using it, then try again.')),
  io_error: say('again', () => msg('A file could not be read or written. Check the drive, then try again.')),
  busy: say('wait', () => msg('redcolumn is still busy with the last request. Wait a moment, then try again.')),
  already_set_up: say('none', () => msg('This computer is already set up to host.')),
  cancelled: say('again', () => msg('It was cancelled.')),
  wrong_key: say('choose_folder', () => msg('The backups in this folder belong to another computer, so they cannot be used here. Choose another folder.')),
  wrong_recovery_key: say('type_key', () => msg('That recovery key does not open these backups. Check each group and type it again.')),
  damaged: say('check', () => msg('Part of a backup is damaged. Check backups to see which dates are affected.')),
  repo_damaged: say('choose_folder', () => msg('The backups in this folder are too damaged to use. Choose another folder.')),
  repo_mixed: say('choose_folder', () => msg('Two different sets of backups are mixed up in this folder. Choose another folder.')),
  missing: say('check', () => msg('Something a backup needs is not in the folder. Check backups to see which dates are affected.')),
  newer_version: say('update', () => msg('This was made by a newer version of redcolumn. Update redcolumn, then try again.')),
  source_invalid: say('help', () => msg('The hosted files do not match their list, so no backup was made. Try again, and ask for help if it happens again.')),
  destination_not_empty: otherFolder,
  destination_in_backup: otherFolder,
  too_large: say('help', () => msg('There is too much here to back up. Ask for help.')),
  share_sign_in: say('again', () => msg('The network folder wants you to sign in. Open it once in File Explorer and sign in, then try again.')),
  not_set_up: notSetUp,
  no_folder: notSetUp,
  database_unavailable: say('again', () => msg('The database did not answer. Stop hosting, start it again, then try again.')),
  dump_failed: say('help', () => msg('The database could not be copied. Try again, and look in the logs if it happens again.')),
  files_missing: say('files', () => msg('Some files are missing. See which files.')),
  files_lost: say('files', () => msg('Some files are gone. See which files, then choose whether to go on without them.')),
  files_unreadable: say('files', () => msg('Some files cannot be read. Close programs that may be using them, then back up again.')),
  files_changed: say('files', () => msg('The list of missing files has changed. Read it again.')),
  tools_unavailable: say('again', () => msg('The database programs could not be run. Restart the computer, then try again.')),
  state_unreadable: lostRecord,
  state_lost: lostRecord,
  state_write_failed: say('again', () => msg('redcolumn could not save its record of the backups. Check that the disk is not full, then try again.')),
  folder_mismatch: say('choose_folder', () => msg('The backup folder is not the one on record. Choose the folder again.')),
  folder_in_data: say('choose_folder', () => msg('That folder holds the hosted data, or is inside it. Choose another folder.')),
  invalid_request: say('again', () => msg('That could not be done. Close this window, open it again, then try again.')),
  process_crashed: say('again', () => msg('The backup stopped part way. Try again.')),
  unexpected: say('help', () => msg('That could not be done. Try again, and look in the logs if it happens again.')),
  not_running: say('fix', () => msg('Hosting is not running. Start hosting, then try again.')),
  recovery_key_needed: say('type_key', () => msg('Type your recovery key to use this folder.')),
  recovery_key_typo: say('type_key', () => msg('A letter or number is wrong. Check each group.')),
  no_recovery_key: say('again', () => msg('There is no new recovery key to show.')),
  wrong_group: say('type_key', () => msg('That is not the last group. Look at the key again and type its last group.')),
  choose_folder_again: say('choose_folder', () => msg('Choose the folder again.')),
  key_beside_backups: say('fix', () => msg('Do not keep the key with the backups. Save it somewhere else, such as another drive.')),
  host_running: say('fix', () => msg('Hosting, or another copy of redcolumn, is using the data on this computer. Stop it, then try again.')),
  confirm_old_host_off: say('fix', () => msg('Tick the box to say that no other computer hosts this workspace.')),
  backup_not_trusted: say('help', () => msg('This backup holds more than redcolumn makes, so none of it was used. Choose another date, and ask for help.')),
  verification_failed: say('fix', () => msg('The restored copy did not match the backup, so nothing was changed. Choose another date.')),
  restore_failed: say('help', () => msg('The restore did not work, so nothing was changed. Try again, and look in the logs if it happens again.')),
  restore_unfinished: say('finish_restore', () => msg('A restore could not be finished. Restart the computer, then finish the restore.')),
  terms_not_accepted: say('fix', () => msg('Agree to Microsoft’s terms first.')),
  synced_folder: say('fix', () => msg('The folder for hosted data is kept in step by a program such as OneDrive or Dropbox, which would damage the database. Hosting cannot be set up there.')),
  network_drive: say('fix', () => msg('The folder for hosted data is on a network drive, which would damage the database. Hosting cannot be set up there.')),
  linked_folder: say('fix', () => msg('The folder for hosted data is a link to another place. Hosting cannot be set up there.')),
  check_failed: say('again', () => msg('redcolumn could not check the folder for hosted data. Close this window and open it again. If it happens again, ask for help.')),
  not_enough_space: say('fix', () => msg('There is not enough free space on this computer.')),
};

/** Every code the screens can be given has a sentence; hosting's own are those of the failure screen. */
export function codeSaying(code: string): Saying {
  if (Object.hasOwn(CODES, code)) return CODES[code]!();
  if ((HOST_FAILURE_CODES as readonly string[]).includes(code)) return { way: 'help', text: failureReason(code) };
  return CODES.unexpected!();
}

const WARNINGS: Record<string, () => Saying> = {
  stale: say('back_up', () => msg('No backup has been made for more than 2 days.')),
  very_stale: say('back_up', () => msg('No backup has been made for more than 7 days.')),
  near_limit: say('help', () => msg('There are nearly more files than backups can hold. Ask for help.')),
  clean_up_stopped: say('unknown', () => msg('The backup folder holds backups this computer did not make, or some have gone. Old backups are kept until you say what to do.')),
  upkeep_failing: say('check', () => msg('Clearing away old backups and checking them keeps failing. Check backups.')),
  files_missing: say('files', () => msg('Some files are missing or damaged. Backups are made without them.')),
  files_unreadable: say('files', () => msg('Some files cannot be read. Backups are made without them.')),
  files_missing_accepted: say('files', () => msg('Backups are made without some files that you chose to go on without.')),
  files_repairable: say('none', () => msg('Some files are damaged, but your backups hold good copies. A restore brings them back. You do not need to do anything.')),
  damaged: say('back_up', () => msg('Some backed-up files are damaged. Back up now to write them again.')),
  incomplete: say('check', () => msg('Some backups lack parts. Check backups to see which.')),
  unreadable: say('check', () => msg('Some backups cannot be read. Check backups to see which.')),
  no_folder: say('choose_folder', () => msg('Backups are not set up. If this computer is lost or its disk fails, what is hosted on it is lost too.')),
  recovery_key_unconfirmed: say('show_key', () => msg('The recovery key has not been confirmed. Without it, a backup cannot be restored on another computer.')),
};

export const warningSaying = (warning: string): Saying => (Object.hasOwn(WARNINGS, warning) ? WARNINGS[warning]!() : codeSaying(warning));

const NOTICES: Record<string, () => string> = {
  everyone_signs_in_again: () => msg('Everyone has to sign in again. Send any unused invitations again.'),
  access_as_of_backup: () => msg('People and passwords are as they were when the backup was made. Someone you removed since then can sign in again.'),
  files_missing: () => msg('Some files were already lost when the backup was made. They are listed below.'),
  files_unreadable: () => msg('Some files could not be read when the backup was made. They are listed below.'),
  later_work_lost: () => msg('Work done after the backup was made is not in it.'),
  old_host_must_stay_off: () => msg('Do not host this workspace on the old computer again.'),
  server_port_busy: () => msg('Another program is in the way of hosting. Restart the computer before you start hosting.'),
  old_data_kept: () => msg('What was here before is kept. You can find it under Workspaces set aside.'),
};

export const noticeText = (notice: string): string | null => (Object.hasOwn(NOTICES, notice) ? NOTICES[notice]!() : null);

export interface Problem extends Saying {
  id: string;
}

/** What is wrong, most pressing first, for the list on the backup screen. */
export function problems(status: DesktopBackupStatus): Problem[] {
  const found: Problem[] = [];
  const add = (id: string, saying: Saying) => void found.push({ id, ...saying });
  if (status.restoreUnfinished) add('restore_unfinished', codeSaying('restore_unfinished'));
  if (status.problem) add('problem', codeSaying(status.problem));
  if (status.updateRefused) {
    const why = codeSaying(status.updateRefused);
    add('update', { way: why.way, text: msg('An update is waiting for a backup. {reason}', { reason: why.text }) });
  }
  if (status.folderAway && status.updateRefused !== 'folder_unreachable') add('away', { way: 'back_up', text: codeSaying('folder_unreachable').text });
  for (const warning of status.warnings) {
    // The stronger of the two says it.
    if (warning === 'stale' && status.warnings.includes('very_stale')) continue;
    add(warning, warningSaying(warning));
  }
  if (status.sameDrive) add('same_drive', { way: 'choose_folder', text: msg('The backups are on the same drive as your projects. If that drive fails, both are lost. Choose a folder on another drive or on the network.') });
  if (status.lastError && !found.some((p) => p.id === 'away' || p.id === 'update' || p.way === 'files' || p.id === 'problem')) {
    const why = codeSaying(status.lastError);
    add('last_error', { way: why.way, text: msg('The last backup did not work. {reason}', { reason: why.text }) });
  }
  return found;
}

export function progressText(progress: DesktopBackupProgress | null): string {
  switch (progress?.step) {
    case 'dumping':
      return msg('Copying the database…');
    case 'encrypting':
      return progress.total ? msg('Copying files: {done} of {total}', { done: progress.done ?? 0, total: progress.total }) : msg('Copying files…');
    case 'cleaning':
      return msg('Clearing away old backups…');
    case 'checking':
      return msg('Checking the backup…');
    default:
      return msg('Getting ready…');
  }
}

export function restoreStepText(step: DesktopRestoreStep | null): string {
  switch (step) {
    case 'reading':
      return msg('Reading the backup and checking it…');
    case 'database':
      return msg('Making a new database from it…');
    case 'switching':
      return msg('Putting the restored copy in place. This cannot be cancelled.');
    default:
      return msg('Getting ready…');
  }
}

/**
 * When the next daily backup is made: `due` when today’s has not been made yet, which is as soon as
 * hosting is running. `time` is HH:MM.
 */
export function nextBackup(time: string, lastSuccess: string | null, now: Date): 'due' | Date {
  const [hours = 12, minutes = 30] = time.split(':').map(Number);
  const slot = new Date(now);
  slot.setHours(hours, minutes, 0, 0);
  const today = slot.getTime() <= now.getTime();
  const last = today ? slot : new Date(slot.getTime() - 24 * 3600_000);
  if (!lastSuccess || Date.parse(lastSuccess) < last.getTime()) return 'due';
  if (today) slot.setDate(slot.getDate() + 1);
  return slot;
}

/** The time a backup's name was made at, for one that cannot be read: `20260105T093000Z-…`. */
export function timeInName(name: string): string | null {
  const at = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/.exec(name);
  return at ? `${at[1]}-${at[2]}-${at[3]}T${at[4]}:${at[5]}:${at[6]}Z` : null;
}
