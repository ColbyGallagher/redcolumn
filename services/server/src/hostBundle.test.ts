// The server as the desktop app ships it (apps/desktop/scripts/build-host.mjs), built into an empty
// folder outside the repository, where it has no workspace and no node_modules to fall back on, and
// run by plain Node against a real Postgres.
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPool } from './db.ts';
import { blankPdf } from './testSupport.ts';
import { bareImports, checkNativeImports, copyMigrations } from '../../../apps/desktop/scripts/host-files.mjs';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const desktop = new URL('../../../apps/desktop/', import.meta.url);
const BUILD = fileURLToPath(new URL('scripts/build-host.mjs', desktop));
const VERSION = (JSON.parse(readFileSync(new URL('package.json', desktop), 'utf8')) as { version: string }).version;
const ADMIN = { email: 'ada@northbridge.example', name: 'Ada', password: 'fictional-admin-Secret-73' };
const SIZES = [
  { width: 612, height: 792 },
  { width: 842, height: 595 },
];
const MIGRATIONS = new URL('../migrations/', import.meta.url);
// Every name the server or its libraries could look for outside the bundle.
const DECOYS = [
  'bufferutil',
  'utf-8-validate',
  'pg-native',
  'pg-cloudflare',
  '@node-rs/argon2',
  '@node-rs/argon2-win32-x64-msvc',
  '@node-rs/argon2-linux-x64-gnu',
  '@node-rs/argon2-wasm32-wasi',
];

/** This process's environment without what would change how the bundle runs or what it connects to. */
function cleanEnv(): NodeJS.ProcessEnv {
  const changes = /^(NODE_|NAPI_|PG|DATABASE_URL$|PDFIUM_WASM_PATH$|MIGRATIONS_DIR$|WEB_DIST_DIR$|AUTO_MIGRATE$)/i;
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !changes.test(name)));
}

