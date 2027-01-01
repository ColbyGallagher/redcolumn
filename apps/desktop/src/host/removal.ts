// Taking hosting off this computer (plan H3.7), either keeping the data or deleting it all. Both run
// under the instance lock with nothing running. No Electron imports, so it runs under node --test.
//
// Keeping it is one rename, of `instance` to `instance.kept-…`: nothing then finds a host here, and
// the workspace can be taken up again. To a restore it is one more workspace set aside.
//
// Deleting everything is written down first, in `remove.json`. From then on it is carried out, however
// often it is interrupted, and nothing is hosted or set up until it has finished. Only what hosting
// made is deleted, by name, inside the hosting folder. A link is removed, never followed: backups are
// in a folder of the person's own and are not touched.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeAtomic } from '../atomic';
import { HostError, pathsOf, type HostPaths } from './config';
import { listSetAside, renameHeld, type SwitchOptions, type Workspace } from './restore-switch';

const KEPT = /^instance\.kept-/;
const WORKSPACE = /^instance(\.(before-restore|restoring|deleting|kept)-[0-9A-Za-z-]+)?$/;
const PROGRAM = 'postgres';
const RECORD = 'remove.json';
/** The record of a restore goes first: without it no switch is carried out. */
const RESTORE_RECORD = /^restore\.json(\.unread-[0-9a-f]+)?$/;
const OTHERS = /^(restore-outcome\.json|\.(restore|restore-outcome|remove)\.json\.[0-9a-f]+\.tmp)$/;

/** What a removal could not delete yet, by kind: no path leaves this module. */
export type RemovalLeft = 'data' | 'set_aside' | 'program';

export type Remove = (file: string) => Promise<void>;

/** Node removes a link or a junction itself, and nothing it points to. */
const remove: Remove = (file) => fs.rm(file, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

async function names(paths: HostPaths): Promise<string[]> {
  return fs.readdir(paths.root).then(
    (found) => found.sort(),
    (err) => {
      if (errorCode(err) === 'ENOENT') return [];
      throw new HostError('files_failed', errorCode(err));
    },
  );
}

/** Starting at sign-in and letting others in are chosen again by whoever takes a kept workspace up. */
async function switchOff(at: HostPaths): Promise<void> {
  try {
    const { allowNetwork: _, ...config } = JSON.parse(await fs.readFile(at.hostJson, 'utf8')) as Record<string, unknown>;
    await writeAtomic(at.hostJson, JSON.stringify({ ...config, startWithWindows: false }, null, 2), { mode: 0o600, flush: true });
  } catch (err) {
    throw new HostError('files_failed', errorCode(err));
  }
}

/**
 * Moves the workspace aside so that nothing here is hosted. One rename, so that a failure changes
 * nothing; the two settings are taken out of the kept copy, and again when it is taken up.
 */
export async function keepAside(paths: HostPaths, now = new Date(), options: Partial<SwitchOptions> = {}): Promise<void> {
  const stamp = now.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
  const kept = `instance.kept-${stamp}-${randomBytes(4).toString('hex')}`;
  await renameHeld(paths.instance, path.join(paths.root, kept), options);
  await switchOff(pathsOf(paths.root, kept)).catch(() => undefined);
}

/** The newest workspace kept when hosting was taken off this computer. */
export async function keptWorkspace(paths: HostPaths): Promise<Pick<Workspace, 'id' | 'label' | 'date'> | null> {
  if (!(await names(paths)).some((name) => KEPT.test(name))) return null;
  const found = (await listSetAside(paths)).filter((w) => KEPT.test(w.id) && w.whole).at(-1);
  return found ? { id: found.id, label: found.label, date: found.date } : null;
}

const there = (file: string) => fs.lstat(file).then(
  () => true,
  (err) => {
    if (errorCode(err) === 'ENOENT') return false;
    throw new HostError('files_failed', errorCode(err));
  },
);

/** Whether a file is anywhere under `dir`. */
async function holdsFiles(dir: string): Promise<boolean> {
  if (!(await there(dir))) return false;
  return (await fs.readdir(dir, { recursive: true, withFileTypes: true })).some((entry) => !entry.isDirectory());
}

/**
 * Makes way where the live workspace goes: the empty folder the lock makes, or what a setup that did not
 * finish left, which has never been served. Anything else is someone's and stays.
 */
async function clearUnfinished(paths: HostPaths): Promise<void> {
  if (!(await there(paths.instance))) return;
  if (await there(paths.hostJson)) throw new HostError('files_failed', 'EEXIST');
  const unfinished = (await there(paths.setupJson)) || (!(await there(path.join(paths.pgdata, 'PG_VERSION'))) && !(await there(paths.secrets)));
  if ((await holdsFiles(paths.blobs)) || !unfinished) throw new HostError('take_up_blocked');
  // Renamed first, so that one removed in part is never taken for a workspace.
  const gone = path.join(paths.root, `instance.deleting-${randomBytes(8).toString('hex')}`);
  await renameHeld(paths.instance, gone, {});
  await remove(gone).catch(() => undefined);
}

/** Makes the kept workspace the hosted one again. Refused where something else has been set up since. */
export async function takeUpKept(paths: HostPaths): Promise<void> {
  const kept = await keptWorkspace(paths);
  if (!kept) throw new HostError('files_failed', 'ENOENT');
  await clearUnfinished(paths);
  await switchOff(pathsOf(paths.root, kept.id));
  await renameHeld(pathsOf(paths.root, kept.id).instance, paths.instance, {});
}

/** A record that cannot be looked at counts as there. */
export async function removalUnfinished(paths: HostPaths): Promise<boolean> {
  return fs.lstat(path.join(paths.root, RECORD)).then(
    () => true,
    (err) => errorCode(err) !== 'ENOENT',
  );
}

export async function leftOfRemoval(paths: HostPaths): Promise<RemovalLeft[]> {
  if (!(await removalUnfinished(paths))) return [];
  const found = await names(paths);
  const left: RemovalLeft[] = [];
  if (found.includes('instance')) left.push('data');
  if (found.some((name) => name !== 'instance' && WORKSPACE.test(name))) left.push('set_aside');
  if (found.includes(PROGRAM)) left.push('program');
  return left;
}

/** Carries out what `remove.json` says. Throws `removal_unfinished` while anything is left. */
export async function finishRemoval(paths: HostPaths, options: { remove?: Remove } = {}): Promise<void> {
  const removeIt = options.remove ?? remove;
  const found = await names(paths);
  const first = found.filter((name) => RESTORE_RECORD.test(name));
  const then = found.filter((name) => WORKSPACE.test(name) || name === PROGRAM || OTHERS.test(name));
  let failed: string | undefined;
  for (const name of [...first, ...then]) {
    await removeIt(path.join(paths.root, name)).catch((err) => (failed ??= errorCode(err) ?? 'unknown'));
  }
  if (failed) throw new HostError('removal_unfinished', failed);
  await removeIt(path.join(paths.root, RECORD)).catch((err) => {
    throw new HostError('removal_unfinished', errorCode(err));
  });
  // Gone unless something that hosting did not make is in it.
  await fs.rmdir(paths.root).catch(() => undefined);
}

/** The workspace, those set aside, the database program and what a restore left. */
export async function deleteHosting(paths: HostPaths, options: { remove?: Remove } = {}): Promise<void> {
  try {
    await fs.mkdir(paths.root, { recursive: true });
    await writeAtomic(path.join(paths.root, RECORD), JSON.stringify({ version: 1 }), { mode: 0o600, flush: true });
  } catch (err) {
    throw new HostError('files_failed', errorCode(err));
  }
  await finishRemoval(paths, options);
}
