/**
 * One backup repository: making it, finding it, and opening it with either key. It has one writer, the
 * host that made it. `repo.json` is in it twice, so that one bad file does not lose every backup.
 */
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { BackupError, type BackupErrorCode } from './backup-error';
import {
  backupKeys, buildRepoFile, KEY_BYTES, parseRepoFile, REPO_FILE_MAX_BYTES, REPO_ID_BYTES, repoFileMatches,
  unwrapBackupKey, type BackupKeys, type RepoFile,
} from './backup-format';
import {
  defaultIo, ensureFolder, flushFolder, lstatOrNull, readFull, retrying, toBackupError, writeNewFile,
  type BackupIo,
} from './backup-io';

export const REPO_FILE = 'repo.json';
export const OBJECTS = 'objects';
export const SNAPSHOTS = 'snapshots';

export interface BackupRepo {
  dir: string;
  io: BackupIo;
  keys: BackupKeys;
  backupKey: Buffer;
  /** The text of repo.json: the host keeps it in its own settings, and it repairs a bad copy. */
  repoFile: string;
  /** Begins the names of the temporary files written here (see `removeLeftovers`). */
  writer?: string;
}

export const objectFolder = (repo: BackupRepo, name: string) => join(repo.dir, OBJECTS, name.slice(0, 2));

export const repoFolderName = (repoId: string) => `redcolumn-backup-${repoId.slice(0, 8)}`;
const REPO_FOLDER = /^redcolumn-backup-[0-9a-f]{8}$/i;

const copyFolders = (dir: string) => [dir, join(dir, SNAPSHOTS)];

type Copy = { folder: string } & ({ text: string; file: RepoFile } | { file?: undefined; problem: BackupErrorCode });

/** One copy of repo.json. A link or anything but a small file is damaged. */
async function readCopy(io: BackupIo, folder: string): Promise<Copy> {
  try {
    const path = join(folder, REPO_FILE);
    const info = await lstatOrNull(io, path);
    if (!info) return { folder, problem: 'missing' };
    if (!info.isFile() || info.size > REPO_FILE_MAX_BYTES) return { folder, problem: 'repo_damaged' };
    const handle = await retrying(() => io.open(path, 'r'));
    try {
      const bytes = Buffer.alloc(info.size);
      if (!(await readFull(handle, bytes, 0))) return { folder, problem: 'repo_damaged' };
      const text = bytes.toString('utf8');
      return { folder, text, file: parseRepoFile(text) };
    } finally {
      await handle.close();
    }
  } catch (err) {
    const { code } = toBackupError(err);
    return { folder, problem: code === 'damaged' ? 'repo_damaged' : code };
  }
}

async function readCopies(io: BackupIo, dir: string): Promise<Copy[]> {
  // A drive that has gone must not look like a damaged repository.
  if (!(await lstatOrNull(io, dir))) throw new BackupError('folder_unreachable');
  const copies = [];
  for (const folder of copyFolders(dir)) copies.push(await readCopy(io, folder));
  return copies;
}

/** Why no copy could be used. */
function noCopy(copies: Copy[]): BackupError {
  const problems = copies.flatMap((copy) => (copy.file ? [] : [copy.problem]));
  if (problems.includes('newer_version')) return new BackupError('newer_version');
  // A fault of the folder says more than the other copy not being there.
  const fault = problems.find((p) => p !== 'missing' && p !== 'repo_damaged');
  return new BackupError(fault ?? (problems.every((p) => p === 'missing') ? 'missing' : 'repo_damaged'));
}

function parsed(text: string | undefined): RepoFile | null {
  try {
    return text === undefined ? null : parseRepoFile(text);
  } catch {
    return null;
  }
}

const opened = (io: BackupIo, dir: string, backupKey: Buffer, repoFile: string, writer?: string): BackupRepo => ({
  writer,
  dir,
  io,
  backupKey,
  repoFile,
  keys: backupKeys(backupKey, Buffer.from(parseRepoFile(repoFile).repoId, 'hex')),
});

/**
 * With the key the host keeps. `hostCopy` is the text of repo.json the host stored: preferred among
 * copies that fit the key, and what the next backup restores them from if neither is good.
 */
export async function openRepository(
  dir: string,
  backupKey: Buffer,
  { hostCopy, io = defaultIo, writer }: { hostCopy?: string; io?: BackupIo; writer?: string } = {},
): Promise<BackupRepo> {
  if (backupKey.length !== KEY_BYTES) throw new BackupError('wrong_key');
  const copies = await readCopies(io, dir);
  const fitting = copies.flatMap((copy) => (copy.file && repoFileMatches(copy.file, backupKey) ? [copy.text] : []));
  const text = fitting.find((t) => t === hostCopy) ?? fitting[0];
  if (text !== undefined) return opened(io, dir, backupKey, text, writer);
  if (copies.some((copy) => copy.file)) throw new BackupError('wrong_key');
  // Neither copy is readable. The host's own counts only in the folder that is named after it.
  const own = parsed(hostCopy);
  if (own && repoFileMatches(own, backupKey) && basename(resolve(dir)).toLowerCase() === repoFolderName(own.repoId)) {
    return opened(io, dir, backupKey, hostCopy!, writer);
  }
  throw noCopy(copies);
}

