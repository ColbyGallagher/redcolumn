// With fake programs and a fake server on a real port (test/fakeDatabase.ts). postgres.integration.test.ts runs the real ones.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, mock, test } from 'node:test';
import { fakeServer, PASSWORD, type Behaviour } from '../../test/fakeDatabase';
import { makeTempDir, removeTempDir } from '../safe';
import { acquireInstanceLock, hostPaths, loadOrCreateSecrets, readHostConfig, writeHostConfig, type HostPaths, type SecretCipher } from './config';
import { childEnv, choosePort, Postgres, readDatabasePort, rotateLog, writeDatabasePort, type PostgresOptions } from './postgres';
import type { RunResult } from './run';

const exists = (file: string) => fs.stat(file).then(() => true, () => false);
const refuse = (code: string) => Object.assign(new Error(`${code}: C:\\Users\\Sam Example\\secret`), { code });

// ---- Fake programs ----

interface Call {
  name: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  ignoreOutput?: boolean;
  timeoutMs: number;
}

/** What `pg_ctl status` and postmaster.pid would show, one entry per look; the last one stays. */
type State = 'absent' | 'starting' | 'ready' | 'stopping';

/** postmaster.pid, with line 2 as PostgreSQL writes it. */
const pidFile = (pgdata: string, pid: number, startedAt: number, port: number, status: string) =>
  `${pid}\n${pgdata.replaceAll('\\', '/')}\n${startedAt}\n${port}\n\n127.0.0.1\n 1 2\n${status.padEnd(8)}\n`;

class Fake {
  calls: Call[] = [];
  databases: string[] = [];
  running = false;
  version = '17';
  /** Whether the process in postmaster.pid is the one that wrote it. */
  ours = true;
  /** Whether the process cannot be asked about, as with PowerShell blocked. */
  blocked = false;
  checks = 0;
  /** Lines 1 and 3 of the postmaster.pid that a server writes. */
  pid = 123;
  startedAt = 1000;
  stderr = `could not do it with ${PASSWORD}`;
  afterStart: State[] = ['ready'];
  private states: State[] = [];
  onStart = async () => {};
  stops: Record<string, { code: number; ends: boolean }> = { fast: { code: 0, ends: true }, immediate: { code: 0, ends: true } };
  initdb: (dir: string, passwordFile: string) => Promise<number> = async (dir) => {
    await fs.mkdir(path.join(dir, 'global'), { recursive: true });
    await fs.writeFile(path.join(dir, 'global', 'pg_control'), '');
    await fs.writeFile(path.join(dir, 'PG_VERSION'), '17\n');
    await fs.writeFile(path.join(dir, 'postgresql.conf'), '# defaults\n');
    await fs.writeFile(path.join(dir, 'pg_hba.conf'), 'host all all all trust\n');
    return 0;
  };
  readonly paths: HostPaths;
  port: number;

  constructor(paths: HostPaths, port: number) {
    this.paths = paths;
    this.port = port;
  }

  async writePidFile(status: string, port = this.port, folder = this.paths.pgdata) {
    await fs.writeFile(path.join(this.paths.pgdata, 'postmaster.pid'), pidFile(folder, this.pid, this.startedAt, port, status));
  }

  /** A server that was running already, and these looks at it. */
  show(...states: State[]) {
    this.states = states;
  }

  run = async (file: string, args: string[], options: { env: NodeJS.ProcessEnv; ignoreOutput?: boolean; timeoutMs: number }): Promise<RunResult> => {
    const name = path.basename(file, '.exe');
    this.calls.push({ name, args, env: options.env, ignoreOutput: options.ignoreOutput, timeoutMs: options.timeoutMs });
    const done = (code: number, stdout = '', stderr = ''): RunResult => ({ code, stdout, stderr });
    if (name === 'postgres') return done(0, `postgres (PostgreSQL) ${this.version}.12\n`);
    if (name === 'initdb') {
      const passwordFile = args.find((a) => a.startsWith('--pwfile='))!.slice(9);
      return done(await this.initdb(args[1]!, passwordFile), '', this.stderr);
    }
    const command = args[0];
    if (command === 'start') {
      await this.onStart();
      this.states = [...this.afterStart];
      return done(1); // never used: see postgres.ts
    }
    if (command === 'status') {
      const state = this.states.length > 1 ? this.states.shift()! : this.states[0];
      if (state) this.running = state !== 'absent';
      if (state && state !== 'absent') await this.writePidFile(state);
      // Without a postmaster.pid, the real pg_ctl sees no server.
      if (this.running && !(await exists(path.join(this.paths.pgdata, 'postmaster.pid')))) await this.writePidFile('ready');
      return done(this.running ? 0 : 3);
    }
    const stop = this.stops[args[2]!]!;
    if (stop.ends) [this.running, this.states] = [false, []];
    return done(stop.code);
  };

  did(command: string) {
    return this.calls.filter((c) => c.name === 'pg_ctl' && c.args[0] === command);
  }
}

interface Kit {
  paths: HostPaths;
  port: number;
  fake: Fake;
  postgres: Postgres;
  waits: number[];
}

async function within(fn: (kit: Kit) => Promise<void>, options: Partial<PostgresOptions> = {}) {
  const dir = makeTempDir('redcolumn-pgfake-');
  try {
    const paths = hostPaths(dir);
    const port = await choosePort();
    const fake = new Fake(paths, port);
    const waits: number[] = [];
    const postgres = new Postgres({
      binDir: path.join(dir, 'bin'),
      paths,
      password: PASSWORD,
      port,
      run: fake.run,
      sleep: async (ms) => void waits.push(ms),
      isServerProcess: async () => (fake.checks++, fake.blocked ? 'unknown' : fake.ours ? 'yes' : 'no'),
      env: { SystemRoot: 'C:\\Windows', PGPASSWORD: 'leak', PgHost: 'elsewhere', DATABASE_URL: 'leak' },
      ...options,
    });
    await fn({ paths, port, fake, postgres, waits });
  } finally {
    removeTempDir(dir);
  }
}

