import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { BackupError, type BackupErrorCode } from './backup-error';
import {
  isSafePath, isSnapshotName, limitUsed, manifestFiles, MANIFEST_MAX_BYTES, MANIFEST_MAX_FILES, SNAPSHOT_MAX_BYTES,
  snapshotTime, stamp,
} from './backup-manifest';

const code = (want: BackupErrorCode) => (err: unknown) => {
  assert.ok(err instanceof BackupError, String(err));
  assert.equal(err.code, want);
  return true;
};
const sha = (data: string) => createHash('sha256').update(data).digest('hex');
const entry = { sha256: sha('x'), sizeBytes: 1 };
const manifest = (blobs: unknown[]) => JSON.stringify({ version: 1, database: { file: 'database.dump', ...entry }, blobs });

test('paths that could leave the folder or mean another file are refused', () => {
  assert.ok(isSafePath('projects/alpha/plan.pdf'));
  for (const bad of ['', '/a', 'a//b', 'a/..', './a', 'a\\b', 'C:a', 'a:stream', 'con', 'x/LPT1.txt', 'a.', 'a ', 'a\u0000b', 'a?b', 'x'.repeat(256)]) {
    assert.equal(isSafePath(bad), false, JSON.stringify(bad));
  }
  assert.deepEqual(manifestFiles(manifest([{ path: 'a', ...entry }])).map((f) => f.path), ['database.dump', 'blobs/a']);
  assert.throws(() => manifestFiles(manifest([{ path: 'a', ...entry }, { path: 'A', ...entry }])), code('source_invalid'));
  // Both are named, as they are one path to Windows.
  assert.throws(() => manifestFiles(manifest([{ path: 'a/plan', ...entry }, { path: 'a/PLAN', ...entry }])), (err) => String((err as BackupError).entries) === 'a/plan,a/PLAN');
  // One content cannot have two sizes.
  assert.throws(() => manifestFiles(manifest([{ path: 'a', ...entry, sizeBytes: 2 }])), code('source_invalid'));
  assert.throws(() => manifestFiles('null'), code('source_invalid'));
});

test('one letter written two ways in Unicode is one path', () => {
  // U+00E9, and "e" followed by the combining accent U+0301: macOS makes one file of them.
  const composed = 'plans/étage';
  const decomposed = 'plans/étage';
  assert.notEqual(composed, decomposed);
  for (const other of [decomposed, decomposed.toUpperCase()]) {
    assert.throws(() => manifestFiles(manifest([{ path: composed, ...entry }, { path: other, ...entry }])), code('source_invalid'));
  }
  assert.equal(manifestFiles(manifest([{ path: decomposed, ...entry }])).length, 2);
});

test('half a million files are within the limits, and there is a hard one', () => {
  const blobs = Array.from({ length: 500_000 - 1 }, (_, i) => ({ path: `p/${i}`, ...entry }));
  assert.equal(manifestFiles(manifest(blobs)).length, 500_000);
  // Counted before any entry is looked at, with the database as one of them.
  assert.throws(() => manifestFiles(manifest(new Array(MANIFEST_MAX_FILES).fill(null))), code('too_large'));
  assert.throws(() => manifestFiles(manifest(new Array(MANIFEST_MAX_FILES - 1).fill(null))), code('source_invalid'));
});

test('how near the limits a backup is, by whichever is nearest', () => {
  assert.equal(limitUsed(0, 0, 0), 0);
  assert.equal(limitUsed(MANIFEST_MAX_BYTES / 2, 1, 1), 0.5);
  assert.equal(limitUsed(1, MANIFEST_MAX_FILES / 4, 1), 0.25);
  assert.equal(limitUsed(1, 1, SNAPSHOT_MAX_BYTES), 1);
});

test('a snapshot name has the form and a time that exists', () => {
  const name = (time: string) => `${time}-0123456789abcdef`;
  assert.ok(isSnapshotName(name('20300228T235959Z')));
  assert.ok(isSnapshotName(name('20320229T000000Z')));
  assert.equal(snapshotTime(name('20300102T030405Z')).toISOString(), '2030-01-02T03:04:05.000Z');
  assert.equal(stamp(new Date('2030-01-02T03:04:05.999Z')), '20300102T030405Z');
  for (const time of ['20300229T000000Z', '20300231T120000Z', '20301301T000000Z', '20300100T000000Z', '20300101T240000Z', '20300101T006000Z', '99999999T999999Z']) {
    assert.equal(isSnapshotName(name(time)), false, time);
  }
  for (const other of ['repo.json', 'desktop.ini', `${name('20300101T000000Z')} (copy)`, '.rcbk-tmp-' + '0'.repeat(32)]) {
    assert.equal(isSnapshotName(other), false, other);
  }
});

test('a version 2 manifest names lost files, which are checked and not among those it holds', () => {
  const v2 = (blobs: unknown[], lost?: unknown) => JSON.stringify({ version: 2, database: { file: 'database.dump', ...entry }, blobs, lost });
  const gone = { path: 'b', sha256: sha('gone'), sizeBytes: 4 };
  assert.deepEqual(manifestFiles(v2([{ path: 'a', ...entry }], [gone])).map((f) => f.path), ['database.dump', 'blobs/a']);
  for (const lost of [undefined, [], [{ ...gone, path: '../b' }], [{ ...gone, path: 'A' }], [{ path: 'b', ...entry }]]) {
    assert.throws(() => manifestFiles(v2([{ path: 'a', ...entry }], lost)), code('source_invalid'), JSON.stringify(lost));
  }
  assert.throws(() => manifestFiles(JSON.stringify({ version: 3 })), code('newer_version'));
});
