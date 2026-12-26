import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { copyFile, cp, mkdir, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BLOBS, errno, faultyIo, files, makeSource, RECOVERY_KEY, setUp, sha, snapshotOf } from '../../test/backup-helpers';
import { BackupError, type BackupErrorCode } from './backup-error';
import { sealer } from './backup-format';
import { defaultIo, writeNewFile, writeSealed } from './backup-io';
import type { Snapshot } from './backup-manifest';
import { listBackups, readSnapshot, restoreBackup, verifyBackups } from './backup-read';
import { findRepositories, openWithRecoveryKey, type BackupRepo } from './backup-repo';
import { recoveryKeyGroups } from './recovery-key';
import { writeBackup } from './backup-write';

const code = (want: BackupErrorCode, at?: BackupError['at']) => (err: unknown) => {
  assert.ok(err instanceof BackupError, String(err));
  assert.equal(err.code, want);
  if (at) assert.equal(err.at, at);
  return true;
};
const settings = { TOTP_ENCRYPTION_KEY: 'fictional-secret-value' };
const at = (day: number) => () => new Date(Date.UTC(2030, 0, day, 3, 4, 5));
const backUp = (repo: BackupRepo, source: string, day = 1, extra: object = {}) =>
  writeBackup(repo, { source, settings, kind: 'scheduled', now: at(day), ...extra });
const objectPath = (repo: BackupRepo, name: string) => join(repo.dir, 'objects', name.slice(0, 2), name);
const snapshotPath = (repo: BackupRepo, name: string) => join(repo.dir, 'snapshots', name);
const objectOf = (repo: BackupRepo, data: string) => repo.keys.objectName(Buffer.from(sha(data), 'hex'));
const PLAN = BLOBS['projects/alpha/plan'];
const DETAIL = BLOBS['projects/alpha/detail'];

async function backedUp(t: TestContext) {
  const set = await setUp(t);
  const { name } = await backUp(set.repo, set.source);
  return { ...set, name, out: join(set.root, 'out') };
}

/** Puts a snapshot that only the key holder could write: authentic, whatever it says. */
async function forge(repo: BackupRepo, name: string, change: (snapshot: Snapshot) => unknown) {
  const snapshot = await snapshotOf(repo, name);
  const bytes = Buffer.from(JSON.stringify(change(snapshot) ?? snapshot));
  await writeNewFile(repo.io, join(repo.dir, 'snapshots'), name, (handle) =>
    writeSealed(handle, repo.keys, 'snapshot', name, bytes.length, async (buffer, offset) => {
      bytes.copy(buffer, 0, offset);
    }));
}

test('a restore gives back the folder that was backed up, byte for byte', async (t) => {
  const { source, repo, name, out, drive } = await backedUp(t);
  // As on another computer: only the folder and the recovery key.
  const [found] = await findRepositories(drive);
  assert.equal(found, repo.dir);
  const other = await openWithRecoveryKey(found, RECOVERY_KEY);
  const result = await restoreBackup(other, name, out);
  assert.deepEqual(result, { createdAt: '2030-01-01T03:04:05.000Z', kind: 'scheduled', settings });
  assert.deepEqual(await files(out), await files(source));
  assert.deepEqual(await verifyBackups(other), { backups: [{ name, problem: null }], damaged: [], missing: [] });
});

test('a reader that follows only the document restores what was backed up', async (t) => {
  const { source, repo, root } = await setUp(t);
  await rm(source, { recursive: true });
  const dump = Buffer.from(Array.from({ length: 3 * 1024 * 1024 + 5 }, (_, i) => i % 251));
  await makeSource(source, dump, { ...BLOBS, empty: '' });
  await backUp(repo, source, 1, { partBytes: 1.5 * 1024 * 1024 });
  // One copy of repo.json is enough for it too.
  await writeFile(join(repo.dir, 'repo.json'), 'gone bad');
  const script = fileURLToPath(new URL('../../test/make-backup-vectors.mjs', import.meta.url));
  const out = join(root, 'out');
  execFileSync(process.execPath, [script, 'read', repo.dir, recoveryKeyGroups(RECOVERY_KEY).join('-'), out]);
  assert.deepEqual(await files(out), await files(source));
});