async function served(kit: Kit, behaviour: Behaviour, fn: (server: Awaited<ReturnType<typeof fakeServer>>) => Promise<void>) {
  const server = await fakeServer(kit.port, behaviour);
  try {
    await fn(server);
  } finally {
    await server.close();
  }
}

test('programs get no PG* variable, and nothing they do not need', () => {
  const planted = { pgpassword: 'x', PGDATA: 'x', PgOptions: 'x', TEMP: 't', SECRET: 'x', Path: '/planted' };
  assert.deepEqual(childEnv({ ...planted, SystemRoot: 'C:\\Windows' }, 'linux'), { TEMP: 't', PATH: '/usr/bin:/bin' });
});

test('on Windows, its folder, shell and search path are worked out, not taken over', () => {
  const root = 'D:\\Win';
  const expected = { TEMP: 't', SystemRoot: root, windir: root, ComSpec: `${root}\\System32\\cmd.exe`, PATH: `${root}\\System32;${root}` };
  assert.deepEqual(childEnv({ systemroot: root, comspec: 'D:\\planted\\cmd.exe', Path: 'D:\\planted', TEMP: 't' }, 'win32'), expected);
  const fallback = childEnv({ SystemRoot: '\\\\elsewhere\\share' }, 'win32');
  assert.equal(fallback.SystemRoot, 'C:\\Windows');
  assert.equal(fallback.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
});

describe('initdb', () => {
  test('is run as planned, with the password in a file that is then deleted', () =>
    within(async ({ paths, port, fake, postgres }) => {
      let seen = '';
      const make = fake.initdb;
      fake.initdb = async (dir, passwordFile) => {
        assert.equal(path.dirname(passwordFile), paths.staging);
        seen = await fs.readFile(passwordFile, 'utf8');
        return make(dir, passwordFile);
      };
      await postgres.init();
      const call = fake.calls[0]!;
      assert.deepEqual(
        call.args.filter((a) => !a.startsWith('--pwfile=')),
        ['-D', path.join(paths.staging, 'pgdata-new'), '-U', 'redcolumn', '--auth=scram-sha-256', '-E', 'UTF8',
          '--locale-provider=builtin', '--builtin-locale=C.UTF-8', '--locale=C', '--data-checksums'],
      );
      assert.equal(seen, `${PASSWORD}\n`);
      assert.ok(!JSON.stringify([call.args, call.env]).includes(PASSWORD));
      assert.ok(!('PGPASSWORD' in call.env) && !('PgHost' in call.env) && !('DATABASE_URL' in call.env));
      assert.deepEqual(await fs.readdir(paths.staging), []);
      assert.equal(await postgres.inspect(), 'ready');
      assert.equal(
        await fs.readFile(path.join(paths.pgdata, 'redcolumn.conf'), 'utf8'),
        `listen_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = ''\nmax_connections = 30\npassword_encryption = scram-sha-256\nlogging_collector = off\nlog_min_messages = log\nlog_min_error_statement = panic\nlog_error_verbosity = terse\n`,
      );
      assert.equal(await fs.readFile(path.join(paths.pgdata, 'postgresql.conf'), 'utf8'), "# defaults\n\ninclude = 'redcolumn.conf'\n");
      assert.equal(await fs.readFile(path.join(paths.pgdata, 'pg_hba.conf'), 'utf8'), 'host all all 127.0.0.1/32 scram-sha-256\n');
    }));

  for (const how of ['fails', 'is cut off by a crash'] as const) {
    test(`leaves no database and no password file when it ${how}, and can be run again`, () =>
      within(async ({ paths, fake, postgres }) => {
        const make = fake.initdb;
        fake.initdb = async (dir, passwordFile) => {
          await make(dir, passwordFile);
          if (how === 'fails') return 1;
          throw new Error('crash');
        };
        await assert.rejects(postgres.init(), (err: Error) => {
          assert.ok(!err.message.includes(PASSWORD));
          return how !== 'fails' || (err as Error & { code: string }).code === 'initdb_failed';
        });
        assert.equal(await postgres.inspect(), 'missing');
        assert.deepEqual((await fs.readdir(paths.staging)).filter((n) => n.startsWith('pwfile')), []);
        fake.initdb = make;
        await postgres.init();
        assert.equal(await postgres.inspect(), 'ready');
      }));
  }

  test('clears what a power cut left in staging', () =>
    within(async ({ paths, postgres }) => {
      await fs.mkdir(path.join(paths.staging, 'pgdata-new', 'base'), { recursive: true });
      await fs.writeFile(path.join(paths.staging, 'pwfile-old'), PASSWORD);
      await postgres.init();
      assert.deepEqual(await fs.readdir(paths.staging), []);
      assert.equal(await exists(path.join(paths.pgdata, 'base')), false);
    }));

  test('flushes the settings files', () =>
    within(async ({ paths, postgres }) => {
      const flushed: [string, unknown][] = [];
      const write = fs.writeFile;
      const spy = mock.method(fs, 'writeFile', (...args: Parameters<typeof fs.writeFile>) => {
        if (String(args[0]).endsWith('.conf')) flushed.push([path.basename(String(args[0])), (args[2] as { flush?: boolean } | undefined)?.flush]);
        return write(...args);
      });
      try {
        await postgres.init();
      } finally {
        spy.mock.restore();
      }
      // The first two are the fake initdb's own, written before.
      assert.deepEqual(flushed.slice(2), [['redcolumn.conf', true], ['postgresql.conf', true], ['pg_hba.conf', true]]);
    }));

  for (const [code, times, result] of [['EBUSY', 3, 'ready'], ['ENOTEMPTY', 3, 'ready'], ['EPERM', 19, 'ready'], ['EBUSY', 20, 'files_failed'], ['EIO', 1, 'files_failed']] as const) {
    test(`clears a held staging folder after ${code} ${times} times: ${result}`, () =>
      within(async ({ paths, postgres }) => {
        await fs.mkdir(path.join(paths.staging, 'pgdata-new'), { recursive: true });
        let left: number = times;
        const rm = fs.rm;
        const spy = mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
          if (String(args[0]).endsWith('pgdata-new') && left-- > 0) throw refuse(code);
          return rm(...args);
        });
        try {
          if (result === 'ready') await postgres.init();
          else await assert.rejects(postgres.init(), { code: result });
        } finally {
          spy.mock.restore();
        }
        assert.equal(await postgres.inspect(), result === 'ready' ? 'ready' : 'missing');
      }));
  }

  test('never replaces a database, or a folder it does not know', () =>
    within(async ({ paths, fake, postgres }) => {
      await fs.mkdir(paths.pgdata, { recursive: true });
      await fs.writeFile(path.join(paths.pgdata, 'PG_VERSION'), '17');
      await assert.rejects(postgres.init(), { code: 'pgdata_unknown' });
      await assert.rejects(postgres.start(), { code: 'pgdata_unknown' });
      await fs.rm(path.join(paths.pgdata, 'PG_VERSION'));
      await postgres.init();
      await fs.writeFile(path.join(paths.pgdata, 'mine'), 'x');
      await assert.rejects(postgres.init(), { code: 'pgdata_exists' });
      assert.equal(await exists(path.join(paths.pgdata, 'mine')), true);
      assert.equal(fake.calls.filter((c) => c.name === 'initdb').length, 1);
    }));

  test('does not overwrite a folder that appears while it runs', () =>
    within(async ({ paths, fake, postgres }) => {
      const make = fake.initdb;
      fake.initdb = async (dir, passwordFile) => {
        await fs.mkdir(paths.pgdata, { recursive: true });
        await fs.writeFile(path.join(paths.pgdata, 'mine'), 'x');
        return make(dir, passwordFile);
      };
      await assert.rejects(postgres.init(), { code: 'initdb_failed' });
      assert.deepEqual(await fs.readdir(paths.pgdata), ['mine']);
    }));

  test('stops before initdb on a folder the programs cannot use, and leaves nothing', () =>
    within(async ({ paths, fake, postgres }) => {
      await assert.rejects(postgres.init(), { code: 'unsupported_path' });
      await assert.rejects(postgres.start(), { code: 'unsupported_path' });
      assert.equal(fake.calls.length, 0);
      assert.equal(await exists(paths.root), false);
    }, { binDir: path.resolve('%TEMP%', 'bin') }));

  test('gives the programs the other spelling, and uses the real one itself', () =>
    within(async ({ paths, fake, port }) => {
      const spelled = (p: string) => path.join(path.dirname(p), 'SHORT~1', path.basename(p));
      const other = new Postgres({
        binDir: path.resolve('bin'), paths, password: PASSWORD, port, run: fake.run,
        toolPath: async (p) => spelled(p),
      });
      const make = fake.initdb;
      let given: string[] = [];
      fake.initdb = async (dir, passwordFile) => {
        given = [dir, passwordFile];
        // The same files under their real names, as a short name would reach them.
        return make(path.join(paths.staging, 'pgdata-new'), passwordFile);
      };
      await other.init();
      assert.equal(given[0], path.join(spelled(paths.staging), 'pgdata-new'));
      assert.equal(path.dirname(given[1]!), spelled(paths.staging));
      assert.equal(await other.inspect(), 'ready');
      await other.isRunning();
      const status = fake.calls.at(-1)!;
      assert.deepEqual(status.args, ['status', '-D', spelled(paths.pgdata)]);
    }));
});

