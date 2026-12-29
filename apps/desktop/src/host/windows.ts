// What Windows says about the folder hosting keeps its data in (plan 3.2): the free space, and
// whether a database there could be damaged by something else. No Electron imports, so it runs under
// node --test.
import fs from 'node:fs/promises';
import path from 'node:path';

export type FolderBlock = 'synced_folder' | 'network_drive' | 'linked_folder';

export interface FolderCheck {
  /** `null` when Windows would not say. */
  freeBytes: number | null;
  blocked: FolderBlock | null;
}

export interface FolderCheckOptions {
  env?: NodeJS.ProcessEnv;
  freeBytes?: (dir: string) => Promise<number>;
  realpath?: (dir: string) => Promise<string>;
}

const statfsFree = async (dir: string) => {
  const s = await fs.statfs(dir);
  return s.bavail * s.bsize;
};

export const isNetworkPath = (resolved: string): boolean => resolved.startsWith('\\\\') || resolved.startsWith('//');

/** Whether `dir` is `folder` or inside it. Windows names are not case sensitive. */
export function isInside(dir: string, folder: string): boolean {
  const from = dir.toLowerCase();
  const root = folder.toLowerCase().replace(/[\\/]+$/, '');
  return from === root || (from.startsWith(root) && /[\\/]/.test(from.charAt(root.length)));
}

/** The folders a sync program says it manages: OneDrive's variables and Dropbox's info.json. */
async function syncedFolders(env: NodeJS.ProcessEnv): Promise<string[]> {
  const folders = [env.OneDrive, env.OneDriveCommercial, env.OneDriveConsumer].filter((f): f is string => !!f);
  for (const base of [env.APPDATA, env.LOCALAPPDATA]) {
    if (!base) continue;
    try {
      const info = JSON.parse(await fs.readFile(path.join(base, 'Dropbox', 'info.json'), 'utf8')) as Record<string, { path?: unknown } | null>;
      for (const account of Object.values(info)) if (typeof account?.path === 'string' && account.path) folders.push(account.path);
    } catch {
      // No Dropbox there.
    }
  }
  return folders;
}

/** `target` with the part of it that exists resolved, and that part. */
async function resolveExisting(target: string, realpath: (dir: string) => Promise<string>): Promise<{ resolved: string; existing: string }> {
  let folder = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await realpath(folder);
      return { resolved: path.join(real, ...rest), existing: folder };
    } catch (err) {
      const parent = path.dirname(folder);
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === folder) throw err;
      rest.unshift(path.basename(folder));
      folder = parent;
    }
  }
}

const isLink = (file: string) =>
  fs.lstat(file).then(
    (s) => s.isSymbolicLink(),
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    },
  );

/** `root` is the hosting data folder, which need not exist yet. Creates nothing. */
export async function checkDataFolder(root: string, options: FolderCheckOptions = {}): Promise<FolderCheck> {
  const { env = process.env, freeBytes = statfsFree, realpath = fs.realpath } = options;
  const { resolved, existing } = await resolveExisting(root, realpath);
  const free = await freeBytes(existing).catch(() => null);
  const result = (blocked: FolderBlock | null): FolderCheck => ({ freeBytes: free, blocked });
  if (isNetworkPath(resolved)) return result('network_drive');
  for (const folder of await syncedFolders(env)) {
    const real = await resolveExisting(folder, realpath).then((r) => r.resolved, () => path.resolve(folder));
    if (isInside(resolved, real)) return result('synced_folder');
  }
  // The data folder itself, or the one holding the database, moved elsewhere by a link.
  if ((await isLink(root)) || (await isLink(path.join(root, 'instance')))) return result('linked_folder');
  return result(null);
}
