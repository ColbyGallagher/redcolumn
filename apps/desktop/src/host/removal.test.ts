// Taking hosting off this computer, with plain folders in place of real workspaces: what is on disk
// afterwards, after a step fails, and after the app ends half way.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import { hostPaths, pathsOf, type HostPaths } from './config';
import { deleteHosting, finishRemoval, keepAside, keptWorkspace, leftOfRemoval, removalUnfinished, takeUpKept, type Remove } from './removal';
import { deleteSetAside, listSetAside } from './restore-switch';

const NOW = new Date('2026-03-04T05:06:07.000Z');
const config = (name: string) => ({ displayName: name, startWithWindows: true, allowNetwork: true, keepAwake: true });

async function workspace(paths: HostPaths, name: string) {
  await fs.mkdir(paths.pgdata, { recursive: true });
  await fs.mkdir(path.join(paths.blobs, 'projects'), { recursive: true });
  await fs.writeFile(paths.hostJson, JSON.stringify(config(name)));
  await fs.writeFile(path.join(paths.pgdata, 'PG_VERSION'), name);
  await fs.writeFile(path.join(paths.blobs, 'projects', 'plan'), name);
}

/** A hosting folder with a live workspace and the database program, and a folder beside it. */
async function hosting(t: TestContext) {
  const base = makeTempDir('redcolumn-removal-test-');
  t.after(() => removeTempDir(base));
  const paths = hostPaths(base);
  await workspace(paths, 'Studio PC');
  await fs.mkdir(path.join(paths.root, 'postgres', '17'), { recursive: true });
  await fs.writeFile(path.join(paths.root, 'postgres', '17', 'pg_ctl.exe'), 'program');
  const outside = path.join(base, 'backups');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'keep'), 'a backup');
  return { base, paths, outside };
}

const inRoot = async (paths: HostPaths) => (await fs.readdir(paths.root)).sort();
const real: Remove = (file) => fs.rm(file, { recursive: true, force: true });
/** Fails for anything named `name`, as for a folder another program holds. */
const holding = (name: string): Remove => async (file) => {
  if (path.basename(file) === name) throw Object.assign(new Error(), { code: 'EBUSY' });
  await real(file);
};

describe('keeping the data', () => {
  test('moves the workspace aside, with starting at sign-in and the network choice off', async (t) => {
    const { paths } = await hosting(t);
    await keepAside(paths, NOW);
    assert.equal(existsSync(paths.instance), false);
    const [kept] = (await inRoot(paths)).filter((name) => name.startsWith('instance'));
    assert.match(kept!, /^instance\.kept-20260304T050607Z-[0-9a-f]{8}$/);
    const moved = pathsOf(paths.root, kept!);
    assert.deepEqual(JSON.parse(await fs.readFile(moved.hostJson, 'utf8')), { displayName: 'Studio PC', startWithWindows: false, keepAwake: true });
    assert.equal(await fs.readFile(path.join(moved.blobs, 'projects', 'plan'), 'utf8'), 'Studio PC');
    assert.equal(existsSync(path.join(paths.root, 'postgres', '17', 'pg_ctl.exe')), true);
    assert.deepEqual(await keptWorkspace(paths), { id: kept, label: 'Studio PC', date: '2026-03-04T05:06:07.000Z' });
  });

  test('that cannot move the workspace changes nothing in it', async (t) => {
    const { paths } = await hosting(t);
    const held = async () => {
      throw Object.assign(new Error(), { code: 'EPERM' });
    };
    await assert.rejects(keepAside(paths, NOW, { rename: held, sleep: async () => {} }), { code: 'files_failed' });
    assert.deepEqual(JSON.parse(await fs.readFile(paths.hostJson, 'utf8')), config('Studio PC'));
  });

  test('takes up with both settings off, also where the app ended before they were taken out', async (t) => {
    const { paths } = await hosting(t);
    await fs.rename(paths.instance, path.join(paths.root, 'instance.kept-20260304T050607Z-0011aabb'));
    await takeUpKept(paths);
    assert.deepEqual(JSON.parse(await fs.readFile(paths.hostJson, 'utf8')), { displayName: 'Studio PC', startWithWindows: false, keepAwake: true });
  });

  test('is taken up past a new setup that did not finish', async (t) => {
    const { paths } = await hosting(t);
    await keepAside(paths, NOW);
    await fs.mkdir(path.join(paths.instance, 'pgdata'), { recursive: true });
    await fs.writeFile(path.join(paths.instance, 'setup.json'), '{}');
    await fs.writeFile(path.join(paths.instance, 'secrets.bin'), 'new');
    await takeUpKept(paths);
    assert.equal(await fs.readFile(path.join(paths.pgdata, 'PG_VERSION'), 'utf8'), 'Studio PC');
    assert.deepEqual(await inRoot(paths), ['instance', 'postgres']);
  });

  test('is not taken up over files that no finished setup accounts for', async (t) => {
    const { paths } = await hosting(t);
    await keepAside(paths, NOW);
    for (const made of [['blobs', 'projects', 'plan'], ['pgdata', 'PG_VERSION']]) {
      await fs.rm(paths.instance, { recursive: true, force: true });
      await fs.mkdir(path.join(paths.instance, ...made.slice(0, -1)), { recursive: true });
      await fs.writeFile(path.join(paths.instance, ...made), 'someone’s');
      // Stored files are refused also beside a setup record.
      if (made[0] === 'blobs') await fs.writeFile(path.join(paths.instance, 'setup.json'), '{}');
      await assert.rejects(takeUpKept(paths), { code: 'take_up_blocked' }, made[0]);
      assert.equal(await fs.readFile(path.join(paths.instance, ...made), 'utf8'), 'someone’s');
      assert.equal((await keptWorkspace(paths))?.label, 'Studio PC');
    }
  });

  test('can be taken up again, past the empty folder the lock makes', async (t) => {
    const { paths } = await hosting(t);
    await keepAside(paths, NOW);
    await fs.mkdir(paths.instance);
    await takeUpKept(paths);
    assert.equal(await fs.readFile(path.join(paths.pgdata, 'PG_VERSION'), 'utf8'), 'Studio PC');
    assert.equal(await keptWorkspace(paths), null);
  });

  test('is not taken up over something hosted since', async (t) => {
    const { paths } = await hosting(t);
    await keepAside(paths, NOW);
    await workspace(paths, 'New PC');
    await assert.rejects(takeUpKept(paths), { code: 'files_failed' });
    assert.equal(await fs.readFile(path.join(paths.pgdata, 'PG_VERSION'), 'utf8'), 'New PC');
    assert.equal((await keptWorkspace(paths))?.label, 'Studio PC');
  });

  test('is listed among the set-aside workspaces, where it can be deleted', async (t) => {
    const { paths } = await hosting(t);
    await keepAside(paths, NOW);
    await workspace(paths, 'New PC');
    const [kept] = await listSetAside(paths);
    assert.equal(kept!.label, 'Studio PC');
    await deleteSetAside(paths, kept!.id);
    assert.equal(await keptWorkspace(paths), null);
  });

  test('takes up the newest of several', async (t) => {
    const { paths } = await hosting(t);
    await keepAside(paths, NOW);
    await workspace(paths, 'Later PC');
    await keepAside(paths, new Date('2026-05-01T00:00:00.000Z'));
    assert.equal((await keptWorkspace(paths))?.label, 'Later PC');
  });
});