test('files of several parts, several chunks and no bytes come back whole', async (t) => {
  const { source, repo, root } = await setUp(t);
  await rm(source, { recursive: true });
  const dump = Buffer.from(Array.from({ length: 3 * 1024 * 1024 + 5 }, (_, i) => i % 251));
  await makeSource(source, dump, { empty: '' });
  // Parts of one and a half chunks.
  const { name } = await backUp(repo, source, 1, { partBytes: 1.5 * 1024 * 1024 });
  assert.equal((await snapshotOf(repo, name)).parts[sha(dump)]!.length, 3);
  await restoreBackup(repo, name, join(root, 'out'));
  assert.deepEqual(await files(join(root, 'out')), await files(source));
  assert.equal((await verifyBackups(repo)).backups[0]!.problem, null);
});

test('backups are listed newest first, with those that cannot be restored marked', async (t) => {
  const { source, repo, name } = await backedUp(t);
  await makeSource(source, 'dump of day two', BLOBS);
  const second = await backUp(repo, source, 2);
  await makeSource(source, 'dump of day three', BLOBS);
  const third = await backUp(repo, source, 3);
  await rm(objectPath(repo, objectOf(repo, 'dump of day two')));
  await truncate(snapshotPath(repo, third.name), 100);
  await writeFile(join(repo.dir, 'snapshots', 'notes.txt'), 'not ours');
  assert.deepEqual(await listBackups(repo), [
    { name: third.name, createdAt: '2030-01-03T03:04:05.000Z', kind: null, status: 'damaged' },
    { name: second.name, createdAt: '2030-01-02T03:04:05.000Z', kind: 'scheduled', status: 'incomplete' },
    { name, createdAt: '2030-01-01T03:04:05.000Z', kind: 'scheduled', status: 'ok' },
  ]);
  const verified = await verifyBackups(repo);
  assert.deepEqual(verified.backups.map((b) => b.problem), ['damaged', 'missing', null]);
});

test('a repository with no backup lists none; a folder that is gone is not one with none', async (t) => {
  const { repo, drive } = await setUp(t);
  assert.deepEqual(await listBackups(repo), []);
  await rm(drive, { recursive: true });
  await assert.rejects(listBackups(repo), code('folder_unreachable'));
});

test('a drive pulled out between the two looks at it is not a repository with no backup', async (t) => {
  const { repo, drive } = await setUp(t);
  const io = faultyIo((op) => {
    // Gone just before the snapshots are listed, so that listing them says there is no such folder.
    if (op === 'readdir') rmSync(drive, { recursive: true, force: true });
  });
  await assert.rejects(listBackups({ ...repo, io }), code('folder_unreachable'));
});

test('a drive pulled out in the middle of a restore is not one missing object', async (t) => {
  const { repo, drive, name, out } = await backedUp(t);
  const io = faultyIo((op, path) => {
    if (op === 'lstat' && path.includes('objects')) rmSync(drive, { recursive: true, force: true });
  });
  await assert.rejects(restoreBackup({ ...repo, io }, name, out), code('folder_unreachable'));
});

test('a name with a date that does not exist is reported as not ours, and hides nothing', async (t) => {
  const { repo, name, out } = await backedUp(t);
  const impossible = ['20300231T000000Z-0000000000000000', '99999999T999999Z-0000000000000000'];
  for (const other of impossible) await writeFile(snapshotPath(repo, other), 'x');
  assert.deepEqual((await listBackups(repo)).map((b) => [b.name, b.createdAt === null, b.status]), [
    [name, false, 'ok'],
    [impossible[1], true, 'folder_not_ours'],
    [impossible[0], true, 'folder_not_ours'],
  ]);
  assert.deepEqual((await verifyBackups(repo)).backups.map((b) => b.name), [name]);
  await assert.rejects(restoreBackup(repo, impossible[0]!, out), code('missing'));
});

