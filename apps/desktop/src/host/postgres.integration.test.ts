// Against the real PostgreSQL programs. Skipped unless REDCOLUMN_PG_BIN names their `bin` folder:
//
//   REDCOLUMN_PG_BIN=<folder>/bin pnpm --filter @nb/desktop test
//
// It listens on 127.0.0.1 only, and ends only the processes it started, found by their data folder.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import { hostPaths } from './config';
import { openSession } from './pgClient';
import { childEnv, choosePort, Postgres } from './postgres';
import { runProcess } from './run';
import { toolPath } from './toolPath';

const binDir = process.env.REDCOLUMN_PG_BIN;
const skip = binDir ? false : 'REDCOLUMN_PG_BIN does not name a PostgreSQL bin folder';

const made: { root: string; postgres: Postgres }[] = [];

async function instance(folder: string) {
  const root = makeTempDir('redcolumn-pg-');
  // It exists first, as %LOCALAPPDATA% does: a short name is only there for a folder that does.
  await fs.mkdir(path.join(root, folder));
  const paths = hostPaths(path.join(root, folder));
  const password = randomBytes(32).toString('base64url');
  const port = await choosePort();
  // PG* settings of the person's own must not reach the programs.
  const env = { ...process.env, PGDATA: path.join(root, 'elsewhere'), PGPORT: '1', pgHost: 'nowhere.invalid' };
  const postgres = new Postgres({ binDir: binDir!, paths, password, port, env });
  made.push({ root, postgres });
  return { root, paths, password, port, postgres };
}

async function sql(port: number, password: string, query: string) {
  const session = await openSession(port, password, 'redcolumn');
  try {
    return await session.query(query);
  } finally {
    session.close();
  }
}

const postmaster = async (pgdata: string) => Number((await fs.readFile(path.join(pgdata, 'postmaster.pid'), 'utf8')).split('\n')[0]);

