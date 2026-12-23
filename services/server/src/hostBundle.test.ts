// The server as the desktop app ships it (apps/desktop/scripts/build-host.mjs), built into an empty
// folder outside the repository, where it has no workspace and no node_modules to fall back on, and
// run by plain Node against a real Postgres.
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPool } from './db.ts';
import { blankPdf } from './testSupport.ts';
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

/** This process's environment without what would change how the bundle runs or what it connects to. */
function cleanEnv(): NodeJS.ProcessEnv {
  const changes = /^(NODE_|PG|DATABASE_URL$|PDFIUM_WASM_PATH$|MIGRATIONS_DIR$|WEB_DIST_DIR$|AUTO_MIGRATE$)/i;
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !changes.test(name)));
}

describe('the bundled server (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_bundle_${randomBytes(4).toString('hex')}`;
  let root: string;
  let host: string;
  let databaseUrl: string;
  let server: ChildProcess | undefined;
  let base: string;
  let output = '';

  before(async () => {
    root = makeTempDir('rc-host-bundle-');
    host = join(root, 'host');
    await promisify(execFile)(process.execPath, [BUILD, `--out=${host}`]);

    const admin = createPool(DATABASE_URL!);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    databaseUrl = url.toString();

    server = spawn(process.execPath, [join(host, 'dist', 'hosted.mjs')], {
      cwd: root,
      env: { ...cleanEnv(), DATABASE_URL: databaseUrl, HOST: '127.0.0.1', PORT: '0', BLOB_DIR: join(root, 'blobs'), COOKIE_SECURE: 'false' },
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
    const child = spawn(process.execPath, [join(host, 'dist', 'host-admin.mjs')], { cwd: root, env: cleanEnv() });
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
});