describe('initdb, when something is wrong', () => {
  const link = (paths: HostPaths) => fs.symlink(path.join(paths.root, 'no-such-drive'), paths.pgdata, 'junction');

  test('takes a link for a folder it does not know, and leaves it there', () =>
    within(async ({ paths, fake, postgres }) => {
      await fs.mkdir(paths.instance, { recursive: true });
      // To a drive that is not there, and to an empty folder.
      const empty = path.join(paths.root, 'empty');
      await fs.mkdir(empty);
      for (const target of [path.join(paths.root, 'no-such-drive'), empty]) {
        await fs.symlink(target, paths.pgdata, 'junction');
        assert.equal(await postgres.inspect(), 'unknown');
        await assert.rejects(postgres.init(), { code: 'pgdata_unknown' });
        await assert.rejects(postgres.start(), { code: 'pgdata_unknown' });
        await assert.rejects(readDatabasePort(paths), { code: 'pgdata_unknown' });
        assert.ok((await fs.lstat(paths.pgdata)).isSymbolicLink());
        await fs.unlink(paths.pgdata);
      }
      await fs.writeFile(paths.pgdata, '');
      assert.equal(await postgres.inspect(), 'unknown');
      assert.equal(fake.calls.length, 0);
    }));

  for (const [what, make] of [
    ['host.json', async (p: HostPaths) => fs.writeFile(p.hostJson, '{}')],
    ['stored files', async (p: HostPaths) => (await fs.mkdir(p.blobs), fs.writeFile(path.join(p.blobs, 'ab'), 'x'))],
    ['a link for the stored files', async (p: HostPaths) => fs.symlink(path.join(p.root, 'gone'), p.blobs, 'junction')],
  ] as const) {
    test(`makes no new database where the old one is missing and there is ${what}`, () =>
      within(async ({ paths, fake, postgres }) => {
        await fs.mkdir(paths.instance, { recursive: true });
        await make(paths);
        await assert.rejects(postgres.init(), { code: 'instance_exists' });
        await fs.mkdir(paths.pgdata);
        await assert.rejects(postgres.init(), { code: 'instance_exists' });
        assert.equal(fake.calls.length, 0);
      }));
  }

  test('does not remove a link that appears while it runs', () =>
    within(async ({ paths, fake, postgres }) => {
      const make = fake.initdb;
      fake.initdb = async (dir, passwordFile) => {
        await link(paths);
        return make(dir, passwordFile);
      };
      await assert.rejects(postgres.init(), { code: 'initdb_failed' });
      assert.ok((await fs.lstat(paths.pgdata)).isSymbolicLink());
    }));

  test('reports a file error by its code, without the path', () =>
    within(async ({ paths, postgres }) => {
      await fs.mkdir(paths.instance, { recursive: true });
      await fs.writeFile(paths.staging, 'in the way');
      await assert.rejects(postgres.init(), (err: Error & { code: string }) => {
        assert.equal(err.code, 'files_failed');
        assert.ok(!err.message.includes(paths.root), err.message);
        return true;
      });
    }));

  test('takes the paths out of what initdb said', () =>
    within(async ({ paths, fake, postgres }) => {
      const windows = 'C:/Users/Sam Example/AppData/pgdata';
      fake.stderr = `could not create "${windows}": denied\ncould not open ${windows.replaceAll('/', '\\')}\nsee ${paths.pgdata}\nat /home/sam/x`;
      fake.initdb = async () => 1;
      await assert.rejects(postgres.init(), (err: Error) => {
        assert.match(err.message, /could not create "<path>": denied/);
        assert.doesNotMatch(err.message, /Sam|sam|redcolumn-host/);
        return true;
      });
    }));

  test('keeps the first error when cleaning up fails too', () =>
    within(async ({ fake, postgres }) => {
      let failed = false;
      fake.initdb = async () => ((failed = true), 1);
      const rm = fs.rm;
      const spy = mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
        if (failed && String(args[0]).endsWith('pgdata-new')) throw refuse('EBUSY');
        return rm(...args);
      });
      try {
        await assert.rejects(postgres.init(), { code: 'initdb_failed' });
      } finally {
        spy.mock.restore();
      }
    }));

  /** `rm` refuses the password file this many times. */
  const holding = async (kit: Kit, times: number, emptying: boolean, fn: (file: () => string) => Promise<void>) => {
    let file = '';
    let left = times;
    const { rm, truncate } = fs;
    const spies = [
      mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
        if (path.basename(String(args[0])).startsWith('pwfile-') && left > 0) {
          file = String(args[0]);
          left--;
          throw refuse('EPERM');
        }
        return rm(...args);
      }),
      mock.method(fs, 'truncate', async (...args: Parameters<typeof fs.truncate>) => {
        if (!emptying) throw refuse('EPERM');
        return truncate(...args);
      }),
    ];
    try {
      await fn(() => file);
    } finally {
      for (const spy of spies) spy.mock.restore();
    }
  };

  test('tries again to delete the password file', () =>
    within(async (kit) => {
      await holding(kit, 3, false, async (file) => {
        await kit.postgres.init();
        assert.equal(await exists(file()), false);
      });
    }));

  test('empties a password file it cannot delete', () =>
    within(async (kit) => {
      await holding(kit, 100, true, async (file) => {
        await kit.postgres.init();
        assert.equal(await fs.readFile(file(), 'utf8'), '');
      });
    }));

  test('says so when the password file can neither be deleted nor emptied', () =>
    within(async (kit) => {
      await holding(kit, 100, false, async () => {
        await assert.rejects(kit.postgres.init(), { code: 'password_file_left' });
      });
    }));

  test('gives the password file to this user only', { skip: process.platform === 'win32' && 'no file modes' }, () =>
    within(async ({ fake, postgres }) => {
      const make = fake.initdb;
      let mode = 0;
      fake.initdb = async (dir, passwordFile) => {
        mode = (await fs.stat(passwordFile)).mode & 0o777;
        return make(dir, passwordFile);
      };
      await postgres.init();
      assert.equal(mode, 0o600);
    }));

  for (const [code, times, result] of [['EPERM', 3, 'ready'], ['EACCES', 19, 'ready'], ['EBUSY', 19, 'ready'], ['EPERM', 20, 'initdb_failed'], ['ENOTEMPTY', 1, 'initdb_failed']] as const) {
    test(`renames into place after ${code} ${times} times: ${result}`, () =>
      within(async ({ postgres }) => {
        let left: number = times;
        const rename = fs.rename;
        const spy = mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
          if (left-- > 0) throw refuse(code);
          return rename(...args);
        });
        try {
          if (result === 'ready') await postgres.init();
          else await assert.rejects(postgres.init(), { code: result });
        } finally {
          spy.mock.restore();
        }
        assert.equal(await postgres.inspect(), result === 'ready' ? 'ready' : 'missing');
      }));
  }

  test('asks Windows again after it could not be asked', () =>
    within(async ({ paths, fake, port }) => {
      let broken = true;
      const postgres = new Postgres({
        binDir: path.resolve('bin'), paths, password: PASSWORD, port, run: fake.run,
        toolPath: async (p) => {
          if (broken) throw new Error('cmd is blocked');
          return p;
        },
      });
      await assert.rejects(postgres.init(), /blocked/);
      broken = false;
      await postgres.init();
    }));
});

