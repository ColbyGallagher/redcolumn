import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { DesktopBackupStatus } from '../desktop/host';
import { codeSaying, nextBackup, noticeText, problems, timeInName, warningSaying, type Saying } from './backupText.ts';

// The codes are read from the desktop app's source: the web app may not import it.
const source = (file: string) =>
  readFileSync(new URL(`../../../desktop/src/host/${file}`, import.meta.url), 'utf8')
    .replace(/\r/g, '')
    // Comments can hold semicolons and quotes.
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

/** The quoted codes of `export type <name> = ...;`. */
function union(file: string, name: string): string[] {
  const text = source(file);
  const head = `export type ${name} =`;
  const at = text.indexOf(head);
  assert.ok(at >= 0, `${name} in ${file}`);
  const body = text.slice(at + head.length, text.indexOf(';', at));
  // Not the codes an `Exclude` takes out, nor the key of `HostError['code']`.
  return [...body.replace(/Exclude<[^>]*>|\['code'\]/g, '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
}

const reasons = () => [...union('backup-error.ts', 'BackupErrorCode'), ...union('backup-reason.ts', 'ReasonCode')];
const CODES = () => [
  ...reasons(),
  ...union('config.ts', 'HostErrorCode'),
  ...union('backup-service.ts', 'BackupActionCode'),
  ...union('backup-service.ts', 'UpdateRefusal'),
  ...union('restore.ts', 'RestoreFailure'),
  // What the calls add (backup-calls.ts), and what stops a restore on a computer that does not host yet.
  'unexpected',
  'terms_not_accepted',
  'synced_folder',
  'network_drive',
  'linked_folder',
  'check_failed',
  'not_enough_space',
];
const WARNINGS = () => [...union('backup-schedule.ts', 'Warning'), 'no_folder', 'recovery_key_unconfirmed'];

const JARGON = /snapshot|\bstore\b|\bobjects?\b|\bhash|\bblob|certificate|postgres|\bports?\b/i;

function good(saying: Saying, code: string) {
  assert.ok(saying.text.length > 10, code);
  assert.ok(saying.way, code);
  assert.doesNotMatch(saying.text, JARGON, code);
}

test('every code of the backup service has its own words and a way out', () => {
  const codes = CODES();
  assert.ok(codes.length > 60, `read only ${codes.length} codes`);
  const unexpected = codeSaying('something_new');
  for (const code of codes) {
    good(codeSaying(code), code);
    if (code !== 'unexpected') assert.notEqual(codeSaying(code).text, unexpected.text, code);
  }
});

test('every warning and every notice of a restore has its own words', () => {
  const warnings = WARNINGS();
  assert.ok(warnings.length >= 13, `read only ${warnings.length}`);
  for (const warning of warnings) {
    good(warningSaying(warning), warning);
    assert.notEqual(warningSaying(warning).text, codeSaying('something_new').text, warning);
  }
  const notices = union('restore.ts', 'RestoreNotice');
  assert.ok(notices.length >= 8, `read only ${notices.length}`);
  for (const notice of notices) {
    const text = noticeText(notice);
    assert.ok(text, notice);
    assert.doesNotMatch(text, JARGON, notice);
  }
});

const STATUS: DesktopBackupStatus = {
  folder: { name: 'Backups', drive: 'E:', network: false },
  time: '12:30',
  recoveryKey: 'confirmed',
  running: false,
  progress: null,
  lastSuccess: null,
  lastError: null,
  filesLeftOut: [],
  unknownBackups: [],
  goneBackups: [],
  sameDrive: false,
  folderAway: false,
  restoreStep: null,
  problem: null,
  updateRefused: null,
  restoreUnfinished: false,
  warnings: [],
};
const listed = (more: Partial<DesktopBackupStatus>) => problems({ ...STATUS, ...more }).map((p) => [p.id, p.way]);

test('the list of what is wrong says the most pressing first, and each thing once', () => {
  assert.deepEqual(listed({}), []);
  assert.deepEqual(listed({ updateRefused: 'no_folder', warnings: ['no_folder'] }), [['update', 'choose_folder'], ['no_folder', 'choose_folder']]);
  assert.deepEqual(listed({ warnings: ['very_stale', 'stale'] }), [['very_stale', 'back_up']]);
  assert.deepEqual(listed({ folderAway: true, lastError: 'folder_unreachable' }), [['away', 'back_up']]);
  // The update says why it waits: not said a second time.
  assert.deepEqual(listed({ folderAway: true, updateRefused: 'folder_unreachable' }), [['update', 'back_up']]);
  assert.deepEqual(listed({ lastError: 'disk_full', sameDrive: true }), [['same_drive', 'choose_folder'], ['last_error', 'back_up']]);
  assert.deepEqual(listed({ lastError: 'files_lost', warnings: ['files_missing'] }), [['files_missing', 'files']]);
  assert.deepEqual(listed({ problem: 'state_lost', restoreUnfinished: true }), [['restore_unfinished', 'finish_restore'], ['problem', 'replace_record']]);
});

test('the next backup is today’s if it has not been made, else the next time of day', () => {
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 0, day, hour, minute);
  assert.equal(nextBackup('12:30', null, at(5, 9)), 'due');
  // Yesterday's was made, and today's time has not come.
  assert.deepEqual(nextBackup('12:30', at(4, 12, 30).toISOString(), at(5, 9)), at(5, 12, 30));
  assert.equal(nextBackup('12:30', at(3, 13).toISOString(), at(5, 9)), 'due');
  assert.equal(nextBackup('12:30', at(5, 9).toISOString(), at(5, 13)), 'due');
  assert.deepEqual(nextBackup('12:30', at(5, 12, 31).toISOString(), at(5, 13)), at(6, 12, 30));
});

test('a backup that cannot be read is still dated by its name', () => {
  assert.equal(timeInName('20260105T093000Z-0011223344556677'), '2026-01-05T09:30:00Z');
  assert.equal(timeInName('something-else'), null);
});
