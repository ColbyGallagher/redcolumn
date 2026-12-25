// The hosted PostgreSQL (plan 3.3 and 4.5): initdb and the settings the database is given.
// No Electron imports; the process runner and the sleep are passed in.
//
// The order of setting an instance up. Holding the instance lock, the controller does this, and can
// do all of it again after a crash at any step, as long as there is no host.json:
//   1. readHostConfig: a host.json means setup is finished, and nothing below is done again.
//   2. loadOrCreateSecrets: keeps a secrets.bin that is there.
//   3. The port: readDatabasePort, or choosePort when there is no database yet.
//   4. init(), unless inspect() says `ready`. It builds in staging, and renaming the result into
//      pgdata is the one step that makes a database exist.
//   5. The server is started (not part of this module yet), and the application database created.
//   6. writeHostConfig, last. Only then may the server run, so there are never stored files
//      without a host.json.
// init() refuses as soon as there is a host.json or a stored file, so a finished instance whose
// database is missing, moved or out of reach is never given an empty one.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { windowsRoot } from '../osStore';
import { HostError, instanceExists, type HostPaths } from './config';
import { DATABASE_USER } from './pgClient';
import { runProcess, type Run, type RunResult } from './run';
import { toolPath } from './toolPath';

const LOG_LIMIT = 10 * 1024 * 1024;

/** What Windows and the tools need. Everything else is left out, every PG* variable included. */
const KEPT = ['SYSTEMDRIVE', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'HOME'];

export function childEnv(base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (KEPT.includes(name.toUpperCase())) env[name] = value;
  }
  if (platform !== 'win32') return { ...env, PATH: '/usr/bin:/bin' };
  // Windows' folder, its shell and the search path are worked out, never taken over as they are.
  const given = (wanted: string) => Object.entries(base).find(([name]) => name.toUpperCase() === wanted)?.[1];
  const root = windowsRoot({ SystemRoot: given('SYSTEMROOT'), windir: given('WINDIR') });
  return { ...env, SystemRoot: root, windir: root, ComSpec: `${root}\\System32\\cmd.exe`, PATH: `${root}\\System32;${root}` };
}

/** A free port on 127.0.0.1, chosen by the system. Keep it: it is written into the database's settings. */
export function choosePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** Keeps `keep` old logs as file.1 (newest) to file.5. Call it only while nothing writes the file. */
export async function rotateLog(file: string, limit = LOG_LIMIT, keep = 5): Promise<void> {
  const size = await fs.stat(file).then((s) => s.size, () => 0);
  if (size < limit) return;
  // The current log first: that fails while something holds it, and the old ones then stay.
  const current = `${file}.rotating`;
  await fs.rename(file, current);
  await fs.rm(`${file}.${keep}`, { force: true });
  for (let i = keep - 1; i >= 1; i--) {
    await fs.rename(`${file}.${i}`, `${file}.${i + 1}`).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
    });
  }
  await fs.rename(current, `${file}.1`);
}

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

/** What Windows answers while a program, such as antivirus, holds a file. */
const HELD = ['EPERM', 'EACCES', 'EBUSY'];

/** A failed file call, without Node's message: that names the file in full. */
const files = <T>(work: Promise<T>): Promise<T> =>
  work.catch((err) => {
    throw new HostError('files_failed', errorCode(err));
  });