test('one listing looks for each object once', async (t) => {
  const { source, repo } = await backedUp(t);
  await backUp(repo, source, 2);
  const looked: string[] = [];
  const io = faultyIo((op, path) => {
    if (op === 'lstat' && path.includes('objects')) looked.push(path);
  });
  assert.deepEqual((await listBackups({ ...repo, io })).map((b) => b.status), ['ok', 'ok']);
  assert.equal(looked.length, 3);
});

test('an object that cannot be read, or says it is newer, is damaged: it is written again', async (t) => {
  const { source, repo, name } = await backedUp(t);
  const object = objectOf(repo, PLAN);
  const path = objectPath(repo, object);
  const good = await readFile(path);
  const version = Buffer.from(good);
  version[4] = 2;
  const unreadable = faultyIo((op, at) => {
    if (op === 'read' && at === path) throw errno('EIO');
  });
  for (const [label, by, damage] of [
    ['a bad sector', { ...repo, io: unreadable }, async () => {}],
    ['a changed version byte', repo, () => writeFile(path, version)],
  ] as const) {
    await damage();
    const result = await verifyBackups(by);
    assert.deepEqual([result.backups[0]!.problem, result.damaged, result.missing], ['damaged', [object], []], label);
    const next = await backUp(repo, source, 2, { rewrite: new Set(result.damaged) });
    assert.deepEqual(next.rewritten, [object], label);
    assert.deepEqual((await verifyBackups(repo, [name])).damaged, [], label);
  }
});

test('a missing object is reported as missing, and the next backup writes it', async (t) => {
  const { source, repo, name } = await backedUp(t);
  const object = objectOf(repo, PLAN);
  await rm(objectPath(repo, object));
  const result = await verifyBackups(repo);
  assert.deepEqual([result.backups[0]!.problem, result.damaged, result.missing], ['missing', [], [object]]);
  assert.equal((await backUp(repo, source, 2)).written, 1);
  assert.equal((await verifyBackups(repo, [name])).backups[0]!.problem, null);
});

test('a restore that does not fit writes nothing', async (t) => {
  const { repo, name, out } = await backedUp(t);
  const manifest = Buffer.byteLength((await snapshotOf(repo, name)).manifest);
  const bytes = 'dump of day one'.length + PLAN.length + DETAIL.length + manifest;
  const withSpace = (bavail: number) => ({ ...repo, io: { ...repo.io, statfs: (async () => ({ blocks: 1, bavail, bsize: 1 })) as never } });
  await assert.rejects(restoreBackup(withSpace(bytes - 1), name, out), code('disk_full', 'destination'));
  await assert.rejects(readdir(out));
  await restoreBackup(withSpace(bytes), name, out);
});

test('an error says whether the backup or the destination failed', async (t) => {
  const { repo, name, out } = await backedUp(t);
  for (const [op, under, error, want, at] of [
    ['mkdir', out, 'EACCES', 'folder_not_writable', 'destination'],
    ['create', out, 'EROFS', 'folder_not_writable', 'destination'],
    ['write', out, 'ENOSPC', 'disk_full', 'destination'],
    ['close', out, 'EIO', 'io_error', 'destination'],
    ['open', join(repo.dir, 'objects'), 'EACCES', 'folder_not_writable', 'backup'],
    ['read', join(repo.dir, 'objects'), 'EIO', 'io_error', 'backup'],
  ] as const) {
    const io = faultyIo((done, path) => {
      if (done === op && path.startsWith(under)) throw errno(error);
    });
    await assert.rejects(restoreBackup({ ...repo, io }, name, out), code(want, at), `${op} ${error}`);
    await assert.rejects(readdir(out));
  }
});