describe('building the bundle', () => {
  it('writes migrations with LF line endings', () => {
    const dir = makeTempDir('rc-host-sql-');
    try {
      writeFileSync(join(dir, '0001_first.sql'), 'CREATE TABLE a (\r\n  id int\r\n);\r\n');
      writeFileSync(join(dir, 'notes.txt'), 'not a migration');
      copyMigrations(dir, join(dir, 'out'));
      assert.deepEqual(readdirSync(join(dir, 'out')), ['0001_first.sql']);
      assert.equal(readFileSync(join(dir, 'out', '0001_first.sql'), 'utf8'), 'CREATE TABLE a (\n  id int\n);\n');
    } finally {
      removeTempDir(dir);
    }
  });

  async function parser(): Promise<(code: string) => unknown> {
    const vite = pathToFileURL(fileURLToPath(new URL('../../../apps/web/node_modules/vite/dist/node/index.js', import.meta.url))).href;
    return ((await import(vite)) as { parseAst: (code: string) => unknown }).parseAst;
  }

  it('sees each import of a module that is neither relative nor part of Node', async () => {
    const parseAst = await parser();
    const code = [
      "import a from 'alpha';",
      "export * from 'beta';",
      "import { readFile } from 'node:fs';",
      "const b = __require('gamma'), c = __require('fs'), d = require('./near.node');",
      "const e = createRequire(import.meta.url)('delta');",
      'await import(`epsilon`);',
      "const text = 'require(\"not-code\")'; // require('a-comment')",
    ].join('\n');
    assert.deepEqual(bareImports(code, parseAst).sort(), ['alpha', 'beta', 'delta', 'epsilon', 'gamma']);
  });

  it('sees a module that is loaded or resolved in a roundabout way', async () => {
    const parseAst = await parser();
    const cases = {
      "require.resolve('alpha');": 'alpha',
      "__require.resolve('alpha');": 'alpha',
      "createRequire(import.meta.url).resolve('alpha');": 'alpha',
      "var load = createRequire(import.meta.url); load('alpha');": 'alpha',
      "var load = createRequire(import.meta.url); load.resolve('alpha');": 'alpha',
      "let load; load = createRequire(import.meta.url); load('alpha');": 'alpha',
      "const load = require; load('alpha');": 'alpha',
      "import { createRequire as make } from 'node:module'; const load = make(import.meta.url); load('alpha');": 'alpha',
      "const { createRequire: make } = __require('module'); make(import.meta.url)('alpha');": 'alpha',
      "const make = process.getBuiltinModule('module').createRequire; make(import.meta.url)('alpha');": 'alpha',
      "process.getBuiltinModule('module').createRequire(import.meta.url)('alpha');": 'alpha',
      "process.getBuiltinModule('module')['createRequire'](import.meta.url)('alpha');": 'alpha',
      "process.getBuiltinModule('module')._load('alpha');": 'alpha',
      "process.mainModule.require('alpha');": 'alpha',
      "import.meta.resolve('alpha');": 'alpha',
      'await import(name);': 'import(name)',
      'require(name);': 'require(name)',
      'require.resolve(`al${pha}`);': 'require.resolve(`al${pha}`)',
      "var load = createRequire(import.meta.url); load('al' + 'pha');": "load('al' + 'pha')",
      'import.meta.resolve(name);': 'import.meta.resolve(name)',
    };
    for (const [code, expected] of Object.entries(cases)) assert.deepEqual(bareImports(code, parseAst), [expected], code);

    const fine = [
      "require.resolve('node:fs'); import.meta.resolve('./near.mjs'); path.resolve(name); Promise.resolve(name);",
      // Comparing with a loading function does not make another name one.
      'var same = other === require; other(name);',
      'other !== require; other(name);',
      'createRequire(filePath === "node:repl" ? process.cwd() + sep : filePath).resolve(origin);',
    ];
    for (const code of fine) assert.deepEqual(bareImports(code, parseAst), [], code);
  });

  it('sees the less usual ways of loading a module', async () => {
    const parseAst = await parser();
    const cases = {
      "(0, require)('alpha');": 'alpha',
      "const load = (0, require); load('alpha');": 'alpha',
      "require.call(null, 'alpha');": 'alpha',
      "require.apply(null, ['alpha']);": 'alpha',
      "module.require.call(module, 'alpha');": 'alpha',
      'require.apply(null, args);': 'require.apply(null, args)',
      "const { resolve } = require; resolve('alpha');": 'alpha',
      "const { resolve: find } = import.meta; find('alpha');": 'alpha',
      "new Worker('alpha');": 'alpha',
      "new threads.Worker('alpha', { eval: true });": 'alpha',
      'new Worker(file);': 'new Worker(file)',
      "process.dlopen(module, 'alpha');": 'alpha',
    };
    for (const [code, expected] of Object.entries(cases)) assert.deepEqual(bareImports(code, parseAst), [expected], code);
    const fine = "new Worker('./near.mjs'); process.dlopen(module, './near.node'); fn.call(null, 'alpha'); (0, other)('alpha');";
    assert.deepEqual(bareImports(fine, parseAst), []);
  });

  it('lets through a load on the allow list, whether its name is written out or worked out', async () => {
    const parseAst = await parser();
    // A function of the code's own that happens to share a loading function's name.
    const code = "const load = require; function f(load) { load('alpha'); load(name); }";
    assert.deepEqual(bareImports(code, parseAst), ['alpha', 'load(name)']);
    assert.deepEqual(bareImports(code, parseAst, new Set(["load('alpha')", 'load(name)'])), []);
  });

  /** A 64-bit Windows library: headers, one section, and a table of imports and of delay-loaded ones. */
  function library(imports: string[], delayed: string[] = []): Buffer {
    const file = Buffer.alloc(0x1000);
    const [pe, optional, section, raw, address] = [0x40, 0x58, 0x58 + 240, 0x200, 0x2000];
    file.writeUInt32LE(pe, 0x3c);
    file.write('PE\0\0', pe, 'latin1');
    file.writeUInt16LE(1, pe + 6);
    file.writeUInt16LE(240, pe + 20);
    file.writeUInt16LE(0x20b, optional);
    file.writeUInt32LE(0xe00, section + 8);
    file.writeUInt32LE(address, section + 12);
    file.writeUInt32LE(0xe00, section + 16);
    file.writeUInt32LE(raw, section + 20);
    let at = raw;
    let name = raw + 0x800;
    for (const [directory, names, stride, nameAt] of [[1, imports, 20, 12], [13, delayed, 32, 4]] as const) {
      if (!names.length) continue;
      file.writeUInt32LE(address + at - raw, optional + 112 + directory * 8);
      for (const text of names) {
        file.writeUInt32LE(address + name - raw, at + nameAt);
        name += file.write(`${text}\0`, name, 'latin1');
        at += stride;
      }
      at += stride;
    }
    return file;
  }

  it('fails for a native file that imports more than a PC with the PostgreSQL package has', () => {
    const dir = makeTempDir('rc-host-imports-');
    mkdirSync(join(dir, 'node_modules'));
    const check = (file: string, bytes: Buffer) => {
      writeFileSync(join(dir, 'node_modules', file), bytes);
      try {
        checkNativeImports(dir);
      } finally {
        rmSync(join(dir, 'node_modules', file));
      }
    };
    const known = ['KERNEL32.dll', 'ntdll.dll', 'api-ms-win-crt-heap-l1-1-0.dll', 'VCRUNTIME140.dll', 'VCRUNTIME140_1.dll'];
    try {
      check('addon.node', library(known, ['node.exe']));
      assert.throws(() => check('addon.node', library([...known, 'MSVCP140.dll'])), /addon\.node imports msvcp140\.dll\b/);
      assert.throws(() => check('addon.node', library(known, ['other.dll'])), /addon\.node imports other\.dll\b/);
      assert.throws(() => check('helper.dll', library(['libcrypto-3-x64.dll'])), /helper\.dll imports libcrypto-3-x64\.dll\b/);
    } finally {
      removeTempDir(dir);
    }
  });

  it('says which platforms it knows when asked for another', async () => {
    const dir = makeTempDir('rc-host-arch-');
    try {
      await assert.rejects(
        promisify(execFile)(process.execPath, [BUILD, `--out=${join(dir, 'host')}`, '--arch=ia32']),
        /cannot be bundled for [a-z0-9]+-ia32\. It can be for win32-x64,/,
      );
    } finally {
      removeTempDir(dir);
    }
  });
});