describe('the real PostgreSQL', { skip, timeout: 1_200_000 }, () => {
  after(async () => {
    const failed: unknown[] = [];
    for (const { root, postgres } of made) {
      // One that will not stop must not leave the others running.
      try {
        await postgres.stop();
      } catch (err) {
        failed.push(err);
        continue;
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
    }
    assert.deepEqual(failed, []);
  });

  for (const folder of ['with space', 'R&D ^ 100% (1)', 'Åsa Nuñez']) {
    test(`sets up, starts, stops and starts again under "${folder}"`, async () => {
      const { paths, password, port, postgres } = await instance(folder);
      await postgres.init();
      assert.equal(await postgres.inspect(), 'ready');
      assert.deepEqual(await fs.readdir(paths.staging), [], 'no password file or half-made database is left');
      assert.deepEqual(await postgres.start(), { reused: false });
      await sql(port, password, "CREATE TABLE kept (note text); INSERT INTO kept VALUES ('before')");
      assert.equal(await postgres.stop(), 'fast');
      assert.equal(await postgres.stop(), 'not_running');
      await postgres.start();
      assert.deepEqual(await sql(port, password, 'SELECT note FROM kept'), [['before']]);
      assert.deepEqual(
        await sql(port, password, "SELECT current_setting('data_checksums'), datlocprovider::text, datlocale FROM pg_database WHERE datname = 'redcolumn'"),
        [['on', 'b', 'C.UTF-8']],
      );
      await postgres.stop();
    });
  }

  // A Windows user name can put such characters in both folders: they are under %LOCALAPPDATA%.
  for (const name of ['Zoë', '東京']) {
    test(`runs, dumps and recovers with programs and data under "${name}"`, { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
      const root = makeTempDir('redcolumn-pg-');
      const base = path.join(root, `User ${name}`);
      const paths = hostPaths(base);
      const programs = paths.postgresBuild('17.12-1');
      await fs.cp(path.dirname(binDir!), programs, { recursive: true });
      const password = randomBytes(32).toString('base64url');
      const port = await choosePort();
      const env = { ...process.env, TEMP: base, TMP: base, USERPROFILE: base, APPDATA: base, LOCALAPPDATA: base, USERNAME: name };
      const postgres = new Postgres({ binDir: path.join(programs, 'bin'), paths, password, port, env });
      made.push({ root, postgres });

      let spelled: string;
      try {
        spelled = await toolPath(base);
      } catch {
        // No short names on this drive: the other half of the rule.
        await assert.rejects(postgres.init(), { code: 'unsupported_path' });
        assert.deepEqual(await fs.readdir(base), ['redcolumn-host']);
        return t.skip('this drive has no short names');
      }
      assert.notEqual(spelled, base);

      await postgres.init();
      await postgres.start();
      await sql(port, password, "CREATE TABLE kept (note text); INSERT INTO kept VALUES ('committed')");
      await postgres.stop();
      await postgres.start();

      const tool = async (program: string, args: string[]) => {
        const file = path.join(await toolPath(path.join(programs, 'bin')), `${program}.exe`);
        const result = await runProcess(file, ['-h', '127.0.0.1', '-p', String(port), '-U', 'redcolumn', ...args], {
          env: { ...childEnv(env), PGPASSWORD: password },
          timeoutMs: 120_000,
        });
        assert.equal(result.code, 0, result.stderr);
      };
      await fs.mkdir(paths.staging, { recursive: true });
      const dump = path.join(await toolPath(paths.staging), 'redcolumn.dump');
      await tool('pg_dump', ['-Fc', '-f', dump, 'redcolumn']);
      await sql(port, password, 'CREATE DATABASE restored');
      await tool('pg_restore', ['-d', 'restored', dump]);
      const session = await openSession(port, password, 'restored');
      assert.deepEqual(await session.query('SELECT note FROM kept'), [['committed']]);
      session.close();

      process.kill(await postmaster(paths.pgdata), 'SIGKILL');
      for (let attempt = 1; ; attempt++) {
        try {
          await postgres.start();
          break;
        } catch (err) {
          if (attempt === 5) throw err;
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
      assert.deepEqual(await sql(port, password, 'SELECT note FROM kept'), [['committed']]);
      // A later run of the app looks the spelling up again.
      const later = new Postgres({ binDir: path.join(programs, 'bin'), paths, password, port, env });
      assert.deepEqual(await later.start(), { reused: true });
      assert.equal(await later.stop(), 'fast');
    });
  }

  test('refuses a folder that cmd.exe would rename', async () => {
    const { postgres, paths } = await instance('%TEMP%');
    await assert.rejects(postgres.init(), { code: 'unsupported_path' });
    await assert.rejects(fs.stat(paths.root), { code: 'ENOENT' });
  });

  test('takes over a running server, also when two starts happen at once', async () => {
    const { postgres, paths } = await instance('twice');
    await postgres.init();
    const both = await Promise.all([postgres.start(), postgres.start()]);
    assert.equal(both.length, 2);
    const first = await postmaster(paths.pgdata);
    assert.deepEqual(await postgres.start(), { reused: true });
    await Promise.all([postgres.start(), postgres.start()]);
    assert.equal(await postmaster(paths.pgdata), first);
    await postgres.stop();
  });

  test('keeps committed data when postgres.exe is killed', async () => {
    const { paths, password, port, postgres } = await instance('killed');
    await postgres.init();
    await postgres.start();
    await sql(port, password, "CREATE TABLE kept (note text); INSERT INTO kept VALUES ('committed')");
    const killed = await postmaster(paths.pgdata);
    process.kill(killed, 'SIGKILL');
    // Its other processes leave a moment later, and until then a new one cannot start. The
    // controller retries (plan 3.3), so this does too.
    for (let attempt = 1; ; attempt++) {
      try {
        assert.deepEqual(await postgres.start(), { reused: false });
        break;
      } catch (err) {
        if (attempt === 5) throw err;
        console.log(`start ${attempt} after the kill: ${(err as Error).message}`);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    assert.notEqual(await postmaster(paths.pgdata), killed);
    assert.deepEqual(await sql(port, password, 'SELECT note FROM kept'), [['committed']]);
    await postgres.stop();
  });

  test('logs an error without the values in it', async () => {
    const { paths, password, port, postgres } = await instance('quiet');
    await postgres.init();
    await postgres.start();
    await sql(port, password, 'CREATE TABLE drawings (name text UNIQUE)');
    const insert = "INSERT INTO drawings VALUES ('Harbour Street Depot')";
    await sql(port, password, insert);
    await assert.rejects(sql(port, password, insert), { code: 'database_failed', message: 'database_failed: 23505' });
    // An error whose message itself quotes the value.
    await assert.rejects(sql(port, password, "SELECT 'Harbour Street Depot'::uuid"), { message: 'database_failed: 22P02' });
    await postgres.stop();
    const log = await fs.readFile(path.join(paths.logs, 'postgres.log'), 'utf8');
    // Starting and stopping are there; errors, which can quote values, are not.
    assert.match(log, /database system is ready to accept connections/);
    assert.match(log, /database system is shut down/);
    assert.doesNotMatch(log, /Harbour|INSERT|ERROR/);
  });

  test('never makes a new database for an instance whose data folder is out of reach', async () => {
    const { paths, postgres } = await instance('unplugged');
    await postgres.init();
    await fs.writeFile(paths.hostJson, '{}');
    // As a junction to a drive that is not there.
    const away = path.join(paths.root, 'away');
    await fs.rename(paths.pgdata, away);
    await assert.rejects(postgres.init(), { code: 'instance_exists' });
    await fs.symlink(path.join(paths.root, 'no-such-drive'), paths.pgdata, 'junction');
    assert.equal(await postgres.inspect(), 'unknown');
    await assert.rejects(postgres.init(), { code: 'pgdata_unknown' });
    assert.ok((await fs.lstat(paths.pgdata)).isSymbolicLink(), 'the link is still there');
    await fs.unlink(paths.pgdata);
    await fs.rename(away, paths.pgdata);
  });

  test('never signals another server that has the process number of our dead one', async () => {
    const ours = await instance('dead');
    await ours.postgres.init();
    await ours.postgres.start();
    const pidFile = path.join(ours.paths.pgdata, 'postmaster.pid');
    process.kill(await postmaster(ours.paths.pgdata), 'SIGKILL');
    const stale = (await fs.readFile(pidFile, 'utf8')).split('\n');
    // Numbers are reused only later than this; the other server must be visibly younger.
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const theirs = await instance('bystander');
    await theirs.postgres.init();
    await theirs.postgres.start();
    const reused = await postmaster(theirs.paths.pgdata);
    await fs.writeFile(pidFile, [String(reused), ...stale.slice(1)].join('\n'));
    await assert.rejects(ours.postgres.stop(), { code: 'server_unproven' });
    await assert.rejects(ours.postgres.isRunning(), { code: 'server_unproven' });
    await assert.rejects(ours.postgres.start(), { code: 'server_unproven' });
    assert.equal(await postmaster(theirs.paths.pgdata), reused);
    assert.deepEqual(await sql(theirs.port, theirs.password, 'SELECT 1'), [['1']]);
    // What the person can do: end the other program. Here its number is taken out of our file again.
    await fs.writeFile(pidFile, stale.join('\n'));
    await theirs.postgres.stop();
  });

  test('proves a server it cannot sign in to by when its process started', async () => {
    const { paths, password, port, postgres } = await instance('unsigned');
    await postgres.init();
    await postgres.start();
    const other = new Postgres({ binDir: binDir!, paths, password: randomBytes(32).toString('base64url'), port });
    assert.equal(await other.isRunning(), true);
    assert.equal(await other.stop(), 'fast');
  });

  test('never takes a copy of a running data folder for the running one', async () => {
    const ours = await instance('original');
    await ours.postgres.init();
    await ours.postgres.start();
    const running = await postmaster(ours.paths.pgdata);
    // Same password and port, as a copy of the whole instance folder has them.
    const root = makeTempDir('redcolumn-pg-');
    const paths = hostPaths(root);
    await fs.cp(ours.paths.pgdata, paths.pgdata, { recursive: true });
    const copy = new Postgres({ binDir: binDir!, paths, password: ours.password, port: ours.port });
    made.push({ root, postgres: copy });
    await assert.rejects(copy.stop(), { code: 'server_unproven' });
    await assert.rejects(copy.isRunning(), { code: 'server_unproven' });
    await assert.rejects(copy.start(), { code: 'server_unproven' });
    assert.equal(await postmaster(ours.paths.pgdata), running);
    assert.deepEqual(await sql(ours.port, ours.password, 'SELECT 1'), [['1']]);
    assert.equal(await ours.postgres.stop(), 'fast');
  });

  test('stops a server it started but cannot sign in to, with PowerShell blocked', async () => {
    const { paths, port, postgres } = await instance('blocked');
    await postgres.init();
    // Another password makes sign-in fail, as it does while PostgreSQL recovers or shuts down.
    const blocked = new Postgres({ binDir: binDir!, paths, password: randomBytes(32).toString('base64url'), port, isServerProcess: async () => 'unknown' });
    await assert.rejects(blocked.start(), { code: 'not_our_database' });
    assert.equal(await blocked.stop(), 'fast');
    assert.equal(await postgres.isRunning(), false);
  });

  test('refuses a port something else holds', async () => {
    const { postgres, port } = await instance('taken');
    await postgres.init();
    const other = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => other.listen(port, '127.0.0.1', resolve));
    try {
      await assert.rejects(postgres.start(), { code: 'port_in_use' });
      assert.equal(await postgres.isRunning(), false);
    } finally {
      other.close();
    }
  });

  test('tells its own database from another one, and listens on 127.0.0.1 only', async () => {
    const ours = await instance('ours');
    await ours.postgres.init();
    await ours.postgres.start();
    await assert.rejects(openSession(ours.port, randomBytes(32).toString('base64url'), 'postgres'), { code: 'not_our_database' });

    // A second database on our port while ours is down.
    await ours.postgres.stop();
    const theirs = await instance('theirs');
    const other = new Postgres({ binDir: binDir!, paths: theirs.paths, password: theirs.password, port: ours.port });
    await other.init();
    await other.start();
    try {
      await assert.rejects(ours.postgres.start(), { code: 'port_in_use' });
      await assert.rejects(openSession(ours.port, ours.password, 'postgres'), { code: 'not_our_database' });
      const addresses = Object.values(os.networkInterfaces()).flatMap((list) => list ?? []).filter((a) => a.family === 'IPv4' && !a.internal);
      for (const host of ['::1', ...addresses.map((a) => a.address)]) {
        await assert.rejects(
          new Promise<void>((resolve, reject) => {
            const socket = net.connect({ host, port: ours.port, timeout: 2000 }, () => resolve(void socket.destroy()));
            socket.on('error', reject);
            socket.on('timeout', () => reject(new Error('timeout')));
          }),
          `nothing answers on ${host}`,
        );
      }
    } finally {
      await other.stop();
    }
  });
});
