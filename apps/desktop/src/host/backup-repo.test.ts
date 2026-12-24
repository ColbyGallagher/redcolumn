import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test from 'node:test';
import { errno, faultyIo, files, RECOVERY_KEY, setUp, tempFolder } from '../../test/backup-helpers';
import { BackupError, type BackupErrorCode } from './backup-error';
import { buildRepoFile, parseRepoFile } from './backup-format';
import { writeNewFile, writeSealed } from './backup-io';
import {
  checkRepo, createRepository, findRepositories, openRepository, openWithRecoveryKey, repairRepoFile, withRepoLock,
  type BackupRepo,
} from './backup-repo';

const code = (want: BackupErrorCode) => (err: unknown) => {
  assert.ok(err instanceof BackupError, String(err));
  assert.equal(err.code, want);
  return true;
};
const create = (parent: string) => createRepository({ parent, recoveryKey: RECOVERY_KEY });
const copies = (dir: string) => [join(dir, 'repo.json'), join(dir, 'snapshots', 'repo.json')] as const;
const read = (path: string) => readFile(path, 'utf8');
const id = (repo: BackupRepo) => repo.keys.repoId.toString('hex');
/** A whole repo.json for this repository's id with another backup key. */
const repoText = (repo: BackupRepo, key: Buffer) => buildRepoFile(key, RECOVERY_KEY, repo.keys.repoId, randomBytes);
const changed = (text: string) => text.replace(/"wrappedKey": "(.)/, (_, c) => `"wrappedKey": "${c === '0' ? '1' : '0'}`);

test('a new repository has its own folder, key and id, two copies of repo.json, and opens with either key', async (t) => {
  const { drive, repo } = await setUp(t);
  assert.equal(repo.dir, join(drive, `redcolumn-backup-${id(repo).slice(0, 8)}`));
  assert.deepEqual(Object.keys(await files(repo.dir)).sort(), ['repo.json', 'snapshots/repo.json']);
  for (const path of copies(repo.dir)) assert.equal(await read(path), repo.repoFile);

  for (const opened of [await openRepository(repo.dir, repo.backupKey), await openWithRecoveryKey(repo.dir, RECOVERY_KEY)]) {
    assert.deepEqual([id(opened), opened.backupKey.toString('hex'), opened.repoFile], [id(repo), repo.backupKey.toString('hex'), repo.repoFile]);
  }
  await assert.rejects(openRepository(repo.dir, Buffer.alloc(32, 1)), code('wrong_key'));
  await assert.rejects(openRepository(repo.dir, Buffer.alloc(16, 1)), code('wrong_key'));
  await assert.rejects(openWithRecoveryKey(repo.dir, Buffer.alloc(20, 1)), code('wrong_recovery_key'));

  // A host restored on another computer makes another, with the same recovery key.
  const before = await files(repo.dir);
  const second = await create(drive);
  assert.notEqual(second.dir, repo.dir);
  assert.notEqual(second.backupKey.toString('hex'), repo.backupKey.toString('hex'));
  for (const field of ['repoId', 'wrapSalt', 'wrappedKey'] as const) {
    assert.notEqual(parseRepoFile(second.repoFile)[field], parseRepoFile(repo.repoFile)[field], field);
  }
  assert.deepEqual(await files(repo.dir), before);
  assert.deepEqual(await findRepositories(drive), [repo.dir, second.dir].sort());
});

test('a repository is made only with a whole recovery key, in a folder that is there', async (t) => {
  const drive = tempFolder(t);
  await assert.rejects(createRepository({ parent: drive, recoveryKey: Buffer.alloc(16) }), code('wrong_recovery_key'));
  assert.deepEqual(await readdir(drive), []);
  await assert.rejects(create(join(drive, 'gone')), code('folder_unreachable'));
  await assert.rejects(readdir(join(drive, 'gone')), 'a missing drive must not be recreated');
});

test('repositories are found in what a person chooses, with either copy left', async (t) => {
  const { drive, repo, root } = await setUp(t);
  for (const chosen of [drive, repo.dir, join(repo.dir, 'snapshots')]) assert.deepEqual(await findRepositories(chosen), [repo.dir]);
  await mkdir(join(drive, 'redcolumn-backup-00000000'));
  await mkdir(join(drive, 'photos'));
  await writeFile(join(drive, 'photos', 'repo.json'), 'not looked for');
  for (const path of copies(repo.dir)) {
    await rename(path, `${path}.away`);
    assert.deepEqual(await findRepositories(drive), [repo.dir]);
    await rename(`${path}.away`, path);
  }
  await assert.rejects(findRepositories(join(root, 'gone')), code('folder_unreachable'));
});

test('one bad copy of repo.json stops nothing, and is written again from the good one', async (t) => {
  const { repo } = await setUp(t);
  const damages: [string, (path: string) => Promise<unknown>][] = [
    ['gone', (path) => rm(path)],
    ['empty', (path) => writeFile(path, '')],
    ['one character changed', (path) => writeFile(path, changed(repo.repoFile))],
    ['too long', (path) => writeFile(path, repo.repoFile.padEnd(4097))],
    ['for another key', (path) => writeFile(path, repoText(repo, Buffer.alloc(32, 1)))],
  ];
  for (const path of copies(repo.dir)) {
    for (const [label, damage] of damages) {
      await damage(path);
      const by = await openRepository(repo.dir, repo.backupKey);
      await checkRepo(by);
      assert.equal(by.repoFile, repo.repoFile, label);
      // For another key it is a whole copy too, and only snapshots could tell which to use.
      if (label !== 'for another key') assert.equal((await openWithRecoveryKey(repo.dir, RECOVERY_KEY)).repoFile, repo.repoFile, label);
      await repairRepoFile(by);
      for (const copy of copies(repo.dir)) assert.equal(await read(copy), repo.repoFile, label);
    }
  }
});

test('a recovery key is called wrong only when a whole copy refuses it', async (t) => {
  const { repo } = await setUp(t);
  const [first, second] = copies(repo.dir);
  const wrong = Buffer.alloc(20, 1);
  await writeFile(first, changed(repo.repoFile));
  await assert.rejects(openWithRecoveryKey(repo.dir, wrong), code('wrong_recovery_key'));
  await writeFile(second, changed(repo.repoFile));
  for (const key of [wrong, RECOVERY_KEY]) await assert.rejects(openWithRecoveryKey(repo.dir, key), code('repo_damaged'));
  await rm(first);
  await assert.rejects(openWithRecoveryKey(repo.dir, RECOVERY_KEY), code('repo_damaged'));
  await rm(second);
  await assert.rejects(openWithRecoveryKey(repo.dir, RECOVERY_KEY), code('missing'));

  // Whole and unwrapping, but the MAC was not made with that backup key.
  const forged = { ...parseRepoFile(repo.repoFile), mac: '0'.repeat(64) };
  await writeFile(first, JSON.stringify(forged));
  await assert.rejects(openWithRecoveryKey(repo.dir, RECOVERY_KEY), code('repo_damaged'));
  await writeFile(first, JSON.stringify({ ...forged, version: 2 }));
  await assert.rejects(openWithRecoveryKey(repo.dir, RECOVERY_KEY), code('newer_version'));
});

test('copies of repo.json from two repositories open neither with the recovery key', async (t) => {
  const { repo } = await setUp(t);
  const [first] = copies(repo.dir);
  // Another backup key, and then another id.
  for (const other of [repoText(repo, Buffer.alloc(32, 1)), (await create(tempFolder(t))).repoFile]) {
    await writeFile(first, other);
    await assert.rejects(openWithRecoveryKey(repo.dir, RECOVERY_KEY), code('repo_mixed'));
    // The host knows which key is its own.
    assert.equal((await openRepository(repo.dir, repo.backupKey)).repoFile, repo.repoFile);
  }
});

test('of two copies that both fit the backup key, the one the host kept is used', async (t) => {
  const { repo } = await setUp(t);
  const rewrapped = repoText(repo, repo.backupKey);
  const [first, second] = copies(repo.dir);
  await writeFile(second, rewrapped);
  assert.equal((await openRepository(repo.dir, repo.backupKey)).repoFile, await read(first));
  assert.equal((await openRepository(repo.dir, repo.backupKey, { hostCopy: rewrapped })).repoFile, rewrapped);
});

test("with both copies bad, the host's own restores them, only in the folder of that repository", async (t) => {
  const { repo, drive } = await setUp(t);
  for (const path of copies(repo.dir)) await writeFile(path, 'gone bad');
  await assert.rejects(openRepository(repo.dir, repo.backupKey), code('repo_damaged'));
  await assert.rejects(openRepository(repo.dir, repo.backupKey, { hostCopy: 'not one' }), code('repo_damaged'));
  const by = await openRepository(repo.dir, repo.backupKey, { hostCopy: repo.repoFile });
  await repairRepoFile(by);
  for (const path of copies(repo.dir)) assert.equal(await read(path), repo.repoFile);

  const other = join(drive, 'redcolumn-backup-00000000');
  await mkdir(other);
  await assert.rejects(openRepository(other, repo.backupKey, { hostCopy: repo.repoFile }), code('missing'));
  await assert.rejects(repairRepoFile({ ...by, dir: other }), code('missing'));
  assert.deepEqual(await readdir(other), []);
});

test("another repository's folder, or a newer one, is not written over", async (t) => {
  const { repo, drive } = await setUp(t);
  const other = await create(drive);
  const before = await files(other.dir);
  await assert.rejects(repairRepoFile({ ...repo, dir: other.dir }), code('wrong_key'));
  assert.deepEqual(await files(other.dir), before);
  const [first] = copies(repo.dir);
  const newer = repo.repoFile.replace('"version": 1', '"version": 2');
  await writeFile(first, newer);
  await assert.rejects(repairRepoFile(repo), code('newer_version'));
  assert.equal(await read(first), newer);
});

test('a repair cut off at any step leaves a copy that opens', async (t) => {
  const { repo } = await setUp(t);
  const [first, second] = copies(repo.dir);
  for (const [bad, good] of [[first, second], [second, first], [first, first]] as const) {
    let cuts = 0;
    for (let stopAt = 1; stopAt <= 60; stopAt++) {
      await writeFile(good, repo.repoFile);
      await writeFile(bad, 'bad');
      let step = 0;
      const io = faultyIo(() => {
        if (++step >= stopAt) throw errno('ENODEV');
      });
      const done = await repairRepoFile({ ...repo, io }).then(() => step < stopAt, () => false);
      // With both bad, the host's copy is what a cut leaves.
      const by = await openRepository(repo.dir, repo.backupKey, { hostCopy: repo.repoFile });
      assert.equal(by.repoFile, repo.repoFile, `${basename(bad)}, step ${stopAt}`);
      if (good !== bad) assert.equal(await read(good), repo.repoFile);
      if (done) break;
      cuts++;
    }
    assert.ok(cuts > 3 && cuts < 60, `${cuts} steps were cut`);
  }
});

test('a folder that has gone is not a damaged repository', async (t) => {
  const { repo, drive } = await setUp(t);
  await rm(drive, { recursive: true });
  for (const action of [() => checkRepo(repo), () => openRepository(repo.dir, repo.backupKey), () => openWithRecoveryKey(repo.dir, RECOVERY_KEY)]) {
    await assert.rejects(action, code('folder_unreachable'));
  }
});

test('a repository reached through a junction is the same one for the lock', async (t) => {
  const { drive, repo } = await setUp(t);
  const link = join(tempFolder(t), 'link');
  await symlink(drive, link, 'junction');
  const through = await openRepository(join(link, basename(repo.dir)), repo.backupKey);
  await assert.rejects(withRepoLock(repo, () => withRepoLock(through, async () => 1)), code('busy'));
  // Another repository is not held up.
  const other = await create(drive);
  assert.equal(await withRepoLock(repo, () => withRepoLock(other, async () => 1)), 1);
});

test('with both copies bad and neither replaceable, the repair says so', async (t) => {
  const { repo } = await setUp(t);
  for (const path of copies(repo.dir)) await writeFile(path, 'gone bad');
  const io = faultyIo((op) => {
    if (op === 'rename') throw errno('EPERM');
  });
  await assert.rejects(repairRepoFile({ ...repo, io }), code('file_locked'));
});