test('a damaged, swapped, truncated, extended or missing object is found, and nothing is left of the restore', async (t) => {
  const { source, repo, name, out, root } = await backedUp(t);
  const path = objectPath(repo, objectOf(repo, PLAN));
  const good = await readFile(path);
  const flipped = Buffer.from(good);
  flipped[50]! ^= 1;
  const cases: [string, () => Promise<unknown>, BackupErrorCode][] = [
    ['a changed byte', () => writeFile(path, flipped), 'damaged'],
    ['another object in its place', () => copyFile(objectPath(repo, objectOf(repo, DETAIL)), path), 'damaged'],
    ['cut short', () => writeFile(path, good.subarray(0, good.length - 1)), 'damaged'],
    ['made longer', () => writeFile(path, Buffer.concat([good, Buffer.from([0])])), 'damaged'],
    ['huge', () => truncate(path, 2 ** 32), 'damaged'],
    ['empty', () => writeFile(path, ''), 'damaged'],
    ['removed', () => rm(path), 'missing'],
    ['a folder', async () => { await rm(path); await mkdir(path); }, 'damaged'],
    ['a link', async () => { await rm(path, { recursive: true }); await symlink(source, path, 'junction'); }, 'damaged'],
  ];
  for (const [label, damage, want] of cases) {
    await damage();
    await assert.rejects(restoreBackup(repo, name, out), code(want), label);
    await assert.rejects(readdir(out), label);
    const result = await verifyBackups(repo);
    assert.equal(result.backups[0]!.problem, want, label);
    assert.deepEqual(result.damaged, want === 'missing' ? [] : [objectOf(repo, PLAN)], label);
    assert.deepEqual(result.missing, want === 'missing' ? [objectOf(repo, PLAN)] : [], label);
    await rm(path, { recursive: true, force: true });
    await writeFile(path, good);
  }
  await restoreBackup(repo, name, join(root, 'after'));
});

test('an authentic object holding other content than its name is damaged', async (t) => {
  const { repo, name, out } = await backedUp(t);
  const object = objectOf(repo, PLAN);
  const bytes = Buffer.from('FICTIONAL PLAN A-101');
  await writeNewFile(repo.io, join(repo.dir, 'objects', object.slice(0, 2)), object, (handle) =>
    writeSealed(handle, repo.keys, 'object', object, bytes.length, async (buffer, offset) => {
      bytes.copy(buffer, 0, offset);
    }));
  await assert.rejects(restoreBackup(repo, name, out), code('damaged'));
  assert.deepEqual((await verifyBackups(repo)).damaged, [object]);
});

test('files of another backup, mixed in, are refused', async (t) => {
  const a = await backedUp(t);
  // The same keys and content, in another repository.
  const b = await backedUp(t);
  const object = objectOf(a.repo, PLAN);
  assert.notEqual(object, objectOf(b.repo, PLAN));
  await copyFile(objectPath(b.repo, objectOf(b.repo, PLAN)), objectPath(a.repo, object));
  await assert.rejects(restoreBackup(a.repo, a.name, a.out), code('damaged'));
  await copyFile(snapshotPath(b.repo, b.name), snapshotPath(a.repo, b.name));
  assert.equal((await listBackups(a.repo)).find((x) => x.name === b.name)!.status, 'damaged');
});

test('a snapshot under another name, cut short or newer than this app is refused', async (t) => {
  const { repo, name, out } = await backedUp(t);
  const good = await readFile(snapshotPath(repo, name));
  const renamed = name.replace('20300101', '20300109');
  await writeFile(snapshotPath(repo, renamed), good);
  await assert.rejects(restoreBackup(repo, renamed, out), code('damaged'));
  await assert.rejects(restoreBackup(repo, '../repo.json', out), code('missing'));
  const newer = Buffer.from(good);
  newer[4] = 2;
  await writeFile(snapshotPath(repo, name), newer);
  await assert.rejects(restoreBackup(repo, name, out), code('newer_version'));
  await writeFile(snapshotPath(repo, name), good.subarray(0, 40));
  await assert.rejects(restoreBackup(repo, name, out), code('damaged'));
  await truncate(snapshotPath(repo, name), 70 * 1024 * 1024);
  await assert.rejects(restoreBackup(repo, name, out), code('damaged'));
});

