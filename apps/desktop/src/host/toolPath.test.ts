import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import { shortNameCommand, toolPath, windowsShortName } from './toolPath';

const never = async (): Promise<string> => assert.fail('no short name is needed');

async function within(fn: (dir: string) => Promise<void>) {
  const dir = makeTempDir('redcolumn-toolpath-');
  try {
    await fn(dir);
  } finally {
    removeTempDir(dir);
  }
}

test('an ASCII path is used as it is, and any path outside Windows', async () => {
  const plain = path.resolve('R&D ^ 100% (1)', 'pgdata');
  assert.equal(await toolPath(plain, { platform: 'win32', shortName: never }), plain);
  const other = path.resolve('Zoë');
  assert.equal(await toolPath(other, { platform: 'linux', shortName: never }), other);
});

test('uses the short name of the part that exists', () =>
  within(async (dir) => {
    const real = path.join(dir, 'Zoë');
    await fs.mkdir(real);
    // Stands in for the 8.3 name: another, ASCII, way to the same folder.
    const short = path.join(dir, 'ZO~1');
    await fs.symlink(real, short, 'junction');
    const asked: string[] = [];
    const shortName = async (folder: string) => (asked.push(folder), short);
    assert.equal(await toolPath(path.join(real, 'not', 'yet'), { platform: 'win32', shortName }), path.join(short, 'not', 'yet'));
    assert.deepEqual(asked, [real]);
  }));

test('refuses when there is no short name, or it is not this folder', () =>
  within(async (dir) => {
    const real = path.join(dir, '東京');
    const elsewhere = path.join(dir, 'other');
    await fs.mkdir(real);
    await fs.mkdir(elsewhere);
    for (const shortName of [
      async (folder: string) => folder,
      async () => elsewhere,
      async () => path.join(dir, 'missing'),
    ]) {
      await assert.rejects(toolPath(path.join(real, 'x'), { platform: 'win32', shortName }), { code: 'unsupported_path' });
    }
    assert.deepEqual(await fs.readdir(real), []);
  }));

test('tells a failure of cmd.exe from a path that cannot be used', () =>
  within(async (dir) => {
    const real = path.join(dir, '東京');
    await fs.mkdir(real);
    const shortName = async (): Promise<string> => {
      throw new Error('cmd is blocked');
    };
    await assert.rejects(toolPath(real, { platform: 'win32', shortName }), { code: 'path_check_failed' });
  }));

test('cmd.exe is Windows own, runs no AutoRun, expands no !NAME!, and gets only what it needs', () => {
  const env = { SystemRoot: 'D:\\Win', ComSpec: 'D:\\planted\\cmd.exe', Path: 'D:\\planted', SECRET: 'x' };
  const command = shortNameCommand('D:\\a & b', env);
  assert.equal(command.file, 'D:\\Win\\System32\\cmd.exe');
  assert.deepEqual(command.env, { SystemRoot: 'D:\\Win', RC_FOLDER: 'D:\\a & b' });
  assert.match(command.args.join(' '), /^\/d \/u \/v:off \/s \/c /);
  assert.ok(!command.args.join(' ').includes('a & b'));
  // Not a plain folder: Windows' usual one.
  assert.equal(shortNameCommand('x', { SystemRoot: '..\\planted' }).file, 'C:\\Windows\\System32\\cmd.exe');
});

test('refuses a %NAME%, but not a single % in two folders', async () => {
  await assert.rejects(toolPath(path.resolve('%TEMP%', 'x')), { code: 'unsupported_path' });
  const two = path.resolve('100%', '50%');
  assert.equal(await toolPath(two), two);
});

test('asks Windows for the short name', { skip: process.platform !== 'win32' && 'Windows only' }, () =>
  within(async (dir) => {
    // With short names turned off for the drive, the long one comes back.
    const folder = path.join(dir, 'a long name & %PATH% ^ Zoë 東京');
    await fs.mkdir(folder);
    const short = await windowsShortName(folder);
    assert.equal((await fs.stat(short, { bigint: true })).ino, (await fs.stat(folder, { bigint: true })).ino);
  }));
