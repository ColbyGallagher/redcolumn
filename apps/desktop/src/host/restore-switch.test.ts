// Switching a restored workspace in, with plain folders in place of real ones: what is on disk after a
// step fails or the app ends there.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import { hostPaths, pathsOf, type HostPaths } from './config';
import {
  chooseRestore, deleteSetAside, finishRestore, listSetAside, newRecord, putBack, readRecord, restoreChoices, restoreUnfinished, switchWorkspaces, undoSwitch,
  writeRecord, type RestoreRecord, type SwitchOptions,
} from './restore-switch';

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

describe('a finished switch', () => {
  test('flushes a file of the new workspace before the record goes', async (t) => {
    const { paths, record } = await ready(t);
    const flushed: string[] = [];
    await switchWorkspaces(paths, record, {
      stopStaging,
      flush: async (file) => {
        assert.notEqual(await readRecord(paths), null);
        flushed.push(file);
      },
    });
    assert.deepEqual(flushed, [paths.hostJson]);
    assert.equal(await readRecord(paths), null);
  });
});

describe('a restore record that cannot be read', () => {
  const spoil = (paths: HostPaths) => fs.writeFile(path.join(paths.root, 'restore.json'), '{"version":9');
  const kept = async (paths: HostPaths) => (await fs.readdir(paths.root)).filter((name) => name.startsWith('restore.json.unread-')).length;

  test('with the live and the new workspace whole, moves nothing until the person chooses', async (t) => {
    const { paths, record, staging } = await ready(t);
    await spoil(paths);
    assert.equal(await finishRestore(paths, { stopStaging }), 'choose');
    assert.equal(await restoreUnfinished(paths), true);
    assert.equal(await holds(paths), 'old');
    assert.equal(await holds(staging), 'new');
    const choices = await restoreChoices(paths);
    assert.deepEqual(choices.map(({ id, kind, label }) => ({ id, kind, label })), [
      { id: 'instance', kind: 'current', label: 'old' },
      { id: record.staging, kind: 'restored', label: 'new' },
    ]);
  });

  for (const [chosen, expected] of [['current', 'old'], ['restored', 'new']] as const) {
    test(`hosts the ${chosen} one once chosen, and keeps the other`, async (t) => {
      const { paths, record } = await ready(t);
      await spoil(paths);
      await chooseRestore(paths, chosen === 'current' ? 'instance' : record.staging, { stopStaging });
      assert.equal(await holds(paths), expected);
      assert.equal(await restoreUnfinished(paths), false);
      assert.equal(await kept(paths), 1);
      const others = await listSetAside(paths);
      assert.deepEqual(others.map((w) => w.label), [chosen === 'current' ? 'new' : 'old']);
    });
  }

  test('a choice cut off after the record is put aside can be made again', async (t) => {
    const { paths, record, aside } = await ready(t);
    // Between the two moves: nothing is live, so without a record this looks like a computer never set up.
    await fs.rename(paths.instance, aside.instance);
    await spoil(paths);
    const { rename } = fs;
    const cut = t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (path.basename(to) === 'restore.json') throw fault();
      await rename(from, to);
    });
    await assert.rejects(chooseRestore(paths, record.aside, { stopStaging }), { code: 'files_failed' });
    cut.mock.restore();
    assert.equal(await restoreUnfinished(paths), true);
    assert.equal(await finishRestore(paths, { stopStaging }), 'choose');
    await chooseRestore(paths, record.aside, { stopStaging });
    assert.equal(await holds(paths), 'old');
  });

  test('between the two moves, offers the new one and the one set aside', async (t) => {
    const { paths, record, aside } = await ready(t);
    await fs.rename(paths.instance, aside.instance);
    await spoil(paths);
    assert.equal(await finishRestore(paths, { stopStaging }), 'choose');
    assert.deepEqual((await restoreChoices(paths)).map((c) => c.kind), ['restored', 'previous']);
    await chooseRestore(paths, record.aside, { stopStaging });
    assert.equal(await holds(paths), 'old');
  });

  test('is put by when only the live workspace is whole', async (t) => {
    const { paths, staging } = await ready(t);
    await fs.rm(staging.hostJson);
    await spoil(paths);
    assert.equal(await finishRestore(paths, { stopStaging }), 'discarded');
    assert.equal(await holds(paths), 'old');
    assert.equal(await readRecord(paths), null);
    assert.equal(await kept(paths), 1);
    assert.equal((await names(paths)).length, 2);
  });

  test('moves the only whole workspace into place', async (t) => {
    const { paths } = await ready(t);
    await fs.rm(paths.instance, { recursive: true });
    await spoil(paths);
    assert.equal(await finishRestore(paths, { stopStaging }), 'switched');
    assert.equal(await holds(paths), 'new');
  });
});

