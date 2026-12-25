// Unpacking, checking and repairing PostgreSQL for hosting. Every request goes to a server this file starts on
// 127.0.0.1. On Windows the real System32 tar unpacks the archives; elsewhere (CI is Linux, whose
// tar cannot read zip) a small stand-in for it does. `postgres --version` is always faked: the
// "programs" in these archives are text files.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { makeTempDir, removeTempDir } from '../safe';
import {
  checkPostgres,
  ComponentError,
  defaultRun,
  FILE_LIST,
  installPostgres,
  isSafeEntryName,
  type ComponentErrorCode,
  type InstallOptions,
  type PostgresComponent,
  type Run,
} from './component';

interface Entry {
  name: string;
  data?: string;
  /** A Unix symbolic link, with `data` as where it points. */
  link?: boolean;
}

/** A zip with the entries stored as they are, including names and kinds a real packer would refuse. */
function zip(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data = '', link } of entries) {
    const encoded = Buffer.from(name, 'latin1');
    const body = Buffer.from(data, 'latin1');
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(body), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(body.length, 18);
    common.writeUInt16LE(encoded.length, 22);
    const record = Buffer.alloc(46);
    record.write('PK\x01\x02', 0, 'latin1');
    record.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the mode below counts
    common.copy(record, 6);
    record.writeUInt32LE(((link ? 0o120777 : 0o100644) * 0x10000) >>> 0, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, encoded);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, encoded, body]);
    locals.push(local);
    offset += local.length;
  }
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.reduce((n, b) => n + b.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

/** Reads back a zip made by zip(), for the stand-in tar. */
function unzip(bytes: Buffer): Entry[] {
  const found: Entry[] = [];
  let at = bytes.readUInt32LE(bytes.length - 6);
  for (let i = bytes.readUInt16LE(bytes.length - 12); i > 0; i--) {
    const nameLength = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const start = local + 30 + bytes.readUInt16LE(local + 26);
    found.push({
      name: bytes.toString('latin1', at + 46, at + 46 + nameLength),
      data: bytes.toString('latin1', start, start + bytes.readUInt32LE(at + 20)),
      link: bytes.readUInt32LE(at + 38) >>> 16 === 0o120777,
    });
    at += 46 + nameLength;
  }
  return found;
}

const exec = (file: string, args: string[], options: { cwd?: string; signal?: AbortSignal }) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, args, { ...options, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

const realTar = process.platform === 'win32';
const TAR = realTar ? path.join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'stand-in-tar';

const run: Run = async (file, args, options) => {
  options.signal?.throwIfAborted();
  if (path.basename(file) === 'postgres.exe') return readFileSync(file, 'utf8');
  assert.equal(file, TAR);
  if (realTar) return exec(file, args, options);
  const entries = unzip(readFileSync(path.join(options.cwd!, args[1]!)));
  if (args[0] === '-tf') return entries.map((e) => `${e.name}\n`).join('');
  if (args[0] === '-tvf') return entries.map((e) => `${e.link ? 'l' : '-'}rw-r--r-- ${e.name}\n`).join('');
  for (const e of entries) {
    const to = path.join(options.cwd!, args[3]!, e.name);
    await fs.mkdir(path.dirname(to), { recursive: true });
    if (e.link) await fs.symlink(e.data!, to);
    else await fs.writeFile(to, e.data ?? '', 'latin1');
  }
  return '';
};

const PROGRAMS = ['postgres.exe', 'initdb.exe', 'pg_ctl.exe', 'pg_dump.exe', 'pg_restore.exe', 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'];
const entriesOf = (version = '17.12'): Entry[] => [
  ...PROGRAMS.map((name) => ({ name: `bin/${name}`, data: name === 'postgres.exe' ? `postgres (PostgreSQL) ${version}\n` : name })),
  { name: 'bin/libpq.dll', data: 'client library' },
  { name: 'lib/plpgsql.dll', data: 'library' },
  { name: 'share/postgres.bki', data: 'catalog' },
  { name: 'share/timezone/Etc/GMT+1', data: 'zone' },
  { name: 'licenses/PostgreSQL.txt', data: 'licence' },
];

/** With the list of files that the package script adds. */
const sha256 = (data: string) => createHash('sha256').update(data, 'latin1').digest('hex');
const withList = (entries: Entry[]): Entry[] => [...entries, { name: FILE_LIST, data: entries.map((e) => `${sha256(e.data!)} ${e.data!.length} ${e.name}\n`).join('') }];
const goodEntries = (version?: string): Entry[] => withList(entriesOf(version));

const componentFor = (bytes: Buffer, url: string): PostgresComponent => ({
  build: '17.12-1',
  version: '17.12',
  url,
  size: bytes.length,
  installedSize: 1000,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  filesSha256: createHash('sha256').update(unzip(bytes).find((e) => e.name === FILE_LIST)!.data!).digest('hex'),
});

const installOptions = (root: string, component: PostgresComponent, extra: Partial<InstallOptions> = {}): InstallOptions => ({
  installDir: path.join(root, 'postgres'),
  stagingDir: path.join(root, 'instance', 'staging'),
  component,
  fetch: (url, init) => fetch(url, init),
  allowUrl: (url) => url.hostname === '127.0.0.1',
  freeBytes: async () => 10 ** 12,
  tarPath: TAR,
  run,
  ...extra,
});

/** The child of the crash test: installs, and dies without any clean-up at the step it is told. */
async function crash(): Promise<void> {
  const { root, component, phase } = JSON.parse(process.env.CRASH!) as { root: string; component: PostgresComponent; phase: string };
  await installPostgres(
    installOptions(root, component, {
      // 'between': after the old copy has been moved aside, before the new one takes its place.
      rename: async (from, to) => {
        await fs.rename(from, to);
        if (phase === 'between' && String(to).includes('.old-')) process.exit(3);
      },
      onProgress: (p) => {
        if (p.phase === phase && (phase !== 'download' || p.received)) process.exit(3);
      },
    }),
  );
}

function tests(): void {
  const good = zip(goodEntries());
  let base = '';
  let requests: string[] = [];
  let route: (request: IncomingMessage, response: ServerResponse) => void;
  const send = (body: Buffer) => (_: IncomingMessage, response: ServerResponse) => {
    response.writeHead(200, { 'content-length': body.length });
    response.end(body);
  };
  const server = createServer((request, response) => {
    requests.push(request.url!);
    route(request, response);
  });
  const temp: string[] = [];
  const folder = () => {
    const dir = makeTempDir('component-test-');
    temp.push(dir);
    return dir;
  };

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  beforeEach(() => {
    requests = [];
    route = send(good);
  });
  after(() => {
    server.closeAllConnections();
    server.close();
    temp.forEach(removeTempDir);
  });

  const bin = (root: string) => path.join(root, 'postgres', '17.12-1', 'bin');
  const goodComponent = () => componentFor(good, `${base}/package.zip`);

  /** Fails with this code, and leaves nothing installed and nothing in the staging folder. */
  async function fails(root: string, work: Promise<unknown>, code: ComponentErrorCode): Promise<void> {
    await assert.rejects(work, (err: unknown) => {
      assert.ok(err instanceof ComponentError, String(err));
      assert.equal(err.code, code, err.message);
      return true;
    });
    assert.equal(existsSync(path.join(root, 'postgres', '17.12-1')), false);
    const staging = path.join(root, 'instance', 'staging');
    assert.deepEqual(existsSync(staging) ? readdirSync(staging) : [], []);
  }

  test('downloads, checks, unpacks and reports each step', async () => {
    const root = folder();
    const seen: string[] = [];
    let received = 0;
    const dir = await installPostgres(
      installOptions(root, goodComponent(), {
        onProgress: (p) => {
          if (seen.at(-1) !== p.phase) seen.push(p.phase);
          received = p.received ?? received;
        },
      }),
    );
    assert.equal(dir, bin(root));
    assert.deepEqual(seen, ['download', 'verify', 'unpack', 'check', 'install']);
    assert.equal(received, good.length);
    assert.equal(readFileSync(path.join(dir, '..', 'share', 'timezone', 'Etc', 'GMT+1'), 'utf8'), 'zone');
    assert.deepEqual(readdirSync(path.join(root, 'instance', 'staging')), []);
    assert.equal(await checkPostgres(path.join(root, 'postgres'), { component: goodComponent(), run }), bin(root));
  });

  test('works in a folder whose name has spaces, non-ASCII characters and shell characters', async () => {
    const root = path.join(folder(), 'Zoë 東京 & %TEMP% ^');
    await fs.mkdir(root);
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
  });

  test('is installed once: not downloaded again, and two calls at once share one download', async () => {
    const root = folder();
    const phases: string[] = [];
    const first = installPostgres(installOptions(root, goodComponent()));
    const second = installPostgres(installOptions(root, goodComponent(), { onProgress: (p) => phases.push(p.phase) }));
    assert.deepEqual(await Promise.all([first, second]), [bin(root), bin(root)]);
    assert.equal(requests.length, 1);
    assert.ok(phases.includes('install'), 'the second caller sees the progress too');
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
    assert.equal(requests.length, 1);
  });

  test('a second caller that cancels stops waiting, and the first carries on', async () => {
    const root = folder();
    const stop = new AbortController();
    const first = installPostgres(installOptions(root, goodComponent()));
    const second = installPostgres(installOptions(root, goodComponent(), { signal: stop.signal }));
    stop.abort();
    await assert.rejects(second, { code: 'cancelled' });
    assert.equal(await first, bin(root));
  });

  test('wrong hash: the download is deleted and nothing is unpacked', async () => {
    const root = folder();
    let unpacked = false;
    const other = zip(goodEntries().reverse()); // the same length, other bytes
    assert.equal(other.length, good.length);
    route = send(other);
    await fails(root, installPostgres(installOptions(root, goodComponent(), { onProgress: (p) => (unpacked ||= p.phase === 'unpack') })), 'hash_mismatch');
    assert.equal(unpacked, false);
  });

  test('cancel before it starts, and at each stage', async () => {
    const before = folder();
    await fails(before, installPostgres(installOptions(before, goodComponent(), { signal: AbortSignal.abort() })), 'cancelled');
    assert.deepEqual(requests, []);

    const waiting = folder();
    const early = new AbortController();
    route = () => early.abort();
    await fails(waiting, installPostgres(installOptions(waiting, goodComponent(), { signal: early.signal })), 'cancelled');

    const midway = folder();
    const late = new AbortController();
    route = (_, response) => {
      response.writeHead(200, { 'content-length': good.length });
      response.write(good.subarray(0, 100));
    };
    await fails(midway, installPostgres(installOptions(midway, goodComponent(), { signal: late.signal, onProgress: (p) => p.received && late.abort() })), 'cancelled');

    route = send(good);
    for (const phase of ['download', 'verify', 'unpack', 'check', 'install']) {
      const root = folder();
      const stop = new AbortController();
      await fails(root, installPostgres(installOptions(root, goodComponent(), { signal: stop.signal, onProgress: (p) => p.phase === phase && stop.abort() })), 'cancelled');
      // And it can be done again afterwards.
      assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root), phase);
    }
  });

  test('not enough disk space, found before downloading or before unpacking', async () => {
    const root = folder();
    await fails(root, installPostgres(installOptions(root, goodComponent(), { freeBytes: async () => 1000 })), 'disk_full');
    assert.deepEqual(requests, []);
    let asked = 0;
    await fails(root, installPostgres(installOptions(root, goodComponent(), { freeBytes: async () => (asked++ ? 1000 : 10 ** 12) })), 'disk_full');
    assert.equal(requests.length, 1);
  });

  test('the disk fills while the download is written, or while unpacking', async () => {
    const root = folder();
    const full: typeof fs.open = async (...args) => {
      const handle = await fs.open(...args);
      handle.writeFile = async () => {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      };
      return handle;
    };
    await fails(root, installPostgres(installOptions(root, goodComponent(), { open: full })), 'disk_full');

    let filled = false;
    const failingTar: Run = async (file, args, options) => {
      if (args[0] !== '-xf') return run(file, args, options);
      filled = true;
      throw new Error('tar: write failed');
    };
    await fails(root, installPostgres(installOptions(root, goodComponent(), { run: failingTar, freeBytes: async () => (filled ? 0 : 10 ** 12) })), 'disk_full');
    filled = false;
    await fails(root, installPostgres(installOptions(root, goodComponent(), { run: failingTar })), 'unpack_failed');
  });

  const hostile: [string, Entry][] = [
    ['a parent folder', { name: '../escaped.txt' }],
    ['a parent folder further in', { name: 'bin/../../escaped.txt' }],
    ['an absolute path', { name: '/bin/escaped.txt' }],
    ['a drive letter', { name: 'C:/escaped.txt' }],
    ['backslashes', { name: 'bin\\..\\..\\escaped.txt' }],
    ['an alternate data stream', { name: 'bin/postgres.exe:hidden' }],
    ['a device name', { name: 'bin/NUL.txt' }],
    ['a name Windows would shorten', { name: 'bin/postgres.exe.' }],
    ['a folder of its own', { name: 'extra/file.dll' }],
    ['a name used twice', { name: 'bin/POSTGRES.EXE' }],
    ['a link', { name: 'share/link', data: '../../..', link: true }],
  ];
  for (const [what, entry] of hostile) {
    test(`refuses an archive with ${what}, without unpacking it`, async () => {
      const root = folder();
      const bytes = zip([...goodEntries(), entry]);
      route = send(bytes);
      let extracted = false;
      const watch: Run = (file, args, options) => {
        extracted ||= args[0] === '-xf';
        return run(file, args, options);
      };
      await fails(root, installPostgres(installOptions(root, componentFor(bytes, `${base}/p.zip`), { run: watch })), 'unsafe_archive');
      assert.equal(extracted, false);
      assert.equal(existsSync(path.join(root, 'escaped.txt')), false);
      assert.equal(existsSync(path.join(root, 'instance', 'escaped.txt')), false);
    });
  }

  test('entry names', () => {
    for (const name of ['bin/pg_ctl.exe', 'share/timezone/Etc/GMT+1', 'share/', 'lib/uuid-ossp.dll']) assert.equal(isSafeEntryName(name), true, name);
    for (const name of ['', '.', 'bin//x', 'bin/./x', 'bin/x ', '//server/share', 'bin/é.txt', 'bin/a\nb', 'x.txt']) assert.equal(isSafeEntryName(name), false, JSON.stringify(name));
  });

  test('checks what was unpacked too: a link that appears on the disk is refused', async () => {
    const root = folder();
    const outside = folder();
    await fs.writeFile(path.join(outside, 'kept.txt'), 'kept');
    const planting: Run = async (file, args, options) => {
      const printed = await run(file, args, options);
      // 'junction' needs no special right on Windows, and is ignored elsewhere.
      if (args[0] === '-xf') await fs.symlink(outside, path.join(options.cwd!, 'tree', 'share', 'link'), 'junction');
      return printed;
    };
    await fails(root, installPostgres(installOptions(root, goodComponent(), { run: planting })), 'unsafe_archive');
    assert.equal(readFileSync(path.join(outside, 'kept.txt'), 'utf8'), 'kept');
  });

  /** Runs crash() in a process of its own, and returns how it ended. */
  const crashed = (root: string, phase: string) => {
    const testFile = fileURLToPath(import.meta.url);
    const resolver = new URL('../../test/resolve-ts.mjs', import.meta.url).href;
    const env: NodeJS.ProcessEnv = { ...process.env, CRASH: JSON.stringify({ root, component: goodComponent(), phase }) };
    delete env.NODE_TEST_CONTEXT;
    return new Promise<number | string | null | undefined>((resolve) => {
      execFile(process.execPath, ['--experimental-strip-types', '--import', resolver, testFile], { env }, (err) => resolve(err?.code));
    });
  };

  test('a crash at any step of a first install leaves nothing that looks installed, and the next try succeeds', async () => {
    for (const phase of ['download', 'verify', 'unpack', 'check', 'install']) {
      const root = folder();
      assert.equal(await crashed(root, phase), 3, phase);
      assert.equal(existsSync(path.join(root, 'postgres', '17.12-1')), false, phase);
      const staging = path.join(root, 'instance', 'staging');
      assert.equal(readdirSync(staging).length, 1, `${phase}: the crash left its folder`);
      await assert.rejects(checkPostgres(path.join(root, 'postgres'), { component: goodComponent(), run }), { code: 'install_incomplete' });
      assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root), phase);
      assert.deepEqual(readdirSync(staging), [], phase);
    }
  });

  test('an installed copy that has lost a file is replaced', async () => {
    const root = folder();
    await installPostgres(installOptions(root, goodComponent()));
    await fs.rm(path.join(bin(root), 'pg_dump.exe'));
    await assert.rejects(checkPostgres(path.join(root, 'postgres'), { component: goodComponent(), run }), { code: 'install_incomplete' });
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
    assert.equal(existsSync(path.join(bin(root), 'pg_dump.exe')), true);
    assert.equal(requests.length, 2);
  });

  test('wrong version: refused before a start, and a package of the wrong version is not installed', async () => {
    const root = folder();
    await installPostgres(installOptions(root, goodComponent()));
    await fs.writeFile(path.join(bin(root), 'postgres.exe'), 'postgres (PostgreSQL) 17.11\n');
    await assert.rejects(checkPostgres(path.join(root, 'postgres'), { component: goodComponent(), run }), { code: 'install_incomplete' });

    const fresh = folder();
    const old = zip(goodEntries('16.4'));
    route = send(old);
    await fails(fresh, installPostgres(installOptions(fresh, componentFor(old, `${base}/p.zip`))), 'wrong_version');
  });

  const stagingOf = (root: string) => path.join(root, 'instance', 'staging');
  const buildsOf = (root: string) => readdirSync(path.join(root, 'postgres')).sort();
  const tree = (root: string) => path.join(root, 'postgres', '17.12-1');
  const checks = (root: string, component = goodComponent()) => checkPostgres(path.join(root, 'postgres'), { component, run });
  const installed = async () => {
    const root = folder();
    await installPostgres(installOptions(root, goodComponent()));
    requests = [];
    return root;
  };
  const fsError = (code: string) => Object.assign(new Error(code), { code });

  test('cleaning removes only this component\'s entries, and never empties the shared staging folder', async () => {
    const root = folder();
    const staging = stagingOf(root);
    const others = ['backup-2026', 'postgres-download-kept', 'postgres-notes', 'restore.zip'];
    const own = path.join(staging, 'postgres-download-0123456789abcdef');
    await fs.mkdir(staging, { recursive: true });
    for (const name of others) await fs.writeFile(path.join(staging, name), 'theirs');
    // Once when installing, and once when the copy is installed already.
    for (const run of ['fresh', 'installed']) {
      await fs.mkdir(path.join(own, 'tree'), { recursive: true });
      await installPostgres(installOptions(root, goodComponent()));
      assert.deepEqual(readdirSync(staging).sort(), others, run);
    }
  });

  test('every file of the package is checked by name and size, and a damaged copy is replaced', async () => {
    const root = await installed();
    const damage: [string, (file: string) => Promise<void>][] = [
      ['bin/libpq.dll', (f) => fs.rm(f)],
      ['lib/plpgsql.dll', (f) => fs.rm(f)],
      ['share/postgres.bki', (f) => fs.rm(f)],
      ['bin/pg_dump.exe', (f) => fs.truncate(f, 3)],
      // A list that has lost a line still names the programs: only its hash shows the loss.
      ['share/redcolumn-files.txt', async (f) => fs.writeFile(f, (await fs.readFile(f, 'utf8')).replace(/^\w+ \d+ lib\/plpgsql\.dll\n/m, ''))],
      ['share/redcolumn-files.txt', (f) => fs.rm(f)],
    ];
    for (const [name, harm] of damage) {
      await harm(path.join(tree(root), name));
      await assert.rejects(checks(root), { code: 'install_incomplete' }, name);
      assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root), name);
      assert.equal(await checks(root), bin(root), name);
      assert.deepEqual(buildsOf(root), ['17.12-1'], name);
    }
    assert.equal(requests.length, damage.length);
  });

  test('a package that does not list the runtime files is refused', async () => {
    for (const name of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'pg_restore.exe']) {
      const root = folder();
      const bytes = zip(withList(entriesOf().filter((e) => e.name !== `bin/${name}`)));
      route = send(bytes);
      await fails(root, installPostgres(installOptions(root, componentFor(bytes, `${base}/p.zip`))), 'install_incomplete');
    }
  });

  test('a version check that could not be made is not proof of damage', async () => {
    const root = await installed();
    for (const failure of [fsError('EACCES'), fsError('UNKNOWN'), Object.assign(new Error('timed out'), { code: null, killed: true }), Object.assign(new Error('ended'), { code: 1, killed: true })]) {
      const failing: Run = async () => {
        throw failure;
      };
      await assert.rejects(installPostgres(installOptions(root, goodComponent(), { run: failing })), { code: 'check_failed' });
      await assert.rejects(checkPostgres(path.join(root, 'postgres'), { component: goodComponent(), run: failing }), { code: 'check_failed' });
    }
    assert.deepEqual(requests, []);
    assert.equal(await checks(root), bin(root));
  });

  /** A program that fails in this way, when it is run from the installed folder. */
  const failingFrom = (root: string, failure: object): Run => async (file, args, options) => {
    if (file.startsWith(tree(root))) throw Object.assign(new Error('failed'), failure);
    return run(file, args, options);
  };
  const FAILURES = [{ code: 3221225781, killed: false }, { code: 'UNKNOWN' }, { code: null, killed: true }];
  /** Other contents of the same size, which the quick check cannot see. */
  const damage = async (file: string) => fs.writeFile(file, 'x'.repeat((await fs.readFile(file)).length));

  test('a PostgreSQL that cannot run, with the files of the package, is not replaced', async () => {
    const root = await installed();
    for (const failure of FAILURES) {
      await assert.rejects(installPostgres(installOptions(root, goodComponent(), { run: failingFrom(root, failure) })), { code: 'check_failed' });
    }
    const odd: Run = async () => 'postgres (PostgreSQL) 17.11';
    await assert.rejects(installPostgres(installOptions(root, goodComponent(), { run: odd })), { code: 'check_failed' });
    assert.deepEqual(requests, []);
  });

  test('a program or library of the right size but damaged is found by its hash, and replaced', async () => {
    for (const name of ['bin/postgres.exe', 'bin/libpq.dll', 'share/postgres.bki']) {
      for (const failure of FAILURES) {
        const root = await installed();
        const file = path.join(tree(root), name);
        const good = readFileSync(file, 'utf8');
        await damage(file);
        let fail = true;
        // It fails only while the damaged copy is there.
        const broken: Run = async (program, args, options) => {
          if (fail && program.startsWith(tree(root))) {
            fail = false;
            throw Object.assign(new Error('failed'), failure);
          }
          return run(program, args, options);
        };
        assert.equal(await installPostgres(installOptions(root, goodComponent(), { run: broken })), bin(root), name);
        assert.equal(readFileSync(file, 'utf8'), good, name);
        assert.equal(requests.length, 1, name);
      }
    }
  });

  test('a damaged postgres.exe that prints something else is replaced', async () => {
    const root = await installed();
    await damage(path.join(bin(root), 'postgres.exe'));
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
    assert.equal(requests.length, 1);
  });

  test('a file that cannot be read while the hashes are compared is not counted as damage', async (t) => {
    const root = await installed();
    const open = fs.open;
    t.mock.method(fs, 'open', async (file: string, flags: string) => {
      if (file.endsWith('libpq.dll')) throw fsError('EACCES');
      return open(file, flags);
    });
    const failing = failingFrom(root, { code: 'UNKNOWN' });
    await assert.rejects(checkPostgres(path.join(root, 'postgres'), { component: goodComponent(), run: failing }), { code: 'check_failed' });
    await assert.rejects(installPostgres(installOptions(root, goodComponent(), { run: failing })), { code: 'check_failed' });
    assert.deepEqual(requests, []);
  });

  test('a list of files that cannot be read is not counted as damage', async () => {
    const root = await installed();
    const list = path.join(tree(root), FILE_LIST);
    await fs.rm(list);
    await fs.mkdir(list); // reading a folder fails, and not because it is missing
    await assert.rejects(installPostgres(installOptions(root, goodComponent())), { code: 'check_failed' });
    assert.deepEqual(requests, []);
  });

  test('a file that cannot be looked at is not counted as damage', async (t) => {
    const root = await installed();
    const stat = fs.stat;
    t.mock.method(fs, 'stat', async (file: string) => {
      if (file.endsWith('postgres.bki')) throw fsError('EACCES');
      return stat(file);
    });
    await assert.rejects(installPostgres(installOptions(root, goodComponent())), { code: 'check_failed' });
    assert.deepEqual(requests, []);
  });

  /** A copy that needs replacing, but still has its programs. */
  const damaged = async () => {
    const root = await installed();
    await fs.rm(path.join(tree(root), 'lib', 'plpgsql.dll'));
    return root;
  };

  test('if the new copy cannot be renamed into place, the old one is put back', async () => {
    const root = await damaged();
    const rename: typeof fs.rename = async (from, to) => {
      if (String(from).endsWith(`${path.sep}tree`)) throw fsError('EIO');
      return fs.rename(from, to);
    };
    await assert.rejects(installPostgres(installOptions(root, goodComponent(), { rename })), { code: 'filesystem' });
    assert.deepEqual(buildsOf(root), ['17.12-1']);
    assert.equal(existsSync(path.join(bin(root), 'pg_dump.exe')), true);
    assert.deepEqual(readdirSync(stagingOf(root)), []);
  });

  test('if the old copy cannot be put back either, it is kept, and restored by the next call', async () => {
    const root = await damaged();
    const rename: typeof fs.rename = async (from, to) => {
      if (to === tree(root)) throw fsError('EIO');
      return fs.rename(from, to);
    };
    await assert.rejects(installPostgres(installOptions(root, goodComponent(), { rename })), { code: 'filesystem' });
    const [aside, ...more] = buildsOf(root);
    assert.match(aside!, /^17\.12-1\.old-[0-9a-f]{16}$/);
    assert.deepEqual(more, []);
    assert.equal(existsSync(path.join(root, 'postgres', aside!, 'bin', 'pg_dump.exe')), true);

    route = (_, response) => response.writeHead(404).end();
    await assert.rejects(installPostgres(installOptions(root, goodComponent())), { code: 'download_failed' });
    assert.deepEqual(buildsOf(root), ['17.12-1']);
    route = send(good);
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
    assert.deepEqual(buildsOf(root), ['17.12-1']);
  });

  test('a rename that a scanner refuses for a moment is tried again, both ways', async () => {
    const root = await damaged();
    const refusals = new Map<string, number>([['old', 0], ['new', 0]]);
    const rename: typeof fs.rename = async (from, to) => {
      const which = from === tree(root) ? 'old' : 'new';
      const so = refusals.get(which)!;
      refusals.set(which, so + 1);
      if (so < 2) throw fsError(so ? 'EBUSY' : 'EPERM');
      return fs.rename(from, to);
    };
    assert.equal(await installPostgres(installOptions(root, goodComponent(), { rename })), bin(root));
    assert.deepEqual([...refusals.values()], [3, 3]);
  });

  test('a folder that stays locked is in use, and is left as it was', async () => {
    const root = await damaged();
    const rename: typeof fs.rename = async () => {
      throw fsError('EACCES');
    };
    await assert.rejects(installPostgres(installOptions(root, goodComponent(), { rename })), { code: 'in_use' });
    assert.deepEqual(buildsOf(root), ['17.12-1']);
    assert.equal(existsSync(path.join(bin(root), 'pg_dump.exe')), true);
  });

  test('copies that were moved aside go once a good one is in place, and nothing else does', async () => {
    const root = await installed();
    const postgres = path.join(root, 'postgres');
    for (const name of ['17.12-1.old-0123456789abcdef', '17.12-1.old-notes', '16.4-1']) await fs.mkdir(path.join(postgres, name));
    await installPostgres(installOptions(root, goodComponent()));
    assert.deepEqual(buildsOf(root), ['16.4-1', '17.12-1', '17.12-1.old-notes']);
  });

  // macOS lets a running program's file be opened for writing, so nothing there tells that it runs.
  const locks = { skip: process.platform === 'darwin' && 'macOS does not lock the file of a running program' };

  /** Runs a copy of Node under the name of one of PostgreSQL's programs, from the installed folder. */
  async function running(root: string): Promise<() => Promise<void>> {
    const program = path.join(bin(root), 'pg_dump.exe');
    await fs.copyFile(process.execPath, program);
    await fs.chmod(program, 0o755);
    const child = spawn(program, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    await once(child, 'spawn');
    return async () => {
      child.kill();
      await exited;
    };
  }

  test('a copy that is running is not replaced, and nothing about it changes', locks, async (t) => {
    const root = await damaged();
    const stop = await running(root);
    t.after(stop);
    const before = readdirSync(tree(root), { recursive: true }).sort();
    await assert.rejects(installPostgres(installOptions(root, goodComponent())), { code: 'in_use' });
    assert.deepEqual(requests, [], 'nothing is downloaded');
    assert.deepEqual(readdirSync(tree(root), { recursive: true }).sort(), before);
    assert.deepEqual(buildsOf(root), ['17.12-1']);
    await stop();
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
  });

  test('a copy that starts running during the download is not replaced', locks, async (t) => {
    const root = await damaged();
    let stop: (() => Promise<void>) | undefined;
    let started: Promise<void> | undefined;
    // The check of the new copy waits until the old one is running.
    const starting: Run = async (file, args, options) => {
      if (file.endsWith('postgres.exe') && !file.startsWith(tree(root))) {
        started = running(root).then((s) => void (stop = s));
        await started;
      }
      return run(file, args, options);
    };
    t.after(() => stop?.());
    await assert.rejects(installPostgres(installOptions(root, goodComponent(), { run: starting })), { code: 'in_use' });
    assert.equal(requests.length, 1);
    assert.deepEqual(buildsOf(root), ['17.12-1']);
    assert.equal(existsSync(path.join(tree(root), 'lib', 'plpgsql.dll')), false, 'still the old copy');
  });

  /** What Windows does with a read-only file, and then with one that is running or that nobody may write. */
  const openAs = (locked: string, then: string) => {
    const open = fs.open;
    return async (file: string, flags: string) => {
      if (flags === 'r+' && file.endsWith(locked)) throw fsError((await fs.stat(file)).mode & 0o200 ? then : 'EPERM');
      return open(file, flags);
    };
  };

  for (const [what, then, code] of [
    ['is running', 'EBUSY', 'in_use'],
    ['may not be opened even so', 'EACCES', 'check_failed'],
  ] as const) {
    test(`a read-only program that ${what} is not replaced, and stays read-only`, async (t) => {
      const root = await damaged();
      const file = path.join(bin(root), 'pg_dump.exe');
      await fs.chmod(file, 0o444);
      t.after(() => fs.chmod(file, 0o644).catch(() => undefined));
      t.mock.method(fs, 'open', openAs('pg_dump.exe', then));
      await assert.rejects(installPostgres(installOptions(root, goodComponent())), { code });
      assert.deepEqual(requests, []);
      assert.deepEqual(buildsOf(root), ['17.12-1']);
      assert.equal((await fs.stat(file)).mode & 0o200, 0);
    });
  }

  test('a copy whose programs cannot be listed is not replaced', async (t) => {
    const root = await damaged();
    const readdir = fs.readdir;
    t.mock.method(fs, 'readdir', async (dir: string, options?: object) => {
      if (dir === bin(root)) throw fsError('EACCES');
      return readdir(dir, options as { withFileTypes: true });
    });
    await assert.rejects(installPostgres(installOptions(root, goodComponent())), { code: 'check_failed' });
    assert.deepEqual(requests, []);
    assert.deepEqual(buildsOf(root), ['17.12-1']);
  });

  test('a running copy whose program is read-only is not replaced', locks, async (t) => {
    const root = await damaged();
    const stop = await running(root);
    const file = path.join(bin(root), 'pg_dump.exe');
    await fs.chmod(file, 0o555);
    t.after(async () => {
      await stop();
      await fs.chmod(file, 0o755).catch(() => undefined);
    });
    await assert.rejects(installPostgres(installOptions(root, goodComponent())), { code: 'in_use' });
    assert.deepEqual(requests, []);
    assert.equal(existsSync(file), true);
  });

  test('a copy that starts running just before it is moved aside is put back', locks, async (t) => {
    const root = await damaged();
    let stop: (() => Promise<void>) | undefined;
    t.after(() => stop?.());
    const rename: typeof fs.rename = async (from, to) => {
      if (from === tree(root) && !stop) stop = await running(root);
      return fs.rename(from, to);
    };
    await assert.rejects(installPostgres(installOptions(root, goodComponent(), { rename })), { code: 'in_use' });
    assert.deepEqual(buildsOf(root), ['17.12-1']);
    assert.equal(existsSync(path.join(tree(root), 'lib', 'plpgsql.dll')), false, 'still the old copy');
  });

  test('a copy that was moved aside and is in use is not deleted', async (t) => {
    const root = await installed();
    const aside = `${tree(root)}.old-0123456789abcdef`;
    await fs.cp(tree(root), aside, { recursive: true });
    const open = fs.open;
    t.mock.method(fs, 'open', async (file: string, flags: string) => {
      if (file.startsWith(aside)) throw fsError('EBUSY');
      return open(file, flags);
    });
    await installPostgres(installOptions(root, goodComponent()));
    assert.equal(existsSync(path.join(aside, 'share', 'postgres.bki')), true);
  });

  test('a program that is busy for a moment is looked at again', async (t) => {
    const root = await damaged();
    let refused = 0;
    const open = fs.open;
    t.mock.method(fs, 'open', async (file: string, flags: string) => {
      if (flags === 'r+' && file === path.join(bin(root), 'libpq.dll') && refused < 2) {
        refused++;
        throw fsError('EBUSY');
      }
      return open(file, flags);
    });
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
    assert.equal(refused, 2);
  });

  test('of several copies moved aside, the first that passes the check is put back', async () => {
    const root = await installed();
    const [broken, whole] = [`${tree(root)}.old-0000000000000000`, `${tree(root)}.old-1111111111111111`];
    await fs.cp(tree(root), broken, { recursive: true });
    await fs.rm(path.join(broken, 'lib', 'plpgsql.dll'));
    await fs.rename(tree(root), whole);
    route = (_, response) => response.writeHead(404).end();
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
    assert.deepEqual(requests, []);
    assert.deepEqual(buildsOf(root), ['17.12-1']);
  });

  test('a copy that cannot be put back does not stop a new one being installed', async () => {
    const root = await installed();
    await fs.rename(tree(root), `${tree(root)}.old-0123456789abcdef`);
    const rename: typeof fs.rename = async (from, to) => {
      if (String(from).includes('.old-')) throw fsError('EIO');
      return fs.rename(from, to);
    };
    assert.equal(await installPostgres(installOptions(root, goodComponent(), { rename })), bin(root));
    assert.equal(requests.length, 1);
    assert.deepEqual(buildsOf(root), ['17.12-1']);
  });

  test('a retry straight after a cancel starts again', async () => {
    const root = folder();
    const stop = new AbortController();
    route = () => undefined;
    const first = installPostgres(installOptions(root, goodComponent(), { signal: stop.signal }));
    stop.abort();
    route = send(good);
    const second = installPostgres(installOptions(root, goodComponent()));
    await assert.rejects(first, { code: 'cancelled' });
    assert.equal(await second, bin(root));
  });

  test('one caller cancelling the work does not cancel another', async () => {
    const root = folder();
    const stop = new AbortController();
    const phases: string[] = [];
    const first = installPostgres(installOptions(root, goodComponent(), { signal: stop.signal, onProgress: (p) => p.phase === 'verify' && stop.abort() }));
    const second = installPostgres(installOptions(root, goodComponent(), { onProgress: (p) => phases.push(p.phase) }));
    const third = installPostgres(installOptions(root, goodComponent()));
    await assert.rejects(first, { code: 'cancelled' });
    assert.deepEqual(await Promise.all([second, third]), [bin(root), bin(root)]);
    assert.equal(requests.length, 2, 'the two share the second download');
    assert.equal(phases.at(-1), 'install');
  });

  test('a second caller that cancels does not take the first one\'s progress with it', async () => {
    const root = folder();
    const phases: string[] = [];
    const shared = (p: { phase: string }) => void phases.push(p.phase);
    const stop = new AbortController();
    const first = installPostgres(installOptions(root, goodComponent(), { onProgress: shared }));
    const second = installPostgres(installOptions(root, goodComponent(), { onProgress: shared, signal: stop.signal }));
    stop.abort();
    await assert.rejects(second, { code: 'cancelled' });
    await first;
    assert.equal(phases.at(-1), 'install');
  });

  test('a progress listener that throws does not fail the installation', async (t) => {
    const logged = t.mock.method(console, 'error', () => undefined);
    const root = folder();
    const throwing = () => {
      throw new Error('no window');
    };
    assert.equal(await installPostgres(installOptions(root, goodComponent(), { onProgress: throwing })), bin(root));
    assert.ok(logged.mock.callCount() > 0);
  });

  test('a listing that has lost a line is refused', async () => {
    const root = folder();
    const short: Run = async (file, args, options) => {
      const printed = await run(file, args, options);
      return args[0] === '-tvf' ? printed.split('\n').slice(1).join('\n') : printed;
    };
    await fails(root, installPostgres(installOptions(root, goodComponent(), { run: short })), 'unsafe_archive');
  });

  test('a file that was listed and is not on the disk after unpacking is refused', async () => {
    const root = folder();
    const losing: Run = async (file, args, options) => {
      const printed = await run(file, args, options);
      if (args[0] === '-xf') await fs.rm(path.join(options.cwd!, 'tree', 'licenses', 'PostgreSQL.txt'));
      return printed;
    };
    await fails(root, installPostgres(installOptions(root, goodComponent(), { run: losing })), 'unpack_failed');
  });

  test('the download and every unpacked file are flushed to the disk', async () => {
    const root = folder();
    const flushed: string[] = [];
    const watched: typeof fs.open = async (...args) => {
      const handle = await fs.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        flushed.push(path.basename(String(args[0])));
        await sync();
      };
      return handle;
    };
    await installPostgres(installOptions(root, goodComponent(), { open: watched }));
    assert.deepEqual(flushed.sort(), ['download.zip', ...unzip(good).map((e) => path.basename(e.name))].sort());
  });

  test('tar is Windows\' own, even when SystemRoot says something odd', async (t) => {
    const saved = process.env.SystemRoot;
    t.after(() => {
      if (saved === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = saved;
    });
    for (const [root, expected] of [
      ['.', 'C:\\Windows'],
      ['\\\\server\\share', 'C:\\Windows'],
      ['D:\\Win', 'D:\\Win'],
    ]) {
      process.env.SystemRoot = root;
      let used: string | undefined;
      const watch: Run = async (file) => {
        used = file;
        throw new Error('not run');
      };
      await fails(folder(), installPostgres(installOptions(folder(), goodComponent(), { tarPath: undefined, run: watch })), 'unpack_failed');
      assert.equal(used, `${expected}\\System32\\tar.exe`, root);
    }
  });

  test('a crash between the two renames of a replacement loses nothing', async () => {
    const root = await damaged();
    assert.equal(await crashed(root, 'between'), 3);
    const [aside, ...more] = buildsOf(root);
    assert.match(aside!, /^17\.12-1\.old-[0-9a-f]{16}$/);
    assert.deepEqual(more, []);

    route = (_, response) => response.writeHead(404).end();
    await assert.rejects(installPostgres(installOptions(root, goodComponent())), { code: 'download_failed' });
    assert.deepEqual(buildsOf(root), ['17.12-1'], 'the old copy is back');
    assert.equal(existsSync(path.join(bin(root), 'pg_dump.exe')), true);
    route = send(good);
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
    assert.deepEqual(buildsOf(root), ['17.12-1']);
  });

  const fullCheck = (root: string) => checkPostgres(path.join(root, 'postgres'), { component: goodComponent(), run, full: true });

  test('the full check finds damage that leaves the size as it was, and installing with it repairs', async () => {
    for (const name of ['share/postgres.bki', 'lib/plpgsql.dll', 'bin/pg_dump.exe']) {
      const root = await installed();
      const file = path.join(tree(root), name);
      const before = readFileSync(file, 'utf8');
      await damage(file);
      assert.equal(await checks(root), bin(root), name);
      await assert.rejects(fullCheck(root), { code: 'install_incomplete' }, name);
      assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root), name);
      assert.deepEqual(requests, [], name);
      assert.equal(await installPostgres(installOptions(root, goodComponent(), { full: true })), bin(root), name);
      assert.equal(readFileSync(file, 'utf8'), before, name);
      assert.equal(requests.length, 1, name);
    }
  });

  test('a full call does not take the answer of a quick one that is running', async () => {
    const root = await installed();
    const file = path.join(tree(root), 'share', 'postgres.bki');
    await damage(file);
    const stop = new AbortController();
    const quick = installPostgres(installOptions(root, goodComponent()));
    const full = [1, 2].map(() => installPostgres(installOptions(root, goodComponent(), { full: true })));
    const cancelled = installPostgres(installOptions(root, goodComponent(), { full: true, signal: stop.signal }));
    stop.abort();
    await assert.rejects(cancelled, { code: 'cancelled' });
    assert.deepEqual(await Promise.all([quick, ...full]), [bin(root), bin(root), bin(root)]);
    assert.equal(requests.length, 1, 'the two full calls share one repair');
    assert.equal(readFileSync(file, 'utf8'), 'catalog');
  });

  test('what has just been unpacked is read, so a file that came out wrong is not installed', async () => {
    const root = folder();
    const spoiling: Run = async (file, args, options) => {
      const printed = await run(file, args, options);
      if (args[0] === '-xf') await damage(path.join(options.cwd!, 'tree', 'share', 'postgres.bki'));
      return printed;
    };
    await fails(root, installPostgres(installOptions(root, goodComponent(), { run: spoiling })), 'install_incomplete');
  });

  test('a folder with too long a path is refused before anything is downloaded', async () => {
    const root = path.join(folder(), 'a'.repeat(100), 'b'.repeat(100));
    await fails(root, installPostgres(installOptions(root, goodComponent())), 'path_too_long');
    assert.deepEqual(requests, []);
  });

  // Only Windows limits a working folder like this.
  test('a program that cannot start in a very long folder fails, and takes nothing down', { skip: process.platform !== 'win32' }, async () => {
    const dir = path.join(folder(), 'a'.repeat(150), 'b'.repeat(150));
    await fs.mkdir(dir, { recursive: true });
    await assert.rejects(defaultRun(process.execPath, ['-e', '0'], { cwd: dir }));
    // The errors of its output streams come after it has failed.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });

  test('a program that cannot be opened, whatever the reason but its absence, is not replaced', async (t) => {
    const root = await damaged();
    const open = fs.open;
    let failure = '';
    t.mock.method(fs, 'open', async (file: string, flags: string) => {
      if (flags === 'r+' && file === path.join(bin(root), 'pg_dump.exe')) throw fsError(failure);
      return open(file, flags);
    });
    for (failure of ['EIO', 'UNKNOWN', 'EMFILE']) {
      await assert.rejects(installPostgres(installOptions(root, goodComponent())), { code: 'check_failed' }, failure);
    }
    assert.deepEqual(requests, []);
    assert.deepEqual(buildsOf(root), ['17.12-1']);
    failure = 'ENOENT'; // gone since it was listed: nothing can be running it
    assert.equal(await installPostgres(installOptions(root, goodComponent())), bin(root));
  });

  test('a cancel while the copies moved aside are looked at puts none of them back', async () => {
    const root = await installed();
    const [broken, whole] = [`${tree(root)}.old-0000000000000000`, `${tree(root)}.old-1111111111111111`];
    await fs.cp(tree(root), broken, { recursive: true });
    await fs.rm(path.join(broken, 'lib', 'plpgsql.dll'));
    await fs.rename(tree(root), whole);
    const stop = new AbortController();
    const cancelling: Run = async (file, args, options) => {
      stop.abort();
      return run(file, args, options);
    };
    await assert.rejects(installPostgres(installOptions(root, goodComponent(), { signal: stop.signal, run: cancelling })), { code: 'cancelled' });
    assert.deepEqual(buildsOf(root), [path.basename(broken), path.basename(whole)]);
  });

  test('a full call puts back the copy that passes the full check, rather than downloading', async () => {
    const root = await installed();
    const [spoiled, whole] = [`${tree(root)}.old-0000000000000000`, `${tree(root)}.old-1111111111111111`];
    await fs.cp(tree(root), spoiled, { recursive: true });
    await damage(path.join(spoiled, 'share', 'postgres.bki'));
    await fs.rename(tree(root), whole);
    assert.equal(await installPostgres(installOptions(root, goodComponent(), { full: true })), bin(root));
    assert.deepEqual(requests, []);
    assert.equal(readFileSync(path.join(tree(root), 'share', 'postgres.bki'), 'utf8'), 'catalog');
  });

  test('putting a copy back is tried again while a scanner refuses it', async () => {
    const root = await installed();
    await fs.rename(tree(root), `${tree(root)}.old-0123456789abcdef`);
    let refused = 0;
    const rename: typeof fs.rename = async (from, to) => {
      if (to === tree(root) && refused < 2) {
        refused++;
        throw fsError('EBUSY');
      }
      return fs.rename(from, to);
    };
    assert.equal(await installPostgres(installOptions(root, goodComponent(), { rename })), bin(root));
    assert.deepEqual(requests, []);
    assert.equal(refused, 2);
  });

  test('an error says what failed by its code and its name in the package, never by a path', async (t) => {
    // As Node words it: the message holds the whole path, and so the user's name.
    const pathError = (code: string, file: unknown) => Object.assign(new Error(`${code}: failed, open '${String(file)}'`), { code });
    const told = async (work: Promise<unknown>, expected: string) => {
      const message = await work.then(
        () => 'it did not fail',
        (err: Error) => err.message,
      );
      assert.equal(message, expected);
    };
    const install = (root: string, extra: Partial<InstallOptions>) => installPostgres(installOptions(root, goodComponent(), extra));

    const noTar: Run = async (file) => {
      throw pathError('EACCES', file);
    };
    await told(install(folder(), { run: noTar }), 'unpack_failed: tar -tf: EACCES');
    const printing: Run = async (file, args, options) => (path.basename(file) === 'postgres.exe' ? `cannot read ${file}` : run(file, args, options));
    await told(install(folder(), { run: printing }), 'wrong_version: bin/postgres.exe: version not recognised');
    const full: typeof fs.open = async (file) => {
      throw pathError('ENOSPC', file);
    };
    await told(install(folder(), { open: full }), 'disk_full: ENOSPC');
    const broken: typeof fs.rename = async (from) => {
      throw pathError('EIO', from);
    };
    await told(install(folder(), { rename: broken }), 'filesystem: EIO');
    const locked: typeof fs.rename = async (from) => {
      throw pathError('EACCES', from);
    };
    await told(install(await damaged(), { rename: locked }), 'in_use: 17.12-1: EACCES');

    const root = await installed();
    const noRun: Run = async (file) => {
      throw pathError('EACCES', file);
    };
    await told(install(root, { run: noRun }), 'check_failed: bin/postgres.exe: EACCES');
    const empty = folder();
    await told(checks(empty), `install_incomplete: ${FILE_LIST}: ENOENT`);
    const stat = fs.stat;
    const stats = t.mock.method(fs, 'stat', async (file: string) => {
      if (file.endsWith('postgres.bki')) throw pathError('EACCES', file);
      return stat(file);
    });
    await told(checks(root), 'check_failed: share/postgres.bki: EACCES');
    stats.mock.restore();

    const spoiled = await damaged();
    const open = fs.open;
    t.mock.method(fs, 'open', async (file: string, flags: string) => {
      if (flags === 'r+' && file.endsWith('pg_dump.exe')) throw pathError('EPERM', file);
      return open(file, flags);
    });
    await told(install(spoiled, {}), 'check_failed: bin/pg_dump.exe: EPERM');
  });
}

if (process.env.CRASH) void crash();
else tests();
