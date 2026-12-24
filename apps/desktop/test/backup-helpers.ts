// Fictional server backups and a file system that fails on demand, for the backup store's tests.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import type { TestContext } from 'node:test';
import { defaultIo, readSealed, type BackupIo } from '../src/host/backup-io';
import type { Snapshot } from '../src/host/backup-manifest';
import { createRepository, type BackupRepo } from '../src/host/backup-repo';
import { makeTempDir, removeTempDir } from '../src/safe';

export const RECOVERY_KEY = Buffer.alloc(20, 3);
export const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export function tempFolder(t: TestContext): string {
  const dir = makeTempDir('redcolumn-backup-test-');
  t.after(() => removeTempDir(dir));
  return dir;
}

/** Writes a folder as `runBackup` does, replacing what was there. */
export async function makeSource(dir: string, dump: Buffer | string, blobs: Record<string, Buffer | string>) {
  const entry = (data: Buffer | string) => ({ sha256: sha(data), sizeBytes: Buffer.byteLength(data) });
  await mkdir(join(dir, 'blobs'), { recursive: true });
  await writeFile(join(dir, 'database.dump'), dump);
  for (const [path, data] of Object.entries(blobs)) {
    await mkdir(dirname(join(dir, 'blobs', path)), { recursive: true });
    await writeFile(join(dir, 'blobs', path), data);
  }
  const manifest = `${JSON.stringify({
    version: 1,
    createdAt: '2030-01-02T03:04:05.000Z',
    schemaVersion: null,
    appliedMigrations: [],
    database: { file: 'database.dump', ...entry(dump) },
    blobs: Object.entries(blobs).map(([path, data]) => ({ path, ...entry(data) })),
  }, null, 2)}\n`;
  await writeFile(join(dir, 'manifest.json'), manifest);
  return manifest;
}

export const BLOBS = { 'projects/alpha/plan': 'Fictional plan A-101', 'projects/alpha/detail': 'Fictional detail A-501' };

export async function setUp(t: TestContext, io: BackupIo = defaultIo) {
  const root = tempFolder(t);
  const source = join(root, 'source');
  const drive = join(root, 'drive');
  await mkdir(drive);
  await makeSource(source, 'dump of day one', BLOBS);
  const repo = await createRepository({ parent: drive, recoveryKey: RECOVERY_KEY, io });
  return { root, source, drive, repo };
}

/** Every file under a folder, as forward-slash relative paths, with the SHA-256 of each. */
export async function files(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[relative(dir, path).replaceAll('\\', '/')] = sha(await readFile(path));
  }
  return out;
}

export async function content(repo: BackupRepo, type: 'object' | 'snapshot', name: string): Promise<Buffer> {
  const path = type === 'object' ? join(repo.dir, 'objects', name.slice(0, 2), name) : join(repo.dir, 'snapshots', name);
  const chunks: Buffer[] = [];
  for await (const chunk of readSealed(repo.io, repo.keys, type, name, path, 2 ** 31)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export const snapshotOf = async (repo: BackupRepo, name: string) => JSON.parse((await content(repo, 'snapshot', name)).toString()) as Snapshot;

export const errno = (code: string) => Object.assign(new Error(`${code}: /somewhere/private/Plan A-101.pdf`), { code });

/** The real file system, except that `fault` may throw before any operation, or change what is written. */
export function faultyIo(fault: (op: string, path: string, data?: Buffer) => void): BackupIo {
  const wrap = <A extends unknown[], R>(op: string, action: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      fault(op, String(args[0]));
      return action(...args);
    };
  return {
    rename: wrap('rename', defaultIo.rename),
    mkdir: wrap('mkdir', defaultIo.mkdir as (path: string, options?: object) => Promise<undefined>) as BackupIo['mkdir'],
    readdir: wrap('readdir', defaultIo.readdir as (path: string, options?: object) => Promise<string[]>) as unknown as BackupIo['readdir'],
    lstat: wrap('lstat', defaultIo.lstat as (path: string) => Promise<unknown>) as BackupIo['lstat'],
    unlink: wrap('unlink', defaultIo.unlink),
    rmdir: wrap('rmdir', defaultIo.rmdir),
    statfs: wrap('statfs', defaultIo.statfs as (path: string) => Promise<unknown>) as BackupIo['statfs'],
    stat: wrap('stat', defaultIo.stat as (path: string, options?: object) => Promise<unknown>) as BackupIo['stat'],
    realpath: wrap('realpath', defaultIo.realpath as (path: string) => Promise<string>) as unknown as BackupIo['realpath'],
    open: (async (path: string, flags: string, mode?: number) => {
      fault(flags === 'wx' ? 'create' : 'open', path);
      const handle = await defaultIo.open(path, flags, mode);
      return {
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          fault('read', path);
          return handle.read(buffer, offset, length, position);
        },
        write: async (buffer: Buffer, offset: number, length: number) => {
          const copy = Buffer.from(buffer);
          fault('write', path, copy);
          return handle.write(copy, offset, length);
        },
        writeFile: async (text: string) => {
          fault('write', path);
          return handle.writeFile(text);
        },
        sync: async () => {
          fault('sync', path);
          return handle.sync();
        },
        // The real file is closed even when the fault says it failed, or it could not be removed.
        close: async () => {
          await handle.close();
          fault('close', path);
        },
      };
    }) as unknown as BackupIo['open'],
  };
}
