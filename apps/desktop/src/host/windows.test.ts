import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import { checkDataFolder, isInside, isNetworkPath } from './windows';

async function folder(t: TestContext): Promise<string> {
  const dir = await makeTempDir('rc-host-check-');
  t.after(() => removeTempDir(dir));
  return fs.realpath(dir);
}

test('an ordinary folder that does not exist yet is fine, with the free space of the drive', async (t) => {
  const dir = await folder(t);
  const root = path.join(dir, 'local', 'redcolumn-host');
  const asked: string[] = [];
  const result = await checkDataFolder(root, { env: {}, freeBytes: async (d) => (asked.push(d), 1234) });
  assert.deepEqual(result, { freeBytes: 1234, blocked: null });
  assert.deepEqual(asked, [dir]);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('a folder that OneDrive or Dropbox manages is refused', async (t) => {
  const dir = await folder(t);
  const synced = path.join(dir, 'Cloud');
  await fs.mkdir(synced);
  const root = path.join(synced, 'redcolumn-host');
  for (const name of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
    assert.equal((await checkDataFolder(root, { env: { [name]: synced } })).blocked, 'synced_folder', name);
  }
  const appData = path.join(dir, 'appdata');
  await fs.mkdir(path.join(appData, 'Dropbox'), { recursive: true });
  await fs.writeFile(path.join(appData, 'Dropbox', 'info.json'), JSON.stringify({ personal: { path: synced } }));
  assert.equal((await checkDataFolder(root, { env: { APPDATA: appData } })).blocked, 'synced_folder');
  assert.equal((await checkDataFolder(root, { env: { LOCALAPPDATA: appData } })).blocked, 'synced_folder');
  // A folder whose name only begins the same is another folder.
  assert.equal((await checkDataFolder(path.join(dir, 'Cloudless'), { env: { OneDrive: synced } })).blocked, null);
});

test('a data folder moved by a link is refused', async (t) => {
  const dir = await folder(t);
  const elsewhere = path.join(dir, 'elsewhere');
  await fs.mkdir(elsewhere);
  const root = path.join(dir, 'redcolumn-host');
  await fs.symlink(elsewhere, root, 'junction');
  assert.equal((await checkDataFolder(root, { env: {} })).blocked, 'linked_folder');
});

test('a folder that resolves to a network share is refused', async (t) => {
  const dir = await folder(t);
  const result = await checkDataFolder(path.join(dir, 'redcolumn-host'), { env: {}, realpath: async () => '\\\\server\\share\\me' });
  assert.equal(result.blocked, 'network_drive');
  assert.equal(isNetworkPath('C:\\Users'), false);
});

test('inside is by whole folder names, whatever the case', () => {
  assert.equal(isInside('C:\\A\\OneDrive\\x', 'c:\\a\\onedrive'), true);
  assert.equal(isInside('C:\\A\\OneDrive', 'C:\\A\\OneDrive\\'), true);
  assert.equal(isInside('C:\\A\\OneDrive2', 'C:\\A\\OneDrive'), false);
});

test('free space Windows will not tell is unknown, not zero', async (t) => {
  const dir = await folder(t);
  const result = await checkDataFolder(dir, {
    env: {},
    freeBytes: async () => {
      throw new Error('no');
    },
  });
  assert.equal(result.freeBytes, null);
});