test('even an authentic snapshot cannot write outside the restore folder or lie about sizes', async (t) => {
  const { repo, name, out, root } = await backedUp(t);
  const good = await readFile(snapshotPath(repo, name));
  const manifest = (s: Snapshot, change: (m: any) => void) => {
    const m = JSON.parse(s.manifest);
    change(m);
    s.manifest = JSON.stringify(m);
  };
  const plan = sha(PLAN);
  const cases: [string, (s: Snapshot) => unknown, BackupErrorCode?][] = [
    ['a path leading out', (s) => manifest(s, (m) => { m.blobs[0].path = '../../escape'; })],
    ['an absolute path', (s) => manifest(s, (m) => { m.blobs[0].path = join(root, 'escape').replaceAll('\\', '/'); })],
    ['an object name that is a path', (s) => { s.parts[plan] = [{ object: '../../repo.json', size: PLAN.length }]; }],
    ['sizes that do not add up', (s) => { s.parts[plan]![0]!.size += 1; }],
    ['a part too large', (s) => {
      manifest(s, (m) => { m.blobs[0].sizeBytes = 2 ** 31; });
      s.parts[plan]![0]!.size = 2 ** 31;
    }],
    ['no parts', (s) => { delete s.parts[plan]; }],
    ['empty parts', (s) => { s.parts[plan] = []; }],
    ['a setting that is not text', (s) => { (s.settings as any).x = 1; }],
    ['an unknown kind', (s) => { (s as any).kind = 'other'; }],
    ['another time', (s) => { s.createdAt = '2031-01-01T00:00:00.000Z'; }],
    ['not an object', () => 5],
    ['a newer layout', (s) => { (s as any).version = 3; }, 'newer_version'],
  ];
  for (const [label, change, want = 'damaged'] of cases) {
    await writeFile(snapshotPath(repo, name), good);
    await forge(repo, name, change);
    await assert.rejects(restoreBackup(repo, name, out), code(want), label);
    assert.equal((await listBackups(repo))[0]!.status, want, label);
    assert.deepEqual((await readdir(root)).sort(), ['drive', 'source'], label);
  }
  // A file that is not what the manifest says, though every object is what its name says.
  await writeFile(snapshotPath(repo, name), good);
  await forge(repo, name, (s) => {
    s.parts[plan] = s.parts[sha(DETAIL)]!;
    manifest(s, (m) => { m.blobs = [{ path: 'x', sha256: plan, sizeBytes: DETAIL.length }]; });
  });
  await assert.rejects(restoreBackup(repo, name, out), code('damaged'));
});

test('a restore goes only into an empty or new folder', async (t) => {
  const { source, repo, name, out, root } = await backedUp(t);
  await mkdir(out);
  await writeFile(join(out, 'mine.txt'), 'keep');
  await assert.rejects(restoreBackup(repo, name, out), code('destination_not_empty'));
  assert.deepEqual(await files(out), { 'mine.txt': sha('keep') });
  await assert.rejects(restoreBackup(repo, name, join(out, 'mine.txt')), code('destination_not_empty'));
  await rm(join(out, 'mine.txt'));
  await restoreBackup(repo, name, out);
  assert.deepEqual(await files(out), await files(source));
  await mkdir(join(root, 'elsewhere'));
  await symlink(join(root, 'elsewhere'), join(root, 'link'), 'junction');
  await assert.rejects(restoreBackup(repo, name, join(root, 'link')), code('destination_not_empty'));
});

test('a restore that fails part way removes what it wrote, and keeps a folder that was there', async (t) => {
  const { repo, name, out } = await backedUp(t);
  await mkdir(out);
  let written = 0;
  const io = faultyIo((op, path) => {
    if (op === 'write' && path.startsWith(out) && ++written === 3) throw errno('ENOSPC');
  });
  await assert.rejects(restoreBackup({ ...repo, io }, name, out), code('disk_full'));
  assert.deepEqual(await readdir(out), []);
  await assert.rejects(restoreBackup(repo, name, out, AbortSignal.abort()), code('cancelled'));
  assert.deepEqual(await readdir(out), []);
});