describe('setting up again after a crash', () => {
  const cipher: SecretCipher = { isEncryptionAvailable: () => true, encryptString: (t) => Buffer.from(t), decryptString: (b) => b.toString() };
  const STEPS = ['secrets', 'initdb', 'database', 'start', 'created'] as const;

  /** The order written at the top of postgres.ts. `crash` ends it at that step. */
  async function setUp({ paths, fake }: Kit, crash?: (typeof STEPS)[number], used = cipher) {
    const at = (step: (typeof STEPS)[number]) => {
      if (crash === step) throw new Error('crash');
    };
    const lock = await acquireInstanceLock(paths);
    try {
      if (await readHostConfig(paths)) return null;
      const secrets = await loadOrCreateSecrets(paths, used);
      at('secrets');
      const port = (await readDatabasePort(paths)) ?? (await choosePort());
      const postgres = new Postgres({
        binDir: path.join(paths.root, 'bin'), paths, password: secrets.postgresPassword, port,
        run: fake.run, sleep: async () => {}, isServerProcess: async () => 'yes',
      });
      fake.port = port;
      const server = await fakeServer(port, { password: secrets.postgresPassword, databases: fake.databases });
      try {
        const make = fake.initdb;
        fake.initdb = async (dir, passwordFile) => {
          const code = await make(dir, passwordFile);
          at('initdb');
          return code;
        };
        if ((await postgres.inspect()) !== 'ready') {
          try {
            await postgres.init();
          } finally {
            fake.initdb = make;
          }
        }
        at('database');
        fake.onStart = async () => {
          // The programs run on after the app is gone.
          if (crash === 'start') {
            fake.running = true;
            await fake.writePidFile('ready');
          }
          at('start');
        };
        await postgres.start();
        at('created');
        await writeHostConfig(paths, {
          version: 1, hostId: 'a'.repeat(43), displayName: 'Studio PC', createdAt: '2026-01-02T03:04:05.000Z', port: 47321,
          postgres: { build: '17.12-1', port }, startWithWindows: false, keepAwake: true,
          backup: { folder: null, time: '12:30', keepDaily: 7, keepWeekly: 4, lastSuccess: null, lastError: null, recoveryKeyConfirmed: false },
        });
      } finally {
        await server.close();
      }
      return { secrets, port };
    } finally {
      await lock.release();
    }
  }

  for (const step of [...STEPS, 'rename into place'] as const) {
    test(`resumes after a crash at: ${step}`, () =>
      within(async (kit) => {
        const { paths, fake } = kit;
        if (step === 'rename into place') {
          const rename = fs.rename;
          const spy = mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
            if (String(args[1]) === paths.pgdata) throw refuse('EIO');
            return rename(...args);
          });
          await assert.rejects(setUp(kit), { code: 'initdb_failed' });
          spy.mock.restore();
        } else {
          await assert.rejects(setUp(kit, step), /crash/);
        }
        assert.equal(await readHostConfig(paths), null);
        const before = await readDatabasePort(paths);
        const made = await setUp(kit);
        assert.ok(made);
        if (before !== null) assert.equal(made.port, before);
        assert.equal((await readHostConfig(paths))!.postgres.port, made.port);
        assert.equal(await readDatabasePort(paths), made.port);
        assert.deepEqual(fake.databases, ['redcolumn']);
        assert.deepEqual(await fs.readdir(paths.staging), []);
      }));
  }

  /** Cannot open what `cipher` sealed, as after a changed Windows profile. */
  const changed: SecretCipher = {
    isEncryptionAvailable: () => true,
    encryptString: (t) => Buffer.from(`new:${t}`),
    decryptString: (b) => {
      assert.ok(b.subarray(0, 4).toString() === 'new:');
      return b.subarray(4).toString();
    },
  };

  test('makes a new database when the key was lost during initdb', () =>
    within(async (kit) => {
      await assert.rejects(setUp(kit, 'initdb'), /crash/);
      assert.deepEqual(await fs.readdir(kit.paths.staging), ['pgdata-new']);
      assert.ok(await setUp(kit, undefined, changed));
      assert.equal(kit.fake.calls.filter((c) => c.name === 'initdb').length, 2);
      assert.deepEqual(await fs.readdir(kit.paths.staging), []);
    }));

  test('stops at an unfinished database whose key was lost, until that is taken away', () =>
    within(async (kit) => {
      const { paths, fake } = kit;
      await assert.rejects(setUp(kit, 'database'), /crash/);
      const before = await fs.readFile(paths.secrets);
      await assert.rejects(setUp(kit, undefined, changed), { code: 'secrets_undecryptable' });
      assert.deepEqual(await fs.readFile(paths.secrets), before);
      assert.equal(await readHostConfig(paths), null);
      assert.equal(fake.calls.filter((c) => c.name === 'initdb').length, 1);
      await fs.rename(paths.pgdata, `${paths.pgdata}.old`);
      assert.ok(await setUp(kit, undefined, changed));
    }));

  test('never makes the database of a finished setup again', () =>
    within(async (kit) => {
      const { paths, fake, postgres } = kit;
      await setUp(kit);
      const initdbs = () => fake.calls.filter((c) => c.name === 'initdb').length;
      assert.equal(await setUp(kit), null);
      await fs.rm(paths.pgdata, { recursive: true });
      assert.equal(await setUp(kit), null);
      await assert.rejects(postgres.init(), { code: 'instance_exists' });
      assert.equal(initdbs(), 1);
    }));
});

