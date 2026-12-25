// Switching a restored workspace in, with plain folders in place of real ones: what is on disk after a
// step fails or the app ends there.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import { hostPaths, pathsOf, type HostPaths } from './config';
import { finishRestore, newRecord, readRecord, switchWorkspaces, undoSwitch, writeRecord, type RestoreRecord, type SwitchOptions } from './restore-switch';

const never = () => new Promise<never>(() => {});
const fault = () => Object.assign(new Error(), { code: 'EIO' });
const stopStaging = async () => {};

/** A workspace in `dir`, told apart by `name`. */
async function workspace(paths: HostPaths, name: string) {
  await fs.mkdir(paths.pgdata, { recursive: true });
  await fs.mkdir(path.join(paths.blobs, 'projects'), { recursive: true });
  await fs.writeFile(paths.hostJson, JSON.stringify({ displayName: name }));
  await fs.writeFile(path.join(paths.pgdata, 'PG_VERSION'), name);
  await fs.writeFile(path.join(paths.blobs, 'projects', 'plan'), name);
}

/** Which whole workspace `paths` holds; `null` for none, and `wrecked` for part of one. */
async function holds(paths: HostPaths): Promise<string | null> {
  if (!(await fs.stat(paths.instance).then(() => true, () => false))) return null;
  try {
    const name = (JSON.parse(await fs.readFile(paths.hostJson, 'utf8')) as { displayName: string }).displayName;
    for (const file of [path.join(paths.pgdata, 'PG_VERSION'), path.join(paths.blobs, 'projects', 'plan')]) {
      if ((await fs.readFile(file, 'utf8')) !== name) return 'wrecked';
    }
    return name;
  } catch {
    return 'wrecked';
  }
}

/** `old` live, `new` built beside it, and the switch written down. */
async function ready(t: TestContext) {
  const root = makeTempDir('redcolumn-switch-test-');
  t.after(() => removeTempDir(root));
  const paths = hostPaths(root);
  const record: RestoreRecord = { ...newRecord(new Date()), phase: 'switching' };
  const staging = pathsOf(paths.root, record.staging);
  const aside = pathsOf(paths.root, record.aside);
  await workspace(paths, 'old');
  await workspace(staging, 'new');
  await writeRecord(paths, record);
  return { paths, record, staging, aside };
}

/** Renames, except into place of the new workspace. */
const newStaysPut: SwitchOptions['rename'] = async (from, to) => {
  if (path.basename(from).startsWith('instance.restoring-')) throw fault();
  await fs.rename(from, to);
};
const firstFails: SwitchOptions['rename'] = async () => {
  throw fault();
};

const names = async (paths: HostPaths) => (await fs.readdir(paths.root)).filter((name) => name.startsWith('instance')).sort();

describe('undoing a switch that failed', () => {
  for (const [which, rename] of [['second', newStaysPut], ['first', firstFails]] as const) {
    test(`after the ${which} move failed puts the old one back and clears the new one away`, async (t) => {
      const { paths, record, staging } = await ready(t);
      await assert.rejects(switchWorkspaces(paths, record, { stopStaging, rename }), { code: 'files_failed' });
      assert.equal(await undoSwitch(paths, record, { stopStaging }), true);
      assert.equal(await holds(paths), 'old');
      assert.equal(await holds(staging), null);
      assert.equal(await readRecord(paths), null);
    });

    test(`after the ${which} move failed, a delete that fails part way is not switched in by the next start`, async (t) => {
      const { paths, record, staging } = await ready(t);
      await assert.rejects(switchWorkspaces(paths, record, { stopStaging, rename }), { code: 'files_failed' });
      const partWay = async () => {
        await fs.rm(staging.pgdata, { recursive: true });
        throw fault();
      };
      await undoSwitch(paths, record, { stopStaging: partWay });
      assert.equal(await holds(paths), 'old');
      await finishRestore(paths, { stopStaging });
      assert.equal(await holds(paths), 'old');
      assert.equal(await holds(staging), null);
    });
  }

  test('ended between moving the old one back and writing that down, the next start finishes the switch', async (t) => {
    const { paths, record, aside } = await ready(t);
    await assert.rejects(switchWorkspaces(paths, record, { stopStaging, rename: newStaysPut }), { code: 'files_failed' });
    await new Promise<void>((resolve) => {
      void undoSwitch(paths, record, {
        stopStaging,
        rename: async (from, to) => {
          await fs.rename(from, to);
          resolve();
          await never();
        },
      });
    });
    await finishRestore(paths, { stopStaging });
    assert.equal(await holds(paths), 'new');
    assert.equal(await holds(aside), 'old');
  });

  test('deletes nothing when it cannot write that down', async (t) => {
    const { paths, record, staging } = await ready(t);
    await assert.rejects(switchWorkspaces(paths, record, { stopStaging, rename: newStaysPut }), { code: 'files_failed' });
    const file = path.join(paths.root, 'restore.json');
    const done = await undoSwitch(paths, record, {
      stopStaging,
      rename: async (from, to) => {
        await fs.rename(from, to);
        // Nothing can be written over a folder.
        await fs.rm(file);
        await fs.mkdir(path.join(file, 'in the way'), { recursive: true });
      },
    });
    assert.equal(done, false);
    assert.equal(await holds(paths), 'old');
    assert.equal(await holds(staging), 'new');
  });
});
