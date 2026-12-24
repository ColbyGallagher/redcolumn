// With fake programs.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, mock, test } from 'node:test';
import { PASSWORD } from '../../test/fakeDatabase';
import { makeTempDir, removeTempDir } from '../safe';
import { hostPaths, type HostPaths } from './config';
import { childEnv, choosePort, Postgres, readDatabasePort, rotateLog, type PostgresOptions } from './postgres';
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

class Fake {
  calls: Call[] = [];
  version = '17';
  stderr = `could not do it with ${PASSWORD}`;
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
    throw new Error(`no fake for ${name}`);
  };

}

interface Kit {
  paths: HostPaths;
  port: number;
  fake: Fake;
  postgres: Postgres;
}

async function within(fn: (kit: Kit) => Promise<void>, options: Partial<PostgresOptions> = {}) {
  const dir = makeTempDir('redcolumn-pgfake-');
  try {
    const paths = hostPaths(dir);
    const port = await choosePort();
    const fake = new Fake(paths, port);
    const postgres = new Postgres({
      binDir: path.join(dir, 'bin'),
      paths,
      password: PASSWORD,
      port,
      run: fake.run,
      sleep: async () => {},
      env: { SystemRoot: 'C:\\Windows', PGPASSWORD: 'leak', PgHost: 'elsewhere', DATABASE_URL: 'leak' },
      ...options,
    });
    await fn({ paths, port, fake, postgres });
  } finally {
    removeTempDir(dir);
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