describe('the proof that the server is ours', () => {
  const stale = async (kit: Kit) => {
    await kit.postgres.init();
    kit.fake.calls = [];
    // Something runs under the number in the pid file, and it did not write the file.
    kit.fake.running = true;
    kit.fake.ours = false;
    await kit.fake.writePidFile('ready');
  };

  test('refuses to report, stop or start what it cannot prove, and signals nothing', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await stale(kit);
      for (const call of [() => postgres.isRunning(), () => postgres.stop(), () => postgres.start()]) {
        await assert.rejects(call(), { code: 'server_unproven' });
      }
      assert.deepEqual([...fake.did('stop'), ...fake.did('start')], []);
    }));

  test('tries a few times, for a server that is just ending', () =>
    within(async (kit) => {
      const { fake, postgres, waits } = kit;
      await stale(kit);
      await assert.rejects(postgres.isRunning(), { code: 'server_unproven' });
      assert.equal(fake.checks, 3);
      assert.deepEqual(waits, [500, 500]);
    }));

  test('refuses what it cannot ask about, where it did not start it', () =>
    within(async (kit) => {
      await stale(kit);
      kit.fake.blocked = true;
      await assert.rejects(kit.postgres.stop(), { code: 'server_unproven' });
      assert.equal(kit.fake.did('stop').length, 0);
    }));

  test('takes a sign-in on our port as proof', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await stale(kit);
      await served(kit, {}, async () => assert.equal(await postgres.isRunning(), true));
      assert.equal(fake.checks, 0);
    }));

  test('does not take a server with another password on our port as proof', () =>
    within(async (kit) => {
      await stale(kit);
      await served(kit, { password: 'something-else-entirely-000' }, () => assert.rejects(kit.postgres.stop(), { code: 'server_unproven' }));
    }));

  test('signs in on our port only', () =>
    within(async (kit) => {
      const { fake, port, postgres } = kit;
      await stale(kit);
      const elsewhere = await choosePort();
      assert.notEqual(elsewhere, port);
      await fake.writePidFile('ready', elsewhere);
      fake.running = true;
      const server = await fakeServer(elsewhere);
      try {
        await assert.rejects(postgres.isRunning(), { code: 'server_unproven' });
        assert.equal(server.received.length, 0);
      } finally {
        await server.close();
      }
    }));

  test('takes no proof for a data folder that was copied while its server ran', () =>
    within(async (kit) => {
      const { paths, fake, postgres } = kit;
      await postgres.init();
      fake.calls = [];
      fake.running = true;
      const original = path.join(paths.root, 'original');
      await fs.mkdir(original);
      // Another folder, one that is gone, and no full path. The password and the process would both pass.
      for (const folder of [original, path.join(paths.root, 'gone'), '.']) {
        await fake.writePidFile('ready', fake.port, folder);
        await served(kit, {}, async (server) => {
          for (const call of [() => postgres.isRunning(), () => postgres.stop(), () => postgres.start()]) {
            await assert.rejects(call(), { code: 'server_unproven' });
          }
          assert.equal(server.received.length, 0);
        });
      }
      assert.equal(fake.checks, 0);
      assert.deepEqual([...fake.did('stop'), ...fake.did('start')], []);
    }));

  test('knows the data folder under another spelling', () =>
    within(async ({ paths, fake, postgres }) => {
      await postgres.init();
      fake.running = true;
      const other = path.join(paths.root, 'other-spelling');
      await fs.symlink(paths.pgdata, other, 'junction');
      await fake.writePidFile('ready', fake.port, other);
      assert.equal(await postgres.isRunning(), true);
    }));

  test('proves it again before stopping immediately', () =>
    within(async ({ fake, postgres }) => {
      await postgres.init();
      fake.running = true;
      fake.stops.fast = { code: 1, ends: false };
      const run = fake.run;
      const other = new Postgres({
        binDir: path.resolve('bin'), paths: fake.paths, password: PASSWORD, port: fake.port, sleep: async () => {},
        run: async (file, args, options) => {
          // Ours ends during the fast stop, and another takes its number.
          if (args[0] === 'stop') fake.ours = false;
          return run(file, args, options);
        },
        isServerProcess: async () => (fake.ours ? 'yes' : 'no'),
      });
      await fake.writePidFile('ready');
      await assert.rejects(other.stop(), { code: 'server_unproven' });
      assert.deepEqual(fake.did('stop').map((c) => c.args[2]), ['fast']);
    }));

  test('asks once during a long recovery, not twice a second', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await postgres.init();
      fake.afterStart = [...Array<State>(5).fill('starting'), 'ready'];
      // Nothing answers yet, as far as the proof goes.
      await served(kit, { password: 'something-else-entirely-000' }, () => assert.rejects(postgres.start(), { code: 'not_our_database' }));
      assert.equal(fake.checks, 1);
    }));
});