describe('workspaces set aside', () => {
  async function switched(t: TestContext) {
    const h = await ready(t);
    await switchWorkspaces(h.paths, h.record, { stopStaging });
    return h;
  }

  test('are listed with their name, date and size', async (t) => {
    const { paths, record } = await switched(t);
    const [only, ...more] = await listSetAside(paths);
    assert.deepEqual(more, []);
    // host.json is {"displayName":"old"}, 21 bytes; the two files hold "old".
    assert.deepEqual({ ...only, date: null }, { id: record.aside, label: 'old', date: null, bytes: 27, whole: true });
    const stamp = /-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-/.exec(record.aside)!;
    assert.equal(only!.date, `${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}.000Z`);
  });

  test('can be put back, which sets the current one aside', async (t) => {
    const { paths, record } = await switched(t);
    await putBack(paths, record.aside, { stopStaging });
    assert.equal(await holds(paths), 'old');
    assert.deepEqual((await listSetAside(paths)).map((w) => w.label), ['new']);
    assert.equal(await readRecord(paths), null);
  });

  test('putting one back that is cut off between the moves is finished by the next start', async (t) => {
    const { paths, record } = await switched(t);
    let moves = 0;
    await new Promise<void>((resolve) => {
      void putBack(paths, record.aside, {
        stopStaging,
        rename: async (from, to) => {
          if (++moves === 2) return resolve(), never();
          await fs.rename(from, to);
        },
      });
    });
    await finishRestore(paths, { stopStaging });
    assert.equal(await holds(paths), 'old');
    assert.deepEqual((await listSetAside(paths)).map((w) => w.label), ['new']);
  });

  test('putting one back that fails leaves both as they were', async (t) => {
    const { paths, record, aside } = await switched(t);
    let moves = 0;
    await assert.rejects(
      putBack(paths, record.aside, {
        stopStaging,
        rename: async (from, to) => {
          if (++moves === 2) throw fault();
          await fs.rename(from, to);
        },
      }),
      { code: 'files_failed' },
    );
    assert.equal(await holds(paths), 'new');
    assert.equal(await holds(aside), 'old');
    assert.equal(await readRecord(paths), null);
  });

  test('are deleted only by name, and never the live one', async (t) => {
    const { paths, record } = await switched(t);
    for (const id of ['instance', '..', '', `${record.aside}/..`]) await assert.rejects(deleteSetAside(paths, id), { code: 'files_failed' });
    assert.equal(await holds(paths), 'new');
    await deleteSetAside(paths, record.aside);
    assert.deepEqual(await listSetAside(paths), []);
    assert.equal(await holds(paths), 'new');
  });

  test('a delete cut off part way leaves nothing listed, and the next start clears the rest away', async (t) => {
    const { paths, record } = await switched(t);
    const { rm } = fs;
    const cut = t.mock.method(fs, 'rm', async (target: string, options?: Parameters<typeof rm>[1]) => {
      if (!path.basename(target).startsWith('instance.')) return rm(target, options);
      // The files go first, and host.json and the database stay: it would still pass for whole.
      await rm(path.join(target, 'blobs'), { recursive: true });
      throw fault();
    });
    await assert.rejects(deleteSetAside(paths, record.aside), { code: 'files_failed' });
    cut.mock.restore();
    assert.deepEqual(await listSetAside(paths), []);
    await finishRestore(paths, { stopStaging });
    assert.deepEqual(await names(paths), ['instance']);
    assert.equal(await holds(paths), 'new');
  });

  test('are neither put back nor deleted while a restore record is there', async (t) => {
    const { paths, record, aside } = await switched(t);
    await writeRecord(paths, newRecord(new Date()));
    await assert.rejects(putBack(paths, record.aside, { stopStaging }), { code: 'files_failed' });
    await assert.rejects(deleteSetAside(paths, record.aside), { code: 'files_failed' });
    assert.equal(await holds(paths), 'new');
    assert.equal(await holds(aside), 'old');
  });

  test('a part of one cannot be put back', async (t) => {
    const { paths, record, aside } = await switched(t);
    await fs.rm(aside.hostJson);
    await assert.rejects(putBack(paths, record.aside, { stopStaging }), { code: 'files_failed' });
    assert.equal(await holds(paths), 'new');
  });
});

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
