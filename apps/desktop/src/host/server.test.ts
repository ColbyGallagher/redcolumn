import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { FakeClock } from '../../test/fake-clock';
import { makeTempDir, removeTempDir } from '../safe';
import { runAdminTask, serverEnv, serverLogWriter, startServerProcess, type Launch, type ServerChild } from './server';

class Child extends EventEmitter implements ServerChild {
  pid = 1;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  sent: { type: string }[] = [];
  killed: string[] = [];
  send(message: object) {
    this.sent.push(message as { type: string });
  }
  kill(signal = 'SIGTERM') {
    this.killed.push(signal);
    this.exit();
  }
  exit() {
    this.emit('exit', 0);
    this.emit('close', 0);
  }
}

function setup() {
  const child = new Child();
  const clock = new FakeClock();
  const launched: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; ipc: boolean }[] = [];
  const launch: Launch = (file, args, options) => (launched.push({ file, args, ...options }), child);
  const options = { node: 'node', script: 'hosted.mjs', pgBinDir: path.resolve('pg', 'bin'), clock, launch, env: {} };
  return { child, clock, launched, options };
}

const start = (s: ReturnType<typeof setup>) => startServerProcess({ ...s.options, settings: { PORT: '47321' }, tls: { key: 'k', cert: 'c' } });

describe('the server process', () => {
  test('gets its settings as the first message, and the PostgreSQL folder first on one PATH', () => {
    const s = setup();
    s.options.env = { Path: 'C:\\elsewhere', NODE_OPTIONS: '--inspect', PGHOST: 'x', TEMP: 't' };
    start(s);
    const [launched] = s.launched;
    assert.equal(launched!.cwd, s.options.pgBinDir);
    assert.equal(launched!.ipc, true);
    assert.deepEqual(launched!.args, ['hosted.mjs']);
    assert.deepEqual(Object.keys(launched!.env).filter((k) => /^(path|node_|pg)/i.test(k)), ['PATH']);
    assert.ok(launched!.env.PATH!.startsWith(`${s.options.pgBinDir}${path.delimiter}`));
    assert.deepEqual(s.child.sent, [{ type: 'start', env: { PORT: '47321' }, tls: { key: 'k', cert: 'c' } }]);
    assert.deepEqual(serverEnv({}, s.options.pgBinDir).PATH!.split(path.delimiter)[0], s.options.pgBinDir);
  });

  test('says who it is in the start message, and again when told', () => {
    const s = setup();
    const identity = { id: 'h'.repeat(43), name: 'Studio PC', addresses: ['studio-pc:47321'] };
    const server = startServerProcess({ ...s.options, settings: {}, tls: { key: 'k', cert: 'c' }, identity });
    server.setIdentity({ ...identity, addresses: ['10.0.0.7:47321'] });
    assert.deepEqual(s.child.sent, [
      { type: 'start', env: {}, tls: { key: 'k', cert: 'c' }, identity },
      { type: 'identity', ...identity, addresses: ['10.0.0.7:47321'] },
    ]);
  });

  test('is ready, then stops by itself', async () => {
    const s = setup();
    const server = start(s);
    s.child.emit('message', { type: 'ready', port: 1 });
    assert.equal(await server.ready, true);
    const stopped = server.stop();
    s.child.emit('message', { type: 'stopped' });
    s.child.exit();
    await stopped;
    assert.deepEqual(await server.ended, { kind: 'stopped' });
    assert.deepEqual(s.child.killed, []);
  });

  test('is ended when it does not stop in 15 seconds', async () => {
    const s = setup();
    const server = start(s);
    const stopped = server.stop();
    await s.clock.advance(14_999);
    assert.deepEqual(s.child.killed, []);
    await s.clock.advance(1);
    await stopped;
    assert.deepEqual(s.child.killed, ['SIGKILL']);
    assert.equal(await server.ready, false);
  });

  test('reports a failure, and is ended if it stays', async () => {
    const s = setup();
    const server = start(s);
    s.child.emit('message', { type: 'failed', code: 'database_sign_in_refused', message: 'no' });
    await s.clock.advance(10_000);
    assert.deepEqual(await server.ended, { kind: 'failed', code: 'database_sign_in_refused' });
    assert.deepEqual(s.child.killed, ['SIGKILL']);
  });

  test('tells a pending migration, an unknown code and a silent exit apart', async () => {
    for (const [message, expected] of [
      [{ type: 'migrations-pending', count: 2 }, { kind: 'migrations-pending', count: 2 }],
      [{ type: 'failed', code: 'surprise' }, { kind: 'failed', code: 'unknown' }],
      [{ type: 'other' }, { kind: 'exited' }],
    ] as const) {
      const s = setup();
      const server = start(s);
      s.child.emit('message', message);
      s.child.exit();
      assert.deepEqual(await server.ended, expected);
    }
  });

  test('answers a status request, or nothing from a busy or gone server', async () => {
    const s = setup();
    const server = start(s);
    const first = server.status();
    s.child.emit('message', { type: 'status', people: 3, connections: 5 });
    assert.deepEqual(await first, { people: 3, connections: 5 });
    const second = server.status();
    await s.clock.advance(5000);
    assert.equal(await second, null);
    s.child.exit();
    assert.equal(await server.status(), null);
  });
});