/** A program's own message without the paths in it. */
const withoutPaths = (text: string) =>
  text
    .replace(/"[^"\n]*[\\/][^"\n]*"/g, '"<path>"')
    .replace(/[A-Za-z]:[\\/][^\n"']*/g, '<path>')
    .replace(/(^|[\s('])\/[^\s'")]+/g, '$1<path>');

/**
 * `unknown` is a folder with something in it that is not a finished database, a link, or anything
 * else that is not a folder: it is never touched.
 */
async function inspectData(pgdata: string): Promise<'missing' | 'ready' | 'unknown'> {
  let names: string[];
  try {
    // A link (a junction too) may lead to a drive that is only away for now.
    if (!(await fs.lstat(pgdata)).isDirectory()) return 'unknown';
    names = await fs.readdir(pgdata);
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? 'missing' : 'unknown';
  }
  if (names.length === 0) return 'missing';
  const needed = ['PG_VERSION', 'redcolumn.conf', path.join('global', 'pg_control')];
  const found = await Promise.all(needed.map((name) => fs.stat(path.join(pgdata, name)).then(() => true, () => false)));
  return found.every(Boolean) ? 'ready' : 'unknown';
}

/** The port an existing database was set up with, or `null` when there is no database yet. */
export async function readDatabasePort(paths: HostPaths): Promise<number | null> {
  const state = await inspectData(paths.pgdata);
  if (state === 'missing') return null;
  if (state === 'unknown') throw new HostError('pgdata_unknown');
  const settings = await files(fs.readFile(path.join(paths.pgdata, 'redcolumn.conf'), 'utf8'));
  const port = /^port = (\d+)$/m.exec(settings)?.[1];
  if (!port) throw new HostError('pgdata_unknown');
  return Number(port);
}

export interface PostgresOptions {
  /** The `bin` folder of the unpacked PostgreSQL. */
  binDir: string;
  paths: HostPaths;
  password: string;
  port: number;
  run?: Run;
  sleep?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  toolPath?: (target: string) => Promise<string>;
}

interface Spellings {
  binDir: string;
  pgdata: string;
  log: string;
  staging: string;
}

export class Postgres {
  private readonly options: PostgresOptions;
  private readonly run: Run;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly env: NodeJS.ProcessEnv;
  private spelled: Promise<Spellings> | undefined;

  constructor(options: PostgresOptions) {
    this.options = options;
    this.run = options.run ?? runProcess;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.env = childEnv(options.env ?? process.env);
  }

  /** The spellings PostgreSQL gets (see toolPath.ts). The app's own file calls keep the real ones. */
  private spellings(): Promise<Spellings> {
    const { binDir, paths } = this.options;
    const spell = this.options.toolPath ?? toolPath;
    this.spelled ??= Promise.all([spell(binDir), spell(paths.pgdata), spell(paths.postgresLog), spell(paths.staging)])
      .then(([bin, pgdata, log, staging]) => ({ binDir: bin, pgdata, log, staging }))
      .catch((err) => {
        // Not kept: the next attempt asks again.
        this.spelled = undefined;
        throw err;
      });
    return this.spelled;
  }

  private async tool(name: string, args: string[], timeoutMs: number, ignoreOutput = false): Promise<RunResult> {
    const { binDir } = await this.spellings();
    const file = path.join(binDir, process.platform === 'win32' ? `${name}.exe` : name);
    return this.run(file, args, { env: this.env, cwd: binDir, timeoutMs, ignoreOutput });
  }

  /** The major version of the programs, such as `17`. */
  async version(): Promise<string> {
    const { code, stdout } = await this.tool('postgres', ['--version'], 30_000);
    const major = /\(PostgreSQL\) (\d+)/.exec(stdout)?.[1];
    if (code !== 0 || !major) throw new HostError('postgres_missing', 'postgres --version failed');
    return major;
  }

  inspect(): Promise<'missing' | 'ready' | 'unknown'> {
    return inspectData(this.options.paths.pgdata);
  }

  /** Deletes a file holding the password, or else empties it. `false` if neither worked. */
  private async discard(file: string): Promise<boolean> {
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await fs.rm(file, { force: true });
        return true;
      } catch {
        // Antivirus can hold a new file for a moment.
        await this.sleep(100);
      }
    }
    return fs.truncate(file).then(() => true, () => false);
  }

  /** A crash can leave the password file behind, so every step that may follow one removes it. */
  private async removePasswordFiles(): Promise<void> {
    const { staging } = this.options.paths;
    const names = await fs.readdir(staging).catch(() => []);
    for (const name of names.filter((n) => n.startsWith('pwfile-'))) await this.discard(path.join(staging, name));
  }

  /**
   * Makes the database in `staging` and renames it into place when it is complete, so an interrupted
   * attempt never looks finished. An existing database is refused, never replaced, and so is making
   * one for an instance that has been set up (`instance_exists`).
   */
  async init(): Promise<void> {
    const { paths, password, port } = this.options;
    // First, so that an unusable folder leaves nothing behind.
    const spelled = await this.spellings();
    const state = await this.inspect();
    if (state !== 'missing') throw new HostError(state === 'ready' ? 'pgdata_exists' : 'pgdata_unknown');
    if (await instanceExists(paths)) throw new HostError('instance_exists');

    const build = path.join(paths.staging, 'pgdata-new');
    const spelledBuild = path.join(spelled.staging, 'pgdata-new');
    // After a crash, the initdb left behind can still hold the folder, or add to it, for a moment.
    const removeBuild = () => this.whileHeld(() => fs.rm(build, { recursive: true, force: true }), [...HELD, 'ENOTEMPTY']);
    await files(fs.mkdir(paths.staging, { recursive: true }));
    await this.removePasswordFiles();
    await files(removeBuild());

    const passwordName = `pwfile-${randomBytes(8).toString('hex')}`;
    const passwordFile = path.join(paths.staging, passwordName);
    let result: RunResult;
    let discarded = false;
    try {
      await files(fs.writeFile(passwordFile, `${password}\n`, { flag: 'wx', mode: 0o600 }));
      result = await this.tool(
        'initdb',
        ['-D', spelledBuild, '-U', DATABASE_USER, '--auth=scram-sha-256', `--pwfile=${path.join(spelled.staging, passwordName)}`, '-E', 'UTF8',
          '--locale-provider=builtin', '--builtin-locale=C.UTF-8', '--locale=C', '--data-checksums'],
        10 * 60_000,
      );
    } finally {
      discarded = await this.discard(passwordFile);
    }
    if (result.code !== 0) {
      // What is left is cleared next time; failing to clear it now must not hide why initdb failed.
      await removeBuild().catch(() => undefined);
      throw new HostError('initdb_failed', withoutPaths(result.stderr.replaceAll(password, '***')).trim().slice(-500));
    }
    if (!discarded) throw new HostError('password_file_left');

    const settings = [
      "listen_addresses = '127.0.0.1'",
      `port = ${port}`,
      "unix_socket_directories = ''",
      'max_connections = 30',
      'password_encryption = scram-sha-256',
      'logging_collector = off',
      // Statements and errors quote values, such as document names. In the server log LOG ranks
      // above ERROR, so this drops errors and keeps starting, stopping, recovery and crashes.
      'log_min_messages = log',
      'log_min_error_statement = panic',
      'log_error_verbosity = terse',
    ];
    // Flushed: a power cut after the rename must not leave these empty.
    await files(fs.writeFile(path.join(build, 'redcolumn.conf'), `${settings.join('\n')}\n`, { flush: true }));
    await files(fs.writeFile(path.join(build, 'postgresql.conf'), "\ninclude = 'redcolumn.conf'\n", { flag: 'a', flush: true }));
    await files(fs.writeFile(path.join(build, 'pg_hba.conf'), 'host all all 127.0.0.1/32 scram-sha-256\n', { flush: true }));

    // Only an empty folder of its own is removed. A link stays, and then the rename fails.
    if (await fs.lstat(paths.pgdata).then((s) => s.isDirectory(), () => false)) await fs.rmdir(paths.pgdata).catch(() => undefined);
    await this.whileHeld(() => fs.rename(build, paths.pgdata)).catch((err) => {
      throw new HostError('initdb_failed', errorCode(err));
    });
  }

  /** Tries for about five seconds while something holds a file. */
  private async whileHeld(work: () => Promise<void>, codes = HELD): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (err) {
        if (attempt >= 20 || !codes.includes(errorCode(err) ?? '')) throw err;
        await this.sleep(250);
      }
    }
  }
}