describe('a server this object started, with no other way to prove it', () => {
  // PowerShell is blocked, and sign-in is not possible: nothing answers with our password.
  const blocked = async (kit: Kit, before?: { pid: number; startedAt: number }) => {
    await kit.postgres.init();
    kit.fake.calls = [];
    kit.fake.blocked = true;
    if (before) await fs.writeFile(path.join(kit.paths.pgdata, 'postmaster.pid'), pidFile(kit.paths.pgdata, before.pid, before.startedAt, kit.port, 'ready'));
  };
  const other = { password: 'something-else-entirely-000' };
  const startAndStop = (kit: Kit) =>
    served(kit, other, async () => {
      // It waits until the server is ready, and only the sign-in that follows fails.
      await assert.rejects(kit.postgres.start(), { code: 'not_our_database' });
      assert.equal(await kit.postgres.stop(), 'fast');
    });

  test('is proved by the pid file that appeared with our start', () => within(async (kit) => (await blocked(kit), startAndStop(kit))));

  test('also where a dead server had left its pid file', () =>
    within(async (kit) => {
      await blocked(kit, { pid: 99, startedAt: 500 });
      await startAndStop(kit);
    }));

  test('is not believed against a clear no, then or later', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await blocked(kit);
      await served(kit, other, async () => {
        await assert.rejects(postgres.start(), { code: 'not_our_database' });
        // Another PostgreSQL has the number now, and it can be asked about.
        Object.assign(fake, { blocked: false, ours: false });
        await assert.rejects(postgres.stop(), { code: 'server_unproven' });
        fake.blocked = true;
        await assert.rejects(postgres.stop(), { code: 'server_unproven' });
      });
      assert.equal(fake.did('stop').length, 0);
    }));

  test('is not recorded over a clear no, when it first shows after a called-off start', () =>
    within(async ({ fake, postgres }) => {
      await postgres.init();
      const controller = new AbortController();
      fake.afterStart = ['absent', 'ready'];
      fake.onStart = async () => controller.abort();
      await assert.rejects(postgres.start({ signal: controller.signal }), { code: 'cancelled' });
      fake.ours = false;
      await assert.rejects(postgres.stop(), { code: 'server_unproven' });
      assert.equal(fake.did('stop').length, 0);
    }));

  test('is proved for that number and start time only', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await blocked(kit);
      await served(kit, other, async () => {
        await assert.rejects(postgres.start(), { code: 'not_our_database' });
        for (const [pid, startedAt] of [[124, 1000], [123, 1001]] as const) {
          Object.assign(fake, { pid, startedAt });
          fake.show('ready');
          await assert.rejects(postgres.stop(), { code: 'server_unproven' });
        }
      });
      assert.equal(fake.did('stop').length, 0);
    }));

  test('is forgotten once it is seen to have ended', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await blocked(kit);
      await served(kit, other, () => assert.rejects(postgres.start(), { code: 'not_our_database' }));
      fake.show('absent');
      assert.equal(await postgres.isRunning(), false);
      // Another program now has the number, and the file is still there.
      fake.show();
      fake.running = true;
      await assert.rejects(postgres.stop(), { code: 'server_unproven' });
    }));

  test('is not the one whose pid file was there before the start', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      // The same number and time as before: nothing new was written.
      await blocked(kit, { pid: 123, startedAt: 1000 });
      await assert.rejects(postgres.start(), { code: 'server_unproven' });
      assert.equal(fake.did('start').length, 1);
    }));

  test('is not taken on trust when the old pid file could not be read', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await blocked(kit, { pid: 123, startedAt: 1000 });
      const readFile = fs.readFile;
      const spy = mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
        if (String(args[0]).endsWith('postmaster.pid') && fake.did('start').length === 0) throw refuse('EACCES');
        return readFile(...args);
      });
      try {
        await assert.rejects(postgres.start(), { code: 'server_unproven' });
      } finally {
        spy.mock.restore();
      }
    }));

  test('is proved also when it appeared after the waiting was called off', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await blocked(kit);
      const controller = new AbortController();
      fake.afterStart = ['absent', 'starting'];
      fake.onStart = async () => controller.abort();
      await assert.rejects(postgres.start({ signal: controller.signal }), { code: 'cancelled' });
      assert.equal(await postgres.stop(), 'fast');
    }));
});