describe('an admin task', () => {
  const request = { task: 'migrationStatus', databaseUrl: 'postgres://u:secret@127.0.0.1:1/d' } as const;

  test('sends the request on stdin only and reads the result line', async () => {
    const s = setup();
    let input = '';
    s.child.stdin.on('data', (chunk) => (input += chunk));
    const done = runAdminTask({ ...s.options, request, timeoutMs: 1000 });
    s.child.stdout.write('{"ok":true,"state":"current"}\n');
    await s.clock.settle();
    s.child.exit();
    assert.deepEqual(await done, { ok: true, state: 'current' });
    assert.deepEqual(JSON.parse(input), request);
    assert.ok(!JSON.stringify(s.launched).includes('secret'));
  });

  test('is ended at its time limit and when called off', async () => {
    const late = setup();
    const done = runAdminTask({ ...late.options, request, timeoutMs: 1000 });
    await late.clock.advance(1000);
    assert.deepEqual(await done, { ok: false, error: { code: 'admin_timeout' } });

    const s = setup();
    const abort = new AbortController();
    const off = runAdminTask({ ...s.options, request, timeoutMs: 1000, signal: abort.signal });
    abort.abort();
    assert.deepEqual(await off, { ok: false, error: { code: 'cancelled' } });
    assert.deepEqual(s.child.killed, ['SIGKILL']);
  });

  test('without a result has failed', async () => {
    const s = setup();
    const done = runAdminTask({ ...s.options, request, timeoutMs: 1000 });
    s.child.exit();
    assert.deepEqual(await done, { ok: false, error: { code: 'admin_failed' } });
  });
});

test('the server log is kept and rotated', async () => {
  const dir = makeTempDir('redcolumn-log-');
  try {
    const file = path.join(dir, 'logs', 'server.log');
    const write = serverLogWriter(file, 4);
    write(Buffer.from('first\n'));
    write(Buffer.from('second\n'));
    const text = () => fs.readFile(file, 'utf8').catch(() => '');
    while ((await text()) !== 'second\n') await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(await fs.readFile(`${file}.1`, 'utf8'), 'first\n');
  } finally {
    removeTempDir(dir);
  }
});

test('a status request names this computer’s own user, so that only others are counted', async () => {
  const s = setup();
  let user: string | null = null;
  const server = startServerProcess({ ...s.options, settings: {}, tls: { key: 'k', cert: 'c' }, ownUser: () => user });
  void server.status();
  user = 'u1';
  void server.status();
  assert.deepEqual(s.child.sent.slice(1), [{ type: 'status' }, { type: 'status', except: 'u1' }]);
});

test('quick changes back and forth are each settled by their own answer', async () => {
  const s = setup();
  const server = startServerProcess({ ...s.options, settings: {}, tls: { key: 'k', cert: 'c' } });
  const settled: string[] = [];
  const change = (name: string, value: 'everyone' | 'admins') => void server.setProjectCreation(value).then((taken) => settled.push(`${name} ${taken}`));
  const says = async (value: string) => {
    s.child.emit('message', { type: 'project-creation', value });
    await s.clock.settle();
  };
  change('first', 'everyone');
  change('second', 'admins');
  change('third', 'everyone');
  await says('everyone');
  assert.deepEqual(settled, ['first true']);
  await says('admins');
  await says('everyone');
  assert.deepEqual(settled, ['first true', 'second true', 'third true']);

  // A late answer belongs to the change that gave up, not to the next one of the same value.
  settled.length = 0;
  change('slow', 'everyone');
  await s.clock.settle();
  await s.clock.advance(5000);
  change('next', 'everyone');
  await says('everyone');
  assert.deepEqual(settled, ['slow false']);
  await says('everyone');
  assert.deepEqual(settled, ['slow false', 'next true']);
});

test('who may create projects goes in the start message, and a change is answered by the server', async () => {
  const s = setup();
  const server = startServerProcess({ ...s.options, settings: {}, tls: { key: 'k', cert: 'c' }, projectCreation: 'admins' });
  assert.deepEqual(s.child.sent, [{ type: 'start', env: {}, tls: { key: 'k', cert: 'c' }, projectCreation: 'admins' }]);

  const taken = server.setProjectCreation('everyone');
  assert.deepEqual(s.child.sent.at(-1), { type: 'project-creation', value: 'everyone' });
  // An answer about another value is not an answer to this.
  s.child.emit('message', { type: 'project-creation', value: 'admins' });
  s.child.emit('message', { type: 'project-creation', value: 'everyone' });
  assert.equal(await taken, true);

  const silent = server.setProjectCreation('admins');
  await s.clock.settle();
  await s.clock.advance(5000);
  assert.equal(await silent, false);

  const gone = server.setProjectCreation('admins');
  s.child.exit();
  assert.equal(await gone, false);
  assert.equal(await server.setProjectCreation('admins'), false);
});