/** With the key the person wrote down, to restore. */
export async function openWithRecoveryKey(dir: string, recoveryKey: Buffer, io = defaultIo): Promise<BackupRepo> {
  const copies = await readCopies(io, dir);
  const found: BackupRepo[] = [];
  let refused = false;
  for (const copy of copies) {
    if (!copy.file) continue;
    try {
      found.push(opened(io, dir, unwrapBackupKey(copy.file, recoveryKey), copy.text));
    } catch (err) {
      const { code } = toBackupError(err);
      if (code === 'wrong_recovery_key') refused = true;
      else if (code !== 'damaged') throw err;
    }
  }
  const [first, ...rest] = found;
  if (!first) {
    if (refused) throw new BackupError('wrong_recovery_key');
    // An intact copy whose MAC does not fit is not in the list of problems, and is damaged.
    throw copies.some((copy) => copy.file) ? new BackupError('repo_damaged') : noCopy(copies);
  }
  // Folders mixed by hand. Which one the person means cannot be told, so neither is opened.
  if (rest.some((other) => !other.backupKey.equals(first.backupKey) || !other.keys.repoId.equals(first.keys.repoId))) {
    throw new BackupError('repo_mixed');
  }
  return first;
}

/** Throws unless the repository is still where it was: a drive can be pulled out at any moment. */
export async function checkRepo(repo: BackupRepo): Promise<void> {
  const copies = await readCopies(repo.io, repo.dir);
  if (copies.some((copy) => copy.file && repoFileMatches(copy.file, repo.backupKey))) return;
  if (copies.some((copy) => copy.file)) throw new BackupError('wrong_key');
  throw noCopy(copies);
}

/**
 * Writes a good repo.json over a copy that is bad or gone, one at a time and each complete or not at
 * all, so that a good one is there at every moment. Call before writing to the repository.
 */
export async function repairRepoFile(repo: BackupRepo): Promise<void> {
  const copies = await readCopies(repo.io, repo.dir);
  if (copies.some((copy) => !copy.file && copy.problem === 'newer_version')) throw new BackupError('newer_version');
  const good = copies.map((copy) => !!copy.file && repoFileMatches(copy.file, repo.backupKey));
  // With no good copy, only the folder named after this repository is written to.
  if (!good.includes(true)) {
    if (copies.some((copy) => copy.file)) throw new BackupError('wrong_key');
    if (basename(resolve(repo.dir)).toLowerCase() !== repoFolderName(repo.keys.repoId.toString('hex'))) throw noCopy(copies);
  }
  for (const [i, copy] of copies.entries()) {
    if (good[i]) continue;
    try {
      await ensureFolder(repo.io, copy.folder);
      await writeRepoFile(repo.io, copy.folder, repo.repoFile, repo.writer);
    } catch (err) {
      // One that cannot be replaced now is left for the next backup, as long as the other is good.
      if (!good.includes(true)) throw err;
    }
  }
}

const writeRepoFile = (io: BackupIo, folder: string, text: string, writer?: string) =>
  writeNewFile(io, folder, REPO_FILE, async (handle) => handle.writeFile(text), undefined, writer);

/**
 * A new repository in `parent`, which must exist, with a new backup key and id: the host keeps the key,
 * `dir` and `repoFile`. A host restored from a backup calls this too, with the recovery key just typed,
 * and leaves the old repository as it is, since another computer may still be writing to it.
 */
export async function createRepository({ parent, recoveryKey, backupKey: hostKey, io = defaultIo, writer }: {
  parent: string;
  recoveryKey: Buffer;
  /** The key the host already keeps (plan 4.4). Without it a new one is made. */
  backupKey?: Buffer;
  io?: BackupIo;
  writer?: string;
}): Promise<BackupRepo> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const backupKey = hostKey ?? randomBytes(KEY_BYTES);
    const repoId = randomBytes(REPO_ID_BYTES);
    // Refuses a recovery key that is not one before anything is made.
    const text = buildRepoFile(backupKey, recoveryKey, repoId, randomBytes);
    const dir = join(parent, repoFolderName(repoId.toString('hex')));
    try {
      await io.mkdir(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw toBackupError(err);
    }
    await flushFolder(io, parent);
    await ensureFolder(io, join(dir, SNAPSHOTS));
    for (const folder of copyFolders(dir).reverse()) await writeRepoFile(io, folder, text, writer);
    return opened(io, dir, backupKey, text, writer);
  }
  throw new BackupError('folder_not_ours');
}

async function hasRepoFile(io: BackupIo, dir: string): Promise<boolean> {
  for (const folder of copyFolders(dir)) {
    if (await lstatOrNull(io, join(folder, REPO_FILE))) return true;
  }
  return false;
}

/**
 * The repositories in what a person chose, to restore from: the folder itself, the one it is the
 * `snapshots` folder of, or those inside it. There is one for each host that has backed up there.
 */
export async function findRepositories(folder: string, io: BackupIo = defaultIo): Promise<string[]> {
  if (basename(folder) === SNAPSHOTS && (await hasRepoFile(io, resolve(folder, '..')))) return [resolve(folder, '..')];
  if (await hasRepoFile(io, folder)) return [folder];
  const names = await io.readdir(folder).catch((err) => Promise.reject(toBackupError(err)));
  const found = [];
  for (const name of names.sort()) {
    if (REPO_FOLDER.test(name) && (await hasRepoFile(io, join(folder, name)))) found.push(join(folder, name));
  }
  return found;
}

const inUse = new Set<string>();

/**
 * One backup or clean-up of a repository at a time in this app. It is known by its id, so that a junction,
 * a mapped drive or a copy of the folder does not count as another. There is no lock file: a repository has
 * one writer, and a lock left by a crash on a share could not safely be told from one still held.
 */
export async function withRepoLock<T>(repo: BackupRepo, action: () => Promise<T>): Promise<T> {
  const id = repo.keys.repoId.toString('hex');
  if (inUse.has(id)) throw new BackupError('busy');
  inUse.add(id);
  try {
    return await action();
  } finally {
    inUse.delete(id);
  }
}
