// The controller with the real PostgreSQL programs and the bundled server. Windows only, and
// skipped unless REDCOLUMN_PG_BIN names a `bin` folder with the package's files in it, or
// REDCOLUMN_PG_ZIP names the package itself (scripts/package-postgres.mjs), which is then installed
// as a download would be:
//
//   REDCOLUMN_PG_ZIP=<folder>/host-postgres-17.12-1-win-x64.zip pnpm --filter @nb/desktop test
//
// The server is bundled from the workspace as scripts/build-host.mjs does. The app is a process of
// its own (test/host-app.ts), which is killed as a crash would.
import assert from 'node:assert/strict';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { testCipher } from '../../test/test-cipher';
import { windowsPowerShell } from '../osStore';
import { makeTempDir, removeTempDir } from '../safe';
import { hostPaths, readSecrets } from './config';
import type { HostState, SetUpInput } from './controller';

const run = promisify(execFile);
const { REDCOLUMN_PG_BIN: pgBin, REDCOLUMN_PG_ZIP: pgZip } = process.env;
const skip = process.platform !== 'win32' ? 'Windows only' : !pgBin && !pgZip && 'REDCOLUMN_PG_BIN and REDCOLUMN_PG_ZIP are not set';

const INPUT: SetUpInput = { displayName: 'Studio PC', name: 'Sam Example', email: 'sam@example.com', password: 'correct horse battery' };

interface App {
  child: ChildProcess;
  output: () => string;
  /** Sends a command and waits for its answer. */
  ask: (command: 'setUp' | 'start' | 'stop' | 'shutdown', input?: SetUpInput) => Promise<HostState>;
  /** Waits for a state the controller reports. */
  until: (wanted: (state: HostState) => boolean) => Promise<void>;
  kill: () => Promise<void>;
}