describe('the bundled server (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_bundle_${randomBytes(4).toString('hex')}`;
  let root: string;
  let host: string;
  let databaseUrl: string;
  let server: ChildProcess | undefined;
  let base: string;
  let output = '';
  /** Every decoy that runs adds its name to this file. */
  let loaded: string;
  let decoy: string;

  /** Puts a module of each name in a node_modules folder above the bundle. */
  function plantDecoys() {
    loaded = join(root, 'loaded.txt');
    const source = (name: string) => `require('node:fs').appendFileSync(${JSON.stringify(loaded)}, ${JSON.stringify(`${name}\n`)});\n`;
    for (const name of DECOYS) {
      const dir = join(root, 'node_modules', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'index.js'), source(name));
    }
    decoy = join(root, 'decoy.cjs');
    writeFileSync(decoy, source('NAPI_RS_NATIVE_LIBRARY_PATH'));
  }

  before(async () => {
    root = makeTempDir('rc-host-bundle-');
    host = join(root, 'host');
    await promisify(execFile)(process.execPath, [BUILD, `--out=${host}`]);
    plantDecoys();

    const admin = createPool(DATABASE_URL!);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    databaseUrl = url.toString();

    server = spawn(process.execPath, [join(host, 'dist', 'hosted.mjs')], {
      cwd: root,
      env: {
        ...cleanEnv(),
        DATABASE_URL: databaseUrl,
        HOST: '127.0.0.1',
        PORT: '0',
        BLOB_DIR: join(root, 'blobs'),
        COOKIE_SECURE: 'false',
        // Blank is not set.
        PDFIUM_WASM_PATH: '  ',
        NAPI_RS_NATIVE_LIBRARY_PATH: decoy,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout!.on('data', (chunk) => (output += String(chunk)));
    server.stderr!.on('data', (chunk) => (output += String(chunk)));
    const deadline = Date.now() + 30_000;
    let address: RegExpExecArray | null = null;
    while (!(address = /"address":"(http:[^"]+)"/.exec(output))) {
      assert.equal(server.exitCode, null, `the server ended:\n${output}`);
      assert.ok(Date.now() < deadline, `the server did not listen:\n${output}`);
      await sleep(50);
    }
    base = address[1]!;
  });

  after(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    if (DATABASE_URL) {
      const admin = createPool(DATABASE_URL);
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
    }
    if (root) removeTempDir(root);
  });

  it('has nothing to resolve from outside its folder', () => {
    const resolve = createRequire(join(host, 'dist', 'hosted.mjs')).resolve;
    for (const name of ['fastify', 'pg', '@embedpdf/pdfium', '@nb/pdf-core/inspect']) assert.throws(() => resolve(name), name);
  });

  /** Runs one admin task through the bundled entry. */
  async function hostAdmin(request: object): Promise<Record<string, unknown>> {
    const env = { ...cleanEnv(), NAPI_RS_FORCE_WASI: 'true' };
    const child = spawn(process.execPath, [join(host, 'dist', 'host-admin.mjs')], { cwd: root, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.stdin.end(JSON.stringify(request));
    const [code] = await once(child, 'close');
    assert.equal(code, 0, `${stdout}\n${stderr}`);
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  it('migrates an empty database, signs in an admin it made, and reads the pages of an upload', async () => {
    // The server migrated on its way up; the admin entry finds the same migrations.
    const status = await hostAdmin({ task: 'migrationStatus', databaseUrl });
    assert.equal(status.state, 'current');
    assert.ok((status.applied as string[]).length > 0);
    await hostAdmin({ task: 'createAdmin', databaseUrl, ...ADMIN });

    const config = (await (await fetch(`${base}/config.json`)).json()) as { version: string };
    assert.equal(config.version, VERSION);

    const login = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ email: ADMIN.email, password: ADMIN.password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

    async function call(method: string, path: string, body?: object | Buffer) {
      const raw = Buffer.isBuffer(body);
      const res = await fetch(`${base}/api/projects${path}`, {
        method,
        headers: {
          cookie,
          origin: base,
          ...(body === undefined ? {} : { 'content-type': raw ? 'application/octet-stream' : 'application/json' }),
          ...(raw ? { 'x-upload-offset': '0' } : {}),
        },
        body: body === undefined ? undefined : raw ? new Uint8Array(body) : JSON.stringify(body),
      });
      const json = (await res.json()) as Record<string, any>;
      assert.ok(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
      return json;
    }

    const projectId = (await call('POST', '', { name: 'Harbour Bridge' })).project.id as string;
    const pdf = blankPdf(SIZES);
    const created = await call('POST', `/${projectId}/uploads`, {
      filename: 'S-200.pdf',
      totalBytes: pdf.byteLength,
      expectedSha256: createHash('sha256').update(pdf).digest('hex'),
      documentNumber: 'S-200',
      revisionLabel: 'A',
    });
    const upload = `/${projectId}/uploads/${created.uploadId as string}`;
    await call('PUT', `${upload}/chunks`, pdf);
    const { documentId, revisionId } = await call('POST', `${upload}/complete`);

    const path = `/${projectId}/documents/${documentId as string}/revisions/${revisionId as string}`;
    let revision = await call('GET', path);
    for (const deadline = Date.now() + 15_000; ['pending', 'processing'].includes(revision.processingStatus) && Date.now() < deadline; ) {
      await sleep(100);
      revision = await call('GET', path);
    }
    assert.equal(revision.processingStatus, 'ready', `${revision.processingError as string}\n${output}`);
    assert.deepEqual(
      revision.pages.map((page: { width: number; height: number }) => ({ width: page.width, height: page.height })),
      SIZES,
    );
  });

  it('ships each migration with LF line endings and otherwise as it is', () => {
    const names = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));
    assert.deepEqual(readdirSync(join(host, 'migrations')).sort(), names.sort());
    for (const name of names) {
      const shipped = readFileSync(join(host, 'migrations', name), 'utf8');
      assert.ok(!shipped.includes('\r'), name);
      assert.equal(shipped, readFileSync(new URL(name, MIGRATIONS), 'utf8').replaceAll('\r\n', '\n'), name);
    }
  });

  it('loads no module from a node_modules folder above it', async () => {
    // pg asks for pg-native only when told to, and then there is none.
    const env = { ...cleanEnv(), NODE_PG_FORCE_NATIVE: '1' };
    const admin = promisify(execFile)(process.execPath, [join(host, 'dist', 'host-admin.mjs')], { cwd: root, env, timeout: 30_000 });
    admin.child.stdin!.end('{}');
    const ended = await admin.then(() => '', (err: Error) => err.message);
    // The server and the admin tasks above ran with the decoys there too.
    assert.equal(existsSync(loaded) ? readFileSync(loaded, 'utf8') : '', '');
    assert.match(ended, /Cannot find module 'pg-native'/);
  });

  /** Runs a bundled server that is expected to end without listening. */
  function startRefused(bundle: string, env: NodeJS.ProcessEnv) {
    return promisify(execFile)(process.execPath, [join(bundle, 'dist', 'hosted.mjs')], {
      cwd: root,
      env: { ...cleanEnv(), DATABASE_URL: databaseUrl, HOST: '127.0.0.1', PORT: '0', BLOB_DIR: join(root, 'blobs'), ...env },
      timeout: 30_000,
    });
  }

  it('does not start with a PDFIUM_WASM_PATH it cannot use', async () => {
    const empty = join(root, 'empty.wasm');
    writeFileSync(empty, '');
    for (const path of [join(root, 'absent.wasm'), empty]) {
      await assert.rejects(startRefused(host, { PDFIUM_WASM_PATH: path }), /Cannot load PDFium from/, path);
    }
  });

  it('does not start without the PDFium it ships with', async () => {
    const copy = join(root, 'without-pdfium');
    cpSync(host, copy, { recursive: true });
    rmSync(join(copy, 'pdfium.wasm'));
    await assert.rejects(startRefused(copy, {}), /Cannot load PDFium from .*pdfium\.wasm/);
  });
});
