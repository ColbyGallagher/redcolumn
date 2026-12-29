import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { errno, faultyIo, tempFolder } from '../../test/backup-helpers';
import { BackupError, type BackupErrorCode } from './backup-error';
import { defaultIo, ensureFolder, toBackupError, writeNewFile } from './backup-io';

const code = (want: BackupErrorCode) => (err: unknown) => {
  assert.ok(err instanceof BackupError, String(err));
  assert.equal(err.code, want);
  return true;
};

test('an error keeps a code and nothing of the system error', () => {
  const err = toBackupError(errno('ENOSPC'));
  assert.deepEqual([err.code, err.message, err.cause], ['disk_full', 'disk_full', undefined]);
  assert.equal(toBackupError(new Error('/private/path')).message, 'io_error');
});

test('a new file and a new folder are flushed, and so is the folder each is in', async (t) => {
  const root = tempFolder(t);
  const log: string[] = [];
  const io = faultyIo((op, path) => log.push(`${op} ${path}`));
  const folder = join(root, 'objects');
  await ensureFolder(io, folder);
  assert.deepEqual(log.filter((l) => l.startsWith('sync ')), [`sync ${root}`]);
  log.length = 0;
  await ensureFolder(io, folder);
  assert.deepEqual(log.filter((l) => l.startsWith('sync ')), [], 'one that was there is not new');
  await writeNewFile(io, folder, 'name', (handle) => handle.writeFile('content'));
  assert.equal(log.filter((l) => l.startsWith('sync ')).at(-1), `sync ${folder}`);
  assert.ok(log.indexOf(`sync ${folder}`) > log.findIndex((l) => l.startsWith('rename ')), 'after the rename');
});

test('the real file system flushes a folder', async (t) => {
  const root = tempFolder(t);
  const handle = await defaultIo.open(root, process.platform === 'win32' ? 'r+' : 'r');
  await handle.sync();
  await handle.close();
});

test('a folder that cannot be flushed does not fail what was written', async (t) => {
  const root = tempFolder(t);
  const io = faultyIo((op, path) => {
    if (op === 'sync' && path === root) throw errno('EPERM');
  });
  await writeNewFile(io, root, 'name', (handle) => handle.writeFile('content'));
  assert.equal(await readFile(join(root, 'name'), 'utf8'), 'content');
});

test('a file is whole or not there, and a parent that has gone is not made again', async (t) => {
  const root = tempFolder(t);
  await writeFile(join(root, 'name'), 'before');
  const failing = faultyIo((op) => {
    if (op === 'rename') throw errno('ENOSPC');
  });
  await assert.rejects(writeNewFile(failing, root, 'name', (handle) => handle.writeFile('after')), code('disk_full'));
  assert.deepEqual(await readdir(root), ['name']);
  assert.equal(await readFile(join(root, 'name'), 'utf8'), 'before');
  await assert.rejects(ensureFolder(defaultIo, join(root, 'gone', 'objects')), code('folder_unreachable'));
  await mkdir(join(root, 'elsewhere'));
  await symlink(join(root, 'elsewhere'), join(root, 'link'), 'junction');
  await assert.rejects(ensureFolder(defaultIo, join(root, 'link')), code('folder_not_ours'));
});

test('a folder that is gone as soon as it is made is the drive, not something in the way', async (t) => {
  const path = join(tempFolder(t), 'objects');
  const io = faultyIo((op) => {
    if (op === 'lstat') throw errno('ENOENT');
  });
  await assert.rejects(ensureFolder(io, path), { code: 'folder_unreachable' });
});
