import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import { childEnv } from './postgres';
import { runProcess } from './run';

test('running a program: output, no output, a time limit and a missing program', async () => {
  const env = childEnv(process.env);
  const options = { env, timeoutMs: 30_000 };
  assert.equal((await runProcess(process.execPath, ['-e', 'console.log("out")'], options)).stdout.trim(), 'out');
  assert.deepEqual(await runProcess(process.execPath, ['-e', 'console.log("out")'], { ...options, ignoreOutput: true }), { code: 0, stdout: '', stderr: '' });
  assert.equal((await runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, timeoutMs: 200 })).code, null);
  await assert.rejects(runProcess(path.resolve('no-such-program'), [], options), { code: 'postgres_missing' });
});

// Some failures, such as a damaged program on Windows, are thrown by spawn itself.
test('what spawn throws at once gives the same error', async () => {
  const options = { env: childEnv(process.env), timeoutMs: 30_000 };
  // An argument no program can be given: thrown on every system.
  await assert.rejects(runProcess(process.execPath, ['a\0b'], options), { code: 'postgres_missing' });
});

// Elsewhere the system hands such a file to the shell, which ends with 127.
test('a damaged program gives the same error', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const dir = makeTempDir('redcolumn-run-');
  try {
    const file = path.join(dir, 'postgres.exe');
    await fs.writeFile(file, Buffer.alloc(512, 7));
    await assert.rejects(runProcess(file, ['--version'], { env: childEnv(process.env), timeoutMs: 30_000 }), { code: 'postgres_missing' });
  } finally {
    removeTempDir(dir);
  }
});

// The runner is its own module, so that what runs a program need not import what sets up the database.
test('the host modules do not import each other in a circle', async () => {
  const folder = path.join(process.cwd(), 'src', 'host');
  const names = (await fs.readdir(folder)).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'));
  const imports = new Map<string, string[]>();
  for (const name of names) {
    const text = await fs.readFile(path.join(folder, name), 'utf8');
    imports.set(name, [...text.matchAll(/from '\.\/(\w+)'/g)].map((found) => `${found[1]}.ts`));
  }
  const visit = (name: string, above: string[]) => {
    assert.ok(!above.includes(name), [...above, name].join(' > '));
    for (const next of imports.get(name) ?? []) visit(next, [...above, name]);
  };
  for (const name of names) visit(name, []);
});