describe('the controller with the real programs', { skip, timeout: 900_000 }, () => {
  let root = '';
  let hostDir = '';
  const apps: App[] = [];
  let env: NodeJS.ProcessEnv = {};

  before(async () => {
    root = makeTempDir('redcolumn-host-');
    hostDir = path.join(root, 'bundle');
    const desktop = path.resolve(import.meta.dirname, '../..');
    await run(process.execPath, [path.join(desktop, 'scripts', 'build-host.mjs'), `--out=${hostDir}`]);
    env = { ...process.env, RC_ROOT: root, RC_HOST_DIR: hostDir };
    if (pgZip) env.RC_PG_ZIP = pgZip;
    else {
      // A copy of its own, so that every process from it can be told by its path.
      const build = hostPaths(root).postgresBuild('17.12-1');
      await fs.cp(path.dirname(pgBin!), build, { recursive: true });
      env.RC_PG_BIN = path.join(build, 'bin');
    }
  });

  after(async () => {
    for (const app of apps) app.child.kill('SIGKILL');
    // Anything a failed test left, found by this run's own folder.
    for (const pid of await processes()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        removeTempDir(root);
        break;
      } catch (err) {
        if (attempt > 40) throw err;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  });

  /** Every process whose program or command line is in this run's folder. */
  async function processes(): Promise<number[]> {
    const script =
      'Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ("$($_.ExecutablePath) $($_.CommandLine)").Replace("/","\\").ToLower().Contains($env:RC_FIND) } | ForEach-Object { $_.ProcessId }';
    const { stdout } = await run(windowsPowerShell(process.env), ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, RC_FIND: path.basename(root).toLowerCase() },
    });
    return stdout.split(/\s+/).filter(Boolean).map(Number);
  }

  async function noProcessesLeft() {
    let left: number[] = [];
    for (let attempt = 0; attempt < 20; attempt++) {
      left = await processes();
      if (!left.length) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.deepEqual(left, [], 'processes are left running');
  }

  function openApp(extra: NodeJS.ProcessEnv = {}): App {
    const desktop = path.resolve(import.meta.dirname, '../..');
    const child = fork(path.join(desktop, 'test', 'host-app.ts'), [], {
      cwd: desktop,
      env: { ...env, ...extra },
      execArgv: ['--experimental-strip-types', '--import', './test/resolve-ts.mjs'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    const listeners = new Set<(message: { done?: string; result?: HostState; error?: string; state?: HostState }) => void>();
    child.on('message', (message) => listeners.forEach((listener) => listener(message as object)));
    const wait = <T>(pick: (message: { done?: string; result?: HostState; error?: string; state?: HostState }) => T | undefined) =>
      new Promise<T>((resolve, reject) => {
        const exited = () => reject(new Error(`the app ended:\n${output}`));
        child.once('exit', exited);
        listeners.add(function listener(message) {
          const found = pick(message);
          if (found === undefined) return;
          listeners.delete(listener);
          child.off('exit', exited);
          resolve(found);
        });
      });
    const app: App = {
      child,
      output: () => output,
      async ask(command, input) {
        const answer = wait((m) => (m.done === command ? m : undefined));
        child.send({ command, input });
        const { result, error } = await answer;
        assert.equal(error, undefined, output);
        return result!;
      },
      until: (wanted) => wait((m) => (m.state && wanted(m.state) ? true : undefined)).then(() => undefined),
      async kill() {
        const gone = once(child, 'exit');
        child.kill('SIGKILL');
        await gone;
      },
    };
    apps.push(app);
    return app;
  }

  async function request(port: number, method: string, url: string, body?: object, cookie?: string) {
    // The one the server was given (test/host-app.ts).
    const ca = await fs.readFile(path.join(root, 'certificate.pem'), 'utf8');
    return new Promise<{ status: number; body: Record<string, unknown>; cookie: string }>((resolve, reject) => {
      const text = body && JSON.stringify(body);
      const sent = https.request(
        { host: '127.0.0.1', port, method, path: url, ca, headers: { ...(text && { 'content-type': 'application/json' }), ...(cookie && { cookie }) } },
        (response) => {
          let data = '';
          response.on('data', (chunk) => (data += chunk));
          response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(data || '{}'), cookie: String(response.headers['set-cookie']?.[0] ?? '').split(';')[0]! }));
        },
      );
      sent.on('error', reject);
      sent.end(text);
    });
  }

  async function signIn(port: number) {
    const answer = await request(port, 'POST', '/auth/login', { email: INPUT.email, password: INPUT.password });
    assert.equal(answer.status, 200);
    return answer.cookie;
  }

  const listening = (port: number) =>
    new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => (socket.destroy(), resolve(true)));
      socket.on('error', () => resolve(false));
    });

  test('recovers from the app being killed during setup and while running, and leaves nothing behind', async () => {
    const paths = hostPaths(root);
    // A setup with a mistyped address that failed after making the account.
    const mistyped = 'smaexample@example.com';
    const failing = openApp({ RC_NO_CONFIG: '1' });
    assert.equal((await failing.ask('setUp', { ...INPUT, email: mistyped })).phase, 'failed', failing.output());
    await failing.kill();
    await noProcessesLeft();

    // Killed with the database made and running, and no host.json.
    const first = openApp();
    const atAccount = first.until((s) => s.phase === 'setting-up' && s.step === 'account');
    const setup = first.ask('setUp', INPUT).catch(() => undefined);
    await atAccount;
    await first.kill();
    await setup;
    await assert.rejects(fs.stat(paths.hostJson), { code: 'ENOENT' });

    const second = openApp();
    // The corrected address takes over the account.
    assert.equal((await second.ask('setUp', INPUT)).phase, 'stopped', second.output());
    await noProcessesLeftBut(second);
    const running = await second.ask('start');
    assert.equal(running.phase, 'running', second.output());
    const port = running.port!;
    // The search does find them, so finding none later means something.
    assert.ok((await processes()).length > 1);
    const cookie = await signIn(port);
    assert.equal((await request(port, 'POST', '/auth/login', { email: mistyped, password: INPUT.password })).status, 401);
    const made = await request(port, 'POST', '/api/projects', { name: 'Kestrel Road' }, cookie);
    assert.equal(made.status, 201);

    // The app is killed. Its server ends with it; PostgreSQL carries on.
    await second.kill();
    for (let attempt = 0; await listening(port); attempt++) {
      assert.ok(attempt < 100, 'the server outlived the app');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    assert.ok((await processes()).length > 0, 'PostgreSQL is left for the next start to take over');

    const third = openApp();
    const again = await third.ask('start');
    assert.equal(again.phase, 'running', third.output());
    assert.equal(again.port, port, 'the port in invite links stays');
    const { id } = made.body.project as { id: string };
    const list = await request(port, 'GET', `/api/projects/${id}`, undefined, await signIn(port));
    assert.equal(list.status, 200);
    assert.match(JSON.stringify(list.body), /Kestrel Road/);

    // PostgreSQL itself ends: the controller notices, restarts both and nothing is lost.
    const waiting = third.until((s) => s.phase === 'starting' && s.step === 'waiting');
    const back = waiting.then(() => third.until((s) => s.phase === 'running'));
    const postmaster = Number((await fs.readFile(path.join(paths.pgdata, 'postmaster.pid'), 'utf8')).split('\n')[0]);
    process.kill(postmaster, 'SIGKILL');
    await back;
    const kept = await request(port, 'GET', `/api/projects/${id}`, undefined, await signIn(port));
    assert.equal(kept.status, 200, third.output());

    assert.equal((await third.ask('stop')).phase, 'stopped', third.output());
    await third.kill();
    await noProcessesLeft();
    assert.equal(await listening(port), false);

    // No secret in any log, nor in what the app printed.
    const secrets = await readSecrets(paths, testCipher);
    let logs = apps.map((app) => app.output()).join('');
    for (const file of await fs.readdir(paths.logs)) logs += await fs.readFile(path.join(paths.logs, file), 'utf8');
    assert.match(logs, /Server listening/);
    for (const secret of [...Object.values(secrets), INPUT.password]) assert.ok(!logs.includes(secret), 'a secret was logged');
  });

  /** A host that is set up and not running, whether or not an earlier test made one. */
  async function setUpOnce(app: App) {
    if (await fs.stat(hostPaths(root).hostJson).then(() => false, () => true)) assert.equal((await app.ask('setUp', INPUT)).phase, 'stopped', app.output());
  }

  test('a finished host that lost host.json is not set up again', async () => {
    const paths = hostPaths(root);
    const app = openApp();
    await setUpOnce(app);
    await assert.rejects(fs.stat(paths.setupJson), { code: 'ENOENT' });
    const config = await fs.readFile(paths.hostJson);
    const secrets = await fs.readFile(paths.secrets);
    await fs.rm(paths.hostJson);
    try {
      for (const command of ['setUp', 'start', 'stop'] as const) {
        const state = await app.ask(command, INPUT);
        assert.equal(state.failure?.code, 'instance_exists', `${command}: ${app.output()}`);
      }
      await noProcessesLeftBut(app);
      assert.deepEqual(await fs.readFile(paths.secrets), secrets);
      await assert.rejects(fs.stat(paths.hostJson), { code: 'ENOENT' });
      await assert.rejects(fs.stat(paths.setupJson), { code: 'ENOENT' });
    } finally {
      await fs.writeFile(paths.hostJson, config);
      await app.kill();
    }
  });

  test('stops a PostgreSQL left behind although the package no longer passes its check', async () => {
    const paths = hostPaths(root);
    const first = openApp();
    await setUpOnce(first);
    assert.equal((await first.ask('start')).phase, 'running', first.output());
    await first.kill();
    assert.ok((await processes()).length > 0, 'PostgreSQL is left running');

    // A file that stopping does not need is no longer the size the package's list gives.
    const file = path.join(paths.postgresBuild('17.12-1'), 'share', 'postgresql.conf.sample');
    const original = await fs.readFile(file);
    if (pgZip) await fs.appendFile(file, ' ');
    try {
      const next = openApp({ RC_DAMAGED: '1' });
      assert.equal((await next.ask('stop')).phase, 'stopped', next.output());
      await noProcessesLeftBut(next);
      await next.kill();
    } finally {
      await fs.writeFile(file, original);
    }
    await noProcessesLeft();
  });

  test('secrets lost before setup finished put the database aside, never delete it', async () => {
    // A workspace of its own, inside this run's folder so that its processes are found too.
    const other = path.join(root, 'unfinished');
    const paths = hostPaths(other);
    if (!pgZip) await fs.cp(hostPaths(root).postgresBuild('17.12-1'), paths.postgresBuild('17.12-1'), { recursive: true });
    const extra = { RC_ROOT: other, ...(!pgZip && { RC_PG_BIN: path.join(paths.postgresBuild('17.12-1'), 'bin') }) };

    // Killed with the database made and PostgreSQL running, then the secrets go.
    const first = openApp(extra);
    const atAccount = first.until((s) => s.phase === 'setting-up' && s.step === 'account');
    const setup = first.ask('setUp', INPUT).catch(() => undefined);
    await atAccount;
    await first.kill();
    await setup;
    assert.ok((await processes()).length > 0, 'PostgreSQL is left running');
    await fs.rm(paths.secrets);

    const next = openApp(extra);
    assert.equal((await next.ask('setUp', INPUT)).phase, 'stopped', next.output());
    await noProcessesLeftBut(next);
    const aside = (await fs.readdir(paths.instance)).filter((name) => name.startsWith('pgdata.unopenable-'));
    assert.equal(aside.length, 1);
    await fs.stat(path.join(paths.instance, aside[0]!, 'PG_VERSION'));
    const running = await next.ask('start');
    assert.equal(running.phase, 'running', next.output());
    await signIn(running.port!);
    assert.equal((await next.ask('stop')).phase, 'stopped', next.output());
    await next.kill();
    await noProcessesLeft();
  });

  /** Only the app itself: setup leaves no server and no PostgreSQL. */
  async function noProcessesLeftBut(app: App) {
    const others = (await processes()).filter((pid) => pid !== app.child.pid);
    assert.deepEqual(others, []);
  }
});
