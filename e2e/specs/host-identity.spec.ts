// A hosted server that changes its address while changes are waiting to be sent (desktop only),
// against a real redcolumn server. Skipped unless E2E_DATABASE_URL names an empty-or-used Postgres
// database the server may migrate, such as a throwaway container. A relay with the host's key stands
// for the hosted server's TLS, on 127.0.0.1: its three ports are its three addresses, and the one it
// has just left is taken by another computer's key.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import { promisify } from 'node:util';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createHostKey, issueCertificate } from '../../apps/desktop/src/host/certificate.ts';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';

/** The part of the desktop bridge used here (apps/web/src/desktop/host.ts). */
interface Bridge {
  redcolumn: {
    servers: {
      signIn(server: string): Promise<unknown>;
      list(): Promise<{ selectedOrigin: string | null; servers: { hostId: string | null; user: { email: string } | null }[] }>;
    };
  };
}

const DATABASE_URL = process.env.E2E_DATABASE_URL;
const ROOT = resolve(import.meta.dirname, '../..');
const PASSWORD = 'correct horse battery staple';

const hostIdOf = (key: string) => createHash('sha256').update(createPublicKey(key).export({ type: 'spki', format: 'der' })).digest('base64url');

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/**
 * TLS with `key` on `port`, passed on to the server at `to`. With no `to`, another computer: it
 * keeps whatever anyone sends it, which must be nothing.
 */