describe('start', () => {
  const ready = async (kit: Kit) => {
    await kit.postgres.init();
    kit.fake.calls = [];
  };

  test('starts it without pipes, proves it is ours and creates the database once', () =>
    within(async (kit) => {
      const { paths, fake, postgres } = kit;
      await ready(kit);
      await fs.writeFile(path.join(paths.staging, 'pwfile-left'), PASSWORD);
      await served(kit, {}, async (server) => {
        assert.deepEqual(await postgres.start(), { reused: false });
        const [start] = fake.did('start');
        assert.deepEqual(start!.args, ['start', '-w', '-t', '60', '-D', paths.pgdata, '-l', paths.postgresLog]);
        assert.equal(start!.ignoreOutput, true);
        assert.equal(await exists(path.join(paths.staging, 'pwfile-left')), false);
        assert.deepEqual(server.queries.filter((q) => q.startsWith('CREATE')), ['CREATE DATABASE redcolumn']);
        assert.ok(!Buffer.concat(server.received).includes(PASSWORD));

        assert.deepEqual(await postgres.start(), { reused: true });
        assert.equal(fake.did('start').length, 1);
        assert.equal(server.queries.filter((q) => q.startsWith('CREATE')).length, 1);
      });
    }));

  test('leaves a stale postmaster.pid to PostgreSQL, and does not believe it', () =>
    within(async (kit) => {
      const { paths, fake, postgres, waits } = kit;
      await ready(kit);
      await fake.writePidFile('ready');
      fake.afterStart = ['absent', 'absent', 'starting', 'ready'];
      // The old file must still be there when PostgreSQL is asked to start.
      let found = '';
      fake.onStart = async () => void (found = await fs.readFile(path.join(paths.pgdata, 'postmaster.pid'), 'utf8'));
      await served(kit, {}, async () => {
        assert.deepEqual(await postgres.start(), { reused: false });
        assert.match(found, /ready/);
        assert.equal(waits.length, 3);
      });
    }));

  test('keeps waiting through a long recovery, and says so once', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await ready(kit);
      fake.afterStart = [...Array<State>(500).fill('starting'), 'ready'];
      let reports = 0;
      await served(kit, {}, async () => {
        await postgres.start({ onRecovering: () => reports++ });
        assert.equal(reports, 1);
      });
    }));

  test('does not call an old server that is shutting down a recovery', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await ready(kit);
      fake.running = true;
      fake.show('stopping', 'stopping', 'stopping', 'absent');
      let reports = 0;
      await served(kit, {}, async () => {
        assert.deepEqual(await postgres.start({ onRecovering: () => reports++ }), { reused: false });
      });
      assert.equal(reports, 0);
    }));

  test('can stop waiting, and leaves PostgreSQL running', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await ready(kit);
      fake.afterStart = ['starting'];
      const controller = new AbortController();
      await assert.rejects(postgres.start({ signal: controller.signal, onRecovering: () => controller.abort() }), { code: 'cancelled' });
      assert.equal(fake.did('stop').length, 0);
    }));

  test('tells a taken port from another failure', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await ready(kit);
      fake.afterStart = ['absent'];
      await assert.rejects(postgres.start(), { code: 'start_failed' });
      await served(kit, {}, async (server) => {
        await assert.rejects(postgres.start(), { code: 'port_in_use' });
        assert.equal(server.received.length, 0, 'nothing is sent while our database is not running');
      });
      fake.afterStart = ['starting', 'absent'];
      await assert.rejects(postgres.start(), { code: 'start_failed' });
    }));

  test('sends nothing to a server on another port', () =>
    within(async (kit) => {
      const { fake, port, postgres } = kit;
      await ready(kit);
      fake.running = true;
      await fake.writePidFile('ready', port + 1);
      await served(kit, {}, async (server) => {
        await assert.rejects(postgres.start(), { code: 'port_mismatch' });
        assert.equal(server.received.length, 0);
      });
    }));

  test('refuses another major version', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await ready(kit);
      fake.version = '18';
      await assert.rejects(postgres.start(), { code: 'version_mismatch' });
      assert.equal(fake.did('start').length, 0);
    }));

  test('does not start once the waiting is called off', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await ready(kit);
      await assert.rejects(postgres.start({ signal: AbortSignal.abort() }), { code: 'cancelled' });
      assert.equal(fake.did('start').length, 0);
    }));

  test('gives every program its time limit', () =>
    within(async (kit) => {
      const { fake, postgres } = kit;
      await postgres.init();
      await served(kit, {}, async () => {
        await postgres.start();
        await postgres.stop();
      });
      const limits = Object.fromEntries(fake.calls.map((c) => [c.name === 'pg_ctl' ? c.args[0]! : c.name, c.timeoutMs]));
      assert.deepEqual(limits, { initdb: 600_000, status: 30_000, postgres: 30_000, start: 90_000, stop: 90_000 });
    }));

  test('rotates the log only while stopped', () =>
    within(async (kit) => {
      const { paths, postgres } = kit;
      await ready(kit);
      await fs.mkdir(paths.logs, { recursive: true });
      await fs.writeFile(paths.postgresLog, Buffer.alloc(10 * 1024 * 1024));
      await served(kit, {}, async () => {
        await postgres.start();
        assert.equal(await exists(`${paths.postgresLog}.1`), true);
        await fs.writeFile(paths.postgresLog, Buffer.alloc(10 * 1024 * 1024));
        await postgres.start();
        assert.equal(await exists(`${paths.postgresLog}.2`), false);
      });
    }));
});

