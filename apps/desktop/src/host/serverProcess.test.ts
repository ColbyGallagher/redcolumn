import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import { childEnv } from './postgres';
import { runProcess, type Run } from './run';
import { isServerProcess } from './serverProcess';

const STARTED = 1_800_000_000;
/** What Windows prints for a process created this many seconds after STARTED. */
const fileTime = (after: number) => `${BigInt(STARTED + after + 11_644_473_600) * 10_000_000n}\r\n`;

const answers = (stdout: string, code = 0) => {
  const calls: { file: string; args: string[] }[] = [];
  const run: Run = async (file, args) => (calls.push({ file, args }), { code, stdout, stderr: '' });
  return { calls, run };
};

test('on Windows, the process has to be created when the server says it started', async () => {
  const env = { SystemRoot: 'C:\\Windows' };
  const file = { pid: 4321, startedAt: STARTED, pgdata: 'x' };
  for (const [after, ours] of [[-3600, 'unknown'], [-61, 'unknown'], [-60, 'yes'], [0, 'yes'], [1, 'yes'], [2, 'no'], [3600, 'no']] as const) {
    const { run } = answers(fileTime(after));
    assert.equal(await isServerProcess(file, { run, env, platform: 'win32' }), ours, `created ${after} s after`);
  }
  const { run, calls } = answers(fileTime(0));
  await isServerProcess(file, { run, env, platform: 'win32' });
  assert.equal(calls[0]!.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(calls[0]!.args, ['-NoProfile', '-NonInteractive', '-Command', '$p = try { [Diagnostics.Process]::GetProcessById(4321) } catch { Get-Process -Id 4321 -ErrorAction Stop }; $p.StartTime.ToFileTimeUtc()']);
});

test('on Windows, what cannot be told is unknown', async () => {
  const env = {};
  const good = { pid: 1, startedAt: STARTED, pgdata: 'x' };
  for (const { run } of [answers(fileTime(0), 1), answers(''), answers('Access is denied')]) {
    assert.equal(await isServerProcess(good, { run, env, platform: 'win32' }), 'unknown');
  }
  const failing: Run = async () => {
    throw new Error('blocked by policy');
  };
  assert.equal(await isServerProcess(good, { run: failing, env, platform: 'win32' }), 'unknown');
  const { run, calls } = answers(fileTime(0));
  for (const file of [{ ...good, pid: 0 }, { ...good, pid: -5 }, { ...good, pid: Number.NaN }, { ...good, startedAt: Number.NaN }, { ...good, startedAt: 0 }]) {
    assert.equal(await isServerProcess(file, { run, env, platform: 'win32' }), 'unknown');
  }
  assert.equal(calls.length, 0);
});

test('on macOS, the process has to work in the data folder', async () => {
  const dir = makeTempDir('redcolumn-process-');
  try {
    const file = { pid: 7, startedAt: STARTED, pgdata: dir };
    const check = (stdout: string, code = 0) => isServerProcess(file, { run: answers(stdout, code).run, env: {}, platform: 'darwin' });
    assert.equal(await check(`p7\nfcwd\nn${dir}\n`), 'yes');
    assert.equal(await check(`p7\nfcwd\nn${path.dirname(dir)}\n`), 'no');
    assert.equal(await check(`p7\nfcwd\nn${dir}\n`, 1), 'unknown');
    assert.equal(await check(''), 'unknown');
    assert.equal(await check(`p7\nfcwd\nn${path.join(dir, 'gone')}\n`), 'unknown');
  } finally {
    removeTempDir(dir);
  }
});

test('tells a real process of its own from another', { skip: process.platform === 'darwin' && 'needs lsof' }, async () => {
  const dir = makeTempDir('redcolumn-process-');
  const data = path.join(dir, 'data');
  await fs.mkdir(data);
  const startedAt = Math.floor(Date.now() / 1000);
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("up"); setInterval(() => {}, 1000)'], { cwd: data, stdio: ['ignore', 'pipe', 'ignore'] });
  const ended = new Promise((resolve) => child.on('close', resolve));
  try {
    await new Promise((resolve) => child.stdout.once('data', resolve));
    const probe = { run: runProcess, env: childEnv(process.env) };
    assert.equal(await isServerProcess({ pid: child.pid!, startedAt, pgdata: data }, probe), 'yes');
    // Another data folder (Linux) or another time (Windows) than this process's.
    assert.equal(await isServerProcess({ pid: child.pid!, startedAt: startedAt - 3600, pgdata: dir }, probe), 'no');
  } finally {
    child.kill('SIGKILL');
    await ended;
    removeTempDir(dir);
  }
});