test('a drive removed while reading is an error of the folder, not of one backup', async (t) => {
  const { repo, out, name } = await backedUp(t);
  let gone = false;
  const io = faultyIo((op, path) => {
    gone ||= op === 'open' && path.includes('objects');
    if (gone) throw errno('ENODEV');
  });
  await assert.rejects(verifyBackups({ ...repo, io }), code('folder_unreachable'));
  gone = false;
  await assert.rejects(restoreBackup({ ...repo, io }, name, out), code('folder_unreachable'));
});

test('one unreadable file does not hide the other backups', async (t) => {
  const { source, repo, name } = await backedUp(t);
  const second = await backUp(repo, source, 2);
  const io = faultyIo((op, path) => {
    if (op === 'read' && path.endsWith(second.name)) throw errno('EIO');
  });
  assert.deepEqual((await listBackups({ ...repo, io })).map((b) => [b.name, b.status]), [[second.name, 'io_error'], [name, 'ok']]);
});

test('a whole folder copied elsewhere restores', async (t) => {
  const { repo, name, root, out } = await backedUp(t);
  const copy = join(root, 'copy');
  await cp(repo.dir, copy, { recursive: true });
  await restoreBackup(await openWithRecoveryKey(copy, RECOVERY_KEY, defaultIo), name, out);
});

test('a file longer than it may be is refused without being opened', async (t) => {
  const { repo, name, out } = await backedUp(t);
  const object = objectPath(repo, objectOf(repo, 'dump of day one'));
  for (const path of [object, snapshotPath(repo, name)]) {
    const good = await readFile(path);
    await truncate(path, 400 * 1024 * 1024);
    const opened: string[] = [];
    const io = faultyIo((op, at) => {
      if (op === 'open') opened.push(at);
    });
    await assert.rejects(restoreBackup({ ...repo, io }, name, out), code('damaged'));
    assert.ok(!opened.includes(path), path);
    await writeFile(path, good);
  }
});

test('an empty chunk after a full one is not the format, even when authentic', async (t) => {
  const { repo, source } = await setUp(t);
  const dump = Buffer.alloc(1024 * 1024, 5);
  await makeSource(source, dump, {});
  const { name } = await backUp(repo, source);
  const object = repo.keys.objectName(Buffer.from(sha(dump), 'hex'));
  const sealed = sealer(repo.keys, 'object', object, Buffer.alloc(32, 1));
  await writeFile(objectPath(repo, object), Buffer.concat([sealed.header, sealed.seal(dump, 0, false), sealed.seal(Buffer.alloc(0), 1, true)]));
  assert.equal((await verifyBackups(repo, [name])).backups[0]!.problem, 'damaged');
});

test('a check cancelled after it last read a file does not answer', async (t) => {
  const { repo, source } = await backedUp(t);
  await backUp(repo, source, 2);
  const names = (await listBackups(repo)).map((b) => b.name);
  assert.equal(names.length, 2);
  let objects = 0;
  await verifyBackups(repo, [names[0]!], undefined, () => objects++);
  // At the last object of the first backup: the second has the same files, so none is read again.
  for (const asked of [names, [names[0]!]]) {
    const abort = new AbortController();
    let good = 0;
    await assert.rejects(verifyBackups(repo, asked, abort.signal, () => ++good === objects && abort.abort()), code('cancelled'));
  }
  await assert.rejects(readSnapshot(repo, names[0]!, AbortSignal.abort()), code('cancelled'));
});

test('a folder without its repo.json is not listed, and checking can be cancelled', async (t) => {
  const { repo, name } = await backedUp(t);
  await assert.rejects(verifyBackups(repo, [name], AbortSignal.abort()), code('cancelled'));
  await rm(join(repo.dir, 'repo.json'));
  await rm(join(repo.dir, 'snapshots', 'repo.json'));
  await assert.rejects(listBackups(repo), code('missing'));
});

test('a restore does not write over a file that appears while it runs', async (t) => {
  const { repo, name, out } = await backedUp(t);
  const dump = join(out, 'database.dump');
  const io = faultyIo((op, path) => {
    if (path === dump && (op === 'create' || op === 'open')) writeFileSync(dump, 'put there by someone else');
  });
  await assert.rejects(restoreBackup({ ...repo, io }, name, out), code('io_error'));
  assert.deepEqual(await files(out), { 'database.dump': sha('put there by someone else') });
});