describe('stop', () => {
  const cases: [string, Fake['stops'], string, string[]][] = [
    ['fast', { fast: { code: 0, ends: true } }, 'fast', ['fast']],
    ['fast that reports failure but ends it', { fast: { code: 1, ends: true } }, 'fast', ['fast']],
    ['immediate after a time-out', { fast: { code: 1, ends: false }, immediate: { code: 0, ends: true } }, 'immediate', ['fast', 'immediate']],
  ];
  for (const [name, stops, result, modes] of cases) {
    test(name, () =>
      within(async ({ fake, postgres }) => {
        await postgres.init();
        fake.running = true;
        fake.stops = stops;
        assert.equal(await postgres.stop(), result);
        assert.deepEqual(fake.did('stop').map((c) => c.args[2]), modes);
      }));
  }

  /** A start that was called off after `pg_ctl start`, with these looks to come. */
  const calledOff = async ({ fake, postgres, waits }: Kit, ...looks: State[]) => {
    await postgres.init();
    const controller = new AbortController();
    fake.afterStart = looks;
    fake.onStart = async () => controller.abort();
    await assert.rejects(postgres.start({ signal: controller.signal }), { code: 'cancelled' });
    waits.length = 0;
  };

  test('waits for a server of a called-off start that does not show yet', () =>
    within(async (kit) => {
      await calledOff(kit, 'absent', 'absent', 'absent', 'starting');
      assert.equal(await kit.postgres.stop(), 'fast');
      assert.deepEqual(kit.waits, [500, 500]);
    }));

  test('gives up on a called-off start after about ten seconds', () =>
    within(async (kit) => {
      await calledOff(kit, 'absent');
      assert.equal(await kit.postgres.stop(), 'not_running');
      assert.deepEqual(kit.waits, Array(20).fill(500));
      assert.equal(kit.fake.did('stop').length, 0);
    }));

  test('does not wait again after a start that waited and failed', () =>
    within(async ({ fake, postgres, waits }) => {
      await postgres.init();
      fake.afterStart = ['absent'];
      await assert.rejects(postgres.start(), { code: 'start_failed' });
      waits.length = 0;
      assert.equal(await postgres.stop(), 'not_running');
      assert.deepEqual(waits, []);
    }));

  test('reports a server that will not end, and does nothing when none runs', () =>
    within(async ({ fake, postgres, waits }) => {
      assert.equal(await postgres.stop(), 'not_running');
      await postgres.init();
      assert.equal(await postgres.stop(), 'not_running');
      assert.equal(fake.did('stop').length, 0);
      assert.deepEqual(waits, []);
      fake.running = true;
      fake.stops = { fast: { code: 1, ends: false }, immediate: { code: 1, ends: false } };
      await assert.rejects(postgres.stop(), { code: 'stop_failed' });
    }));
});

test('a log that something holds keeps the old logs where they are', async () => {
  const dir = makeTempDir('redcolumn-log-');
  try {
    const file = path.join(dir, 'a.log');
    for (const [name, text] of [['a.log', 'now!'], ['a.log.1', 'one'], ['a.log.5', 'five']] as const) {
      await fs.writeFile(path.join(dir, name), text);
    }
    const rename = fs.rename;
    const spy = mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[0]) === file) throw refuse('EBUSY');
      return rename(...args);
    });
    try {
      await assert.rejects(rotateLog(file, 4), { code: 'EBUSY' });
    } finally {
      spy.mock.restore();
    }
    assert.deepEqual((await fs.readdir(dir)).sort(), ['a.log', 'a.log.1', 'a.log.5']);
    assert.equal(await fs.readFile(`${file}.5`, 'utf8'), 'five');
  } finally {
    removeTempDir(dir);
  }
});

test('logs keep five old files', async () => {
  const dir = makeTempDir('redcolumn-log-');
  try {
    const file = path.join(dir, 'a.log');
    await rotateLog(file, 4);
    await fs.writeFile(file, 'abc');
    await rotateLog(file, 4);
    assert.deepEqual(await fs.readdir(dir), ['a.log']);
    for (let i = 1; i <= 7; i++) {
      await fs.writeFile(file, `log${i}`);
      await rotateLog(file, 4);
    }
    assert.deepEqual((await fs.readdir(dir)).sort(), ['a.log.1', 'a.log.2', 'a.log.3', 'a.log.4', 'a.log.5']);
    assert.equal(await fs.readFile(`${file}.1`, 'utf8'), 'log7');
    assert.equal(await fs.readFile(`${file}.5`, 'utf8'), 'log3');
  } finally {
    removeTempDir(dir);
  }
});

describe('writeDatabasePort', () => {
  test('changes the port line and nothing else', async () => {
    const root = makeTempDir('redcolumn-port-');
    try {
      const paths = hostPaths(root);
      await assert.rejects(writeDatabasePort(paths, 2000), { code: 'not_initialized' });
      await fs.mkdir(path.join(paths.pgdata, 'global'), { recursive: true });
      for (const name of ['PG_VERSION', path.join('global', 'pg_control')]) await fs.writeFile(path.join(paths.pgdata, name), '17');
      const conf = path.join(paths.pgdata, 'redcolumn.conf');
      await fs.writeFile(conf, "listen_addresses = '127.0.0.1'\nport = 1500\nmax_connections = 30\n");
      await writeDatabasePort(paths, 2000);
      assert.equal(await fs.readFile(conf, 'utf8'), "listen_addresses = '127.0.0.1'\nport = 2000\nmax_connections = 30\n");
      assert.equal(await readDatabasePort(paths), 2000);
    } finally {
      removeTempDir(root);
    }
  });
});