async function listenAs(key: string, port: number, to: number | null) {
  const sockets = new Set<Socket>();
  const received: Buffer[] = [];
  const cert = issueCertificate({ privateKey: key, names: [], addresses: ['127.0.0.1'], now: new Date() });
  const server = createTlsServer({ key, cert }, (socket) => {
    socket.on('error', () => {});
    if (to === null) return void socket.on('data', (data: Buffer) => received.push(data));
    const upstream = connect(to, '127.0.0.1');
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  return {
    received,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}

/** services/server on a plain port of its own, with an administrator. */
async function startRedcolumn(blobDir: string, email: string): Promise<{ port: number; child: ChildProcess }> {
  const port = await freePort();
  const env = {
    ...process.env,
    DATABASE_URL: DATABASE_URL!,
    HOST: '127.0.0.1',
    PORT: String(port),
    BLOB_DIR: blobDir,
    TOTP_ENCRYPTION_KEY: randomUUID(),
    REDCOLUMN_ADMIN_PASSWORD: PASSWORD,
  };
  const output: string[] = [];
  const child = spawn(process.execPath, ['services/server/src/index.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', (data) => output.push(String(data)));
  child.stderr!.on('data', (data) => output.push(String(data)));
  await expect
    .poll(async () => (await fetch(`http://127.0.0.1:${port}/readyz`).catch(() => null))?.status, { timeout: 60_000 })
    .toBe(200)
    .catch((err: unknown) => {
      child.kill();
      throw new Error(`The server did not start: ${output.join('')}`, { cause: err });
    });
  await promisify(execFile)(process.execPath, ['services/server/src/cli.ts', 'create-admin', '--email', email, '--name', 'Alex Example'], { cwd: ROOT, env });
  return { port, child };
}

/** The app on this profile folder, which keeps everything between one start and the next. */
async function launch(profile: string) {
  const app = await electron.launch({
    cwd: join(ROOT, 'apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '' },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('.menubar', { timeout: 30_000 });
  const close = async () => {
    const proc = app.process();
    const exited = proc.exitCode !== null ? Promise.resolve() : new Promise<void>((done) => proc.once('exit', () => done()));
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
    if (proc.exitCode === null) proc.kill();
  };
  return { app, page, close };
}

async function drawingPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([842, 595]).drawText('ROOF FRAMING PLAN  S-101', { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

const synced = (page: Page) => page.locator('.sync-status[data-sync-state="synced"]');
const markupCount = (page: Page) => page.evaluate(() => window.__nb.tools.store.all().length);

async function openRevision(page: Page, project: string): Promise<void> {
  await page.getByRole('button', { name: 'Show projects' }).click();
  await page.locator('.server-project-row', { hasText: project }).click();
  await page.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('.sync-status')).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(() => !!window.__nb.tools.store);
}

async function drawRect(page: Page, at: number): Promise<void> {
  const before = await markupCount(page);
  await page.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await page.locator('.pane canvas').first().boundingBox())!;
  await page.mouse.move(box.x + box.width * at, box.y + box.height * at);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * (at + 0.08), box.y + box.height * (at + 0.06), { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => markupCount(page)).toBe(before + 1);
}

test('a hosted server changes address with changes waiting: each is sent once, by the same person', async () => {
  test.skip(test.info().project.name !== 'desktop', 'hosted servers belong to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.setTimeout(300_000);
  const key = createHostKey();
  const otherKey = createHostKey();
  const email = `alex-${randomUUID().slice(0, 8)}@example.test`;
  const project = `Quay Offices ${randomUUID().slice(0, 6)}`;
  const profile = makeTempDir('rc-e2e-host-');
  const blobDir = makeTempDir('rc-e2e-blobs-');
  const server = await startRedcolumn(blobDir, email);
  const [portA, portB, portC] = [await freePort(), await freePort(), await freePort()];
  const origin = (port: number) => `https://127.0.0.1:${port}`;
  writeFileSync(
    join(profile, 'servers.json'),
    JSON.stringify({
      servers: [],
      selectedOrigin: origin(portA),
      hosted: [{ hostId: hostIdOf(key), address: `127.0.0.1:${portA}`, addresses: [portA, portB, portC].map((port) => `127.0.0.1:${port}`) }],
    }),
  );

  let host: Awaited<ReturnType<typeof listenAs>> | null = await listenAs(key, portA, server.port);
  let other: Awaited<ReturnType<typeof listenAs>> | null = null;
  const sentToOthers: Buffer[] = [];
  let at = portA;
  const goOffline = async () => {
    await host?.close();
    host = null;
  };
  /** The host comes back at `port`, and another computer has the address it left. */
  const comeBackAt = async (port: number) => {
    if (other) sentToOthers.push(...other.received);
    await other?.close();
    other = await listenAs(otherKey, at, null);
    at = port;
    host = await listenAs(key, port, server.port);
  };
  let running: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    running = await launch(profile);
    let { app, page } = running;
    // The browser a person would sign in with, played by the main process against the plain port.
    await app.evaluate(
      ({ shell }, { port, email, password }) => {
        shell.openExternal = async (url: string) => {
          const asked = new URL(url);
          const form = new URLSearchParams([...asked.searchParams, ['email', email], ['password', password]]);
          const res = await fetch(`http://127.0.0.1:${port}/auth/desktop/authorize`, { method: 'POST', body: form, redirect: 'manual' });
          await fetch(res.headers.get('location')!);
        };
      },
      { port: server.port, email, password: PASSWORD },
    );
    await page.evaluate((o) => (window as unknown as Bridge).redcolumn.servers.signIn(o), `host:${hostIdOf(key)}`);
    await page.reload();
    await page.waitForSelector('.menubar');

    await page.getByRole('button', { name: 'Show projects' }).click();
    await page.getByRole('button', { name: 'New project' }).last().click();
    await page.getByLabel('Project name').fill(project);
    await page.getByRole('button', { name: 'Create project' }).click();
    await page.locator('.server-project-row', { hasText: project }).click();
    await page.getByTestId('add-pdf-input').setInputFiles({ name: 'S-101 roof.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
    await expect(page.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' }).click();
    await expect(synced(page)).toBeVisible({ timeout: 30_000 });
    await drawRect(page, 0.2);
    await expect(synced(page)).toBeVisible();

    // The address changes under a running app.
    await goOffline();
    await expect(synced(page)).toHaveCount(0);
    await drawRect(page, 0.35);
    await comeBackAt(portB);
    await expect(synced(page)).toBeVisible({ timeout: 90_000 });
    expect((await page.evaluate(() => (window as unknown as Bridge).redcolumn.servers.list())).selectedOrigin).toBe(origin(portB));

    // And again while the app is closed, with changes it has not sent: to an address the document
    // was never opened at.
    await goOffline();
    await expect(synced(page)).toHaveCount(0);
    await drawRect(page, 0.5);
    await drawRect(page, 0.65);
    // Time for the changes to reach the device before the app goes.
    await page.waitForTimeout(1000);
    await running.close();
    await comeBackAt(portC);

    running = await launch(profile);
    ({ app, page } = running);
    await openRevision(page, project);
    await expect(synced(page)).toBeVisible({ timeout: 90_000 });
    await expect.poll(() => markupCount(page)).toBe(4);
    await expect(page.locator('.sync-rejected-toggle')).toHaveCount(0);
    const state = await page.evaluate(() => (window as unknown as Bridge).redcolumn.servers.list());
    expect(state.selectedOrigin).toBe(origin(portC));
    expect(state.servers.map((s) => [s.hostId, s.user?.email])).toEqual([[hostIdOf(key), email]]);

    // What the server has: four markups, each made once, all by one person.
    const login = await fetch(`http://127.0.0.1:${server.port}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const get = async (path: string) => (await fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { cookie } })).json();
    const { user } = (await get('/auth/me')) as { user: { id: string } };
    const { projects } = (await get('/api/sessions')) as { projects: { id: string; name: string }[] };
    const projectId = projects.find((p) => p.name === project)!.id;
    const { entries } = (await get(`/api/projects/${projectId}/register`)) as { entries: { markupId: string; authorId: string }[] };
    expect(new Set(entries.map((e) => e.markupId)).size).toBe(4);
    expect(entries.map((e) => e.authorId)).toEqual(Array(4).fill(user.id));

    if (other) sentToOthers.push(...(other as Awaited<ReturnType<typeof listenAs>>).received);
    expect(Buffer.concat(sentToOthers).toString()).toBe('');
  } finally {
    await running?.close();
    await goOffline();
    await (other as Awaited<ReturnType<typeof listenAs>> | null)?.close();
    server.child.kill();
    for (const dir of [profile, blobDir]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
      } catch (err) {
        console.warn(`Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
});