/**
 * Holds a file open as another Windows program would. `share` is what that program lets others do. Release it
 * in a `finally`: the test's folder cannot be removed while a file in it is held.
 */
async function holdOpen(path: string, share: 'None' | 'Read') {
  const script = "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', $env:SHARE); 'held'; $null = [Console]::ReadLine(); $f.Close()";
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, HELD: path, SHARE: share },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const release = async () => {
    if (child.exitCode !== null) return;
    const ended = once(child, 'exit');
    child.stdin.end('\n');
    await ended;
  };
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', () => reject(new Error('the file could not be held')));
  });
  return release;
}

test('an object another Windows program holds is listed, and costs no backup once it lets go', { skip: process.platform !== 'win32' }, async (t) => {
  const { source, repo } = await backedUp(t);
  const object = objectOf(repo, PLAN);
  const exclusive = await holdOpen(objectPath(repo, object), 'None');
  try {
    assert.deepEqual((await verifyBackups(repo)).damaged, [object]);
    // It can be neither read nor replaced, so no backup that needs it is complete.
    await assert.rejects(backUp(repo, source, 2, { rewrite: new Set([object]) }), code('file_locked'));
    assert.equal((await listBackups(repo)).length, 1);
  } finally {
    await exclusive();
  }

  const shared = await holdOpen(objectPath(repo, object), 'Read');
  try {
    const second = await backUp(repo, source, 3, { rewrite: new Set([object]) });
    assert.deepEqual([second.written, second.rewritten], [0, [object]]);
  } finally {
    await shared();
  }
  assert.deepEqual((await verifyBackups(repo)).damaged, []);
});

test('a backup is not restored into its repository, however the folder is written', async (t) => {
  const { root, repo, name } = await backedUp(t);
  const link = join(root, 'link');
  await symlink(repo.dir, link, 'junction');
  const inner = join(root, 'inner');
  await symlink(join(repo.dir, 'objects'), inner, 'junction');
  const empty = join(repo.dir, 'empty');
  await mkdir(empty);
  const before = await files(repo.dir);
  for (const out of [repo.dir, empty, join(repo.dir, 'new'), join(link, 'new'), join(inner, 'new'), join(link, 'a', '..', 'new')]) {
    await assert.rejects(restoreBackup(repo, name, out), code('destination_in_backup', 'destination'), out);
  }
  assert.deepEqual(await files(repo.dir), before);
  assert.deepEqual((await readdir(repo.dir)).sort(), ['empty', 'objects', 'repo.json', 'snapshots']);
  // Beside it is fine, even under a name that starts the same.
  await restoreBackup(repo, name, `${repo.dir}-restored`);
});

test('unknown fields are ignored, and a higher version is called newer', async (t) => {
  const { repo, name, out, source, drive } = await backedUp(t);
  for (const path of [join(repo.dir, 'repo.json'), join(repo.dir, 'snapshots', 'repo.json')]) {
    await writeFile(path, JSON.stringify({ ...JSON.parse(repo.repoFile), later: true }));
  }
  await forge(repo, name, (snapshot) => {
    const manifest = JSON.parse(snapshot.manifest);
    manifest.later = manifest.database.later = true;
    snapshot.manifest = JSON.stringify(manifest);
    for (const part of Object.values(snapshot.parts).flat()) Object.assign(part, { later: true });
    Object.assign(snapshot, { later: { any: 'thing' } });
  });
  const [found] = await findRepositories(drive);
  await restoreBackup(await openWithRecoveryKey(found!, RECOVERY_KEY), name, out);
  assert.equal((await files(out))['database.dump'], (await files(source))['database.dump']);

  await forge(repo, name, (snapshot) => void (snapshot.manifest = snapshot.manifest.replace('"version":1', '"version":3')));
  assert.equal((await listBackups(repo))[0]!.status, 'newer_version');
});