describe('deleting everything', () => {
  const ALL = [
    'instance.before-restore-20260101T000000Z-0011aabb', 'instance.restoring-0011aabbccddeeff', 'instance.deleting-0011aabbccddeeff',
    'instance.kept-20260102T000000Z-0011aabb',
  ];
  async function full(t: TestContext) {
    const h = await hosting(t);
    for (const name of ALL) await workspace(pathsOf(h.paths.root, name), name);
    for (const file of ['restore-outcome.json', 'restore.json.unread-0011aabb']) await fs.writeFile(path.join(h.paths.root, file), '{}');
    return h;
  }

  test('removes every workspace, the database program and the records, then the folder', async (t) => {
    const { paths, outside } = await full(t);
    await deleteHosting(paths);
    assert.equal(existsSync(paths.root), false);
    assert.equal(await fs.readFile(path.join(outside, 'keep'), 'utf8'), 'a backup');
    assert.equal(await removalUnfinished(paths), false);
  });

  test('leaves what it does not know, and so the folder', async (t) => {
    const { paths } = await full(t);
    await fs.writeFile(path.join(paths.root, 'my notes.txt'), 'mine');
    await deleteHosting(paths);
    assert.deepEqual(await inRoot(paths), ['my notes.txt']);
  });

  test('does not follow links out of the hosting folder', async (t) => {
    const { paths, outside, base } = await full(t);
    // A junction on Windows, which needs no rights; a link elsewhere.
    await fs.symlink(outside, path.join(paths.blobs, 'elsewhere'), 'junction');
    const moved = path.join(base, 'moved');
    await fs.mkdir(moved);
    await fs.writeFile(path.join(moved, 'mine'), 'mine');
    await fs.symlink(moved, path.join(paths.root, 'instance.before-restore-20260105T000000Z-0011aabb'), 'junction');
    await deleteHosting(paths);
    assert.equal(await fs.readFile(path.join(outside, 'keep'), 'utf8'), 'a backup');
    assert.equal(await fs.readFile(path.join(moved, 'mine'), 'utf8'), 'mine');
    assert.equal(existsSync(paths.root), false);
  });

  test('says what is left when something is held, and finishes later', async (t) => {
    const { paths } = await full(t);
    await assert.rejects(deleteHosting(paths, { remove: holding('postgres') }), { code: 'removal_unfinished' });
    assert.equal(await removalUnfinished(paths), true);
    assert.deepEqual(await leftOfRemoval(paths), ['program']);
    assert.deepEqual(await inRoot(paths), ['postgres', 'remove.json']);
    await finishRemoval(paths);
    assert.equal(existsSync(paths.root), false);
  });

  test('tells the hosted data from what was set aside', async (t) => {
    const { paths } = await full(t);
    const keep: Remove = async (file) => {
      if (/^instance($|\.kept)/.test(path.basename(file))) throw Object.assign(new Error(), { code: 'EBUSY' });
      await real(file);
    };
    await assert.rejects(deleteHosting(paths, { remove: keep }), { code: 'removal_unfinished' });
    assert.deepEqual(await leftOfRemoval(paths), ['data', 'set_aside']);
  });

  test('removes the record of a restore first, so that no switch is carried out afterwards', async (t) => {
    const { paths } = await full(t);
    await fs.writeFile(path.join(paths.root, 'restore.json'), '{}');
    const order: string[] = [];
    await deleteHosting(paths, { remove: async (file) => (order.push(path.basename(file)), real(file)) });
    assert.equal(order[0], 'restore.json');
    assert.equal(order.at(-1), 'remove.json');
  });

  test('says nothing is left where nothing was being removed', async (t) => {
    const { paths } = await hosting(t);
    assert.equal(await removalUnfinished(paths), false);
    assert.deepEqual(await leftOfRemoval(paths), []);
  });
});
