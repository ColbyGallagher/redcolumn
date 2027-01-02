// A hosted server that changes its address while changes are waiting to be sent (desktop only),
// against a real redcolumn server. Skipped unless E2E_DATABASE_URL names an empty-or-used Postgres
// database the server may migrate, such as a throwaway container. A relay with the host's key stands
// for the hosted server's TLS, on 127.0.0.1: its three ports are its three addresses, and the one it
// has just left is taken by another computer's key. The second test signs in to such a server on the
// app's own screen, with two-factor on.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import { promisify } from 'node:util';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createHostKey, issueCertificate } from '../../apps/desktop/src/host/certificate.ts';
import { base32Decode, totpCode } from '../../services/server/src/totp.ts';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';
import { offerSides } from '../support/sides';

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
async function startRedcolumn(blobDir: string, email: string, settings: NodeJS.ProcessEnv = {}): Promise<{ port: number; child: ChildProcess }> {
  const port = await freePort();
  const env = {
    ...process.env,
    DATABASE_URL: DATABASE_URL!,
    HOST: '127.0.0.1',
    PORT: String(port),
    BLOB_DIR: blobDir,
    TOTP_ENCRYPTION_KEY: randomUUID(),
    REDCOLUMN_ADMIN_PASSWORD: PASSWORD,
    ...settings,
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

/** The browser a person would sign in with, played by the main process against the plain port. */
function browserSignsIn(app: Awaited<ReturnType<typeof launch>>['app'], port: number, email: string): Promise<void> {
  return app.evaluate(
    ({ shell }, { port, email, password }) => {
      shell.openExternal = async (url: string) => {
        const asked = new URL(url);
        const form = new URLSearchParams([...asked.searchParams, ['email', email], ['password', password]]);
        const res = await fetch(`http://127.0.0.1:${port}/auth/desktop/authorize`, { method: 'POST', body: form, redirect: 'manual' });
        await fetch(res.headers.get('location')!);
      };
    },
    { port, email, password: PASSWORD },
  );
}

const synced = (page: Page) => page.locator('.sync-status[data-sync-state="synced"]');
const markupCount = (page: Page) => page.evaluate(() => window.__nb.tools.store.all().length);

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
    await browserSignsIn(app, server.port, email);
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
    // The project's view tab was behind the drawing, which is not opened again: it is the one selected.
    await expect(page.locator('.doc-tab.view-tab', { hasText: project })).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
    await page.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' }).click();
    await expect(page.locator('.sync-status')).toBeVisible({ timeout: 30_000 });
    await page.waitForFunction(() => !!window.__nb.tools.store);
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

/** Turns two-factor on for this account, as Account security would, and returns its secret. */
async function turnOnTwoFactor(port: number, email: string): Promise<Buffer> {
  const at = `http://127.0.0.1:${port}`;
  let cookie = '';
  const post = async (path: string, body: object) => {
    const res = await fetch(`${at}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
    expect(res.status, path).toBe(200);
    cookie ||= res.headers.get('set-cookie')!.split(';')[0]!;
    return res.json();
  };
  await post('/auth/login', { email, password: PASSWORD });
  const { secret } = (await post('/api/auth/totp/setup', { password: PASSWORD })) as { secret: string };
  const key = base32Decode(secret)!;
  // The step before this one, so that the code for now has not been used when signing in.
  await post('/api/auth/totp/confirm', { code: totpCode(key, Date.now() - 30_000) });
  return key;
}

test('on a server, a project’s Process tab, Notifications and members answer from that server', async () => {
  test.skip(test.info().project.name !== 'desktop', 'in a browser the page and the server are one address');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.setTimeout(180_000);
  const email = `alex-${randomUUID().slice(0, 8)}@example.test`;
  const joiner = `blake-${randomUUID().slice(0, 8)}@example.test`;
  const project = `Quay Offices ${randomUUID().slice(0, 6)}`;
  const profile = makeTempDir('rc-e2e-host-');
  const blobDir = makeTempDir('rc-e2e-blobs-');
  const server = await startRedcolumn(blobDir, email);
  const origin = `http://127.0.0.1:${server.port}`;
  writeFileSync(join(profile, 'servers.json'), JSON.stringify({ servers: [origin], selectedOrigin: origin }));
  let running: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    running = await launch(profile);
    const { app, page } = running;
    await browserSignsIn(app, server.port, email);
    await page.evaluate((o) => (window as unknown as Bridge).redcolumn.servers.signIn(o), origin);
    // Sides are drafted below, so this run offers them.
    await offerSides(page);
    await page.reload();
    await page.waitForSelector('.menubar');
    await page.getByRole('button', { name: 'Show projects' }).click();
    await page.getByRole('button', { name: 'New project' }).last().click();
    await page.getByLabel('Project name').fill(project);
    await page.getByRole('button', { name: 'Create project' }).click();
    const view = page.locator('.server-view');
    await expect(view.getByRole('heading', { level: 1 })).toHaveText(project);

    await view.getByRole('button', { name: 'Notifications' }).click();
    const notifications = view.getByRole('region', { name: 'Notifications' });
    await expect.soft(notifications).toContainText('No notifications yet.');
    await expect.soft(notifications.getByRole('alert')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await view.getByRole('tab', { name: 'Process' }).click();
    await expect(view.getByRole('heading', { name: 'How is this project reviewed?' })).toBeVisible({ timeout: 15_000 });
    // Checked and previewed by the server too. A new project lets everyone see everything, which has
    // nothing to preview, so another process is drafted: one side whose drafts are private.
    await view.getByRole('radio', { name: /Firm and client \(2 sides\)/ }).click();
    await view.getByRole('button', { name: 'Remove Client' }).click();
    await view.getByRole('checkbox', { name: 'The author of the comment' }).check();
    await view.getByRole('button', { name: 'Show', exact: true }).click();
    await expect(view.getByRole('heading', { name: 'Can send' })).toBeVisible();
    await view.getByRole('button', { name: 'Discard changes' }).click();

    // A second member, invited here and accepted in their own browser.
    await view.getByRole('button', { name: 'Members' }).click();
    const members = page.getByRole('dialog', { name: 'Members' });
    await members.getByRole('button', { name: 'Create invite link' }).click();
    const link = await members.getByLabel('Shareable single-use invite link').inputValue();
    const accepted = await fetch(`${origin}/api/invites/${link.split('/invite/')[1]}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: joiner, name: 'Blake Example', password: PASSWORD }),
    });
    expect(accepted.status).toBe(200);
    await members.getByRole('button', { name: 'Close' }).click();
    await expect(members).toHaveCount(0);
    await view.getByRole('button', { name: 'Members' }).click();
    // A role is changed, and a member removed, only once the server has said what that would take away.
    const confirm = page.getByRole('button', { name: 'Confirm changes' });
    const role = members.getByLabel('Role for Blake Example');
    await role.selectOption('viewer');
    await expect
      .poll(async () => {
        if (await confirm.isVisible()) await confirm.click();
        return (await role.isEnabled()) ? role.inputValue() : 'changing';
      })
      .toBe('viewer');
    await expect(members.getByRole('alert')).toHaveCount(0);
    await members.getByRole('button', { name: 'Remove' }).last().click();
    await expect
      .poll(async () => {
        if (await confirm.isVisible()) await confirm.click();
        return members.getByLabel('Role for Blake Example').count();
      })
      .toBe(0);
    await expect(members.getByRole('alert')).toHaveCount(0);
  } finally {
    await running?.close();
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

test('a browser sign-in left waiting does not leave the next server’s button waiting', async () => {
  test.skip(test.info().project.name !== 'desktop', 'server switching belongs to the desktop app');
  test.setTimeout(120_000);
  const profile = makeTempDir('rc-e2e-host-');
  // Two servers with nobody signed in. The browser never answers.
  const nobody = () =>
    createHttpServer((req, res) => {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'content-type': 'application/json' };
      const config = req.url === '/config.json';
      res.writeHead(req.method === 'OPTIONS' ? 204 : config ? 200 : 401, headers);
      res.end(JSON.stringify(config ? { mode: 'server', version: '1.0.0', auth: { local: true } } : { error: 'unauthenticated' }));
    });
  const servers = [nobody(), nobody()];
  const [first, second] = (await Promise.all(
    servers.map(async (server) => {
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }),
  )) as [string, string];
  writeFileSync(join(profile, 'servers.json'), JSON.stringify({ servers: [first, second], selectedOrigin: first }));
  let running: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    running = await launch(profile);
    const { app, page } = running;
    await app.evaluate(({ shell }) => {
      shell.openExternal = async () => {};
    });
    const card = page.locator('.connect-card');
    const prompt = page.locator('.server-projects-prompt').first();
    await page.getByRole('button', { name: /^Collaborate/ }).first().click();
    const waiting = { name: 'Waiting for browser sign-in…' };
    const ready = { name: 'Sign in in browser' };
    const switchTo = async (origin: string) => {
      await page.evaluate(() => window.__nb.commands().get('file.preferences')!.run());
      await page.locator('.prefs-nav button', { hasText: /^Servers$/ }).click();
      await page.locator('.servers-prefs-item', { hasText: origin }).getByRole('button', { name: 'Connect', exact: true }).click();
      await expect(page.locator('.servers-prefs-item.active')).toContainText(origin);
      await page.getByRole('dialog', { name: 'Preferences' }).getByRole('button', { name: 'Cancel' }).click();
      await expect(card.getByRole('heading', { name: `Sign in to ${new URL(origin).host}` })).toBeVisible({ timeout: 30_000 });
    };
    await card.getByRole('button', ready).click();
    await expect(card.getByRole('button', waiting)).toBeDisabled();
    await switchTo(second);
    await expect.soft(card.getByRole('button', ready)).toBeEnabled({ timeout: 5000 });
    await switchTo(first);
    await prompt.getByRole('button', ready).click();
    await expect(prompt.getByRole('button', waiting)).toBeDisabled();
    await switchTo(second);
    await expect.soft(prompt.getByRole('button', ready)).toBeEnabled({ timeout: 5000 });
  } finally {
    await running?.close();
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
    } catch (err) {
      console.warn(`Could not remove ${profile}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
});

test('a hosted server that does not allow sign-in from the app is never offered the browser', async () => {
  test.skip(test.info().project.name !== 'desktop', 'hosted servers belong to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.setTimeout(120_000);
  const key = createHostKey();
  const email = `alex-${randomUUID().slice(0, 8)}@example.test`;
  const profile = makeTempDir('rc-e2e-host-');
  const blobDir = makeTempDir('rc-e2e-blobs-');
  const server = await startRedcolumn(blobDir, email, {});
  let host: Awaited<ReturnType<typeof listenAs>> | null = null;
  let running: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    const port = await freePort();
    writeFileSync(
      join(profile, 'servers.json'),
      JSON.stringify({ servers: [], selectedOrigin: `https://127.0.0.1:${port}`, hosted: [{ hostId: hostIdOf(key), address: `127.0.0.1:${port}`, addresses: [`127.0.0.1:${port}`] }] }),
    );
    // Not listening yet: the app cannot ask what it takes, so it shows the form.
    running = await launch(profile);
    let page = running.page;
    let card = page.locator('.connect-card');
    await card.getByLabel('Email').fill(email);
    await card.getByLabel('Password', { exact: true }).fill(PASSWORD);
    host = await listenAs(key, port, server.port);
    await card.getByRole('button', { name: 'Sign in', exact: true }).click();
    const refusal = 'The computer hosting this workspace does not allow sign-in from the app. Ask the person hosting it to update redcolumn, then restart redcolumn here.';
    await expect(card.getByRole('alert')).toHaveText(refusal, { timeout: 30_000 });
    await expect.soft(card.getByRole('alert')).toBeFocused({ timeout: 2000 });
    await expect.soft(card.getByRole('button', { name: 'Sign in in browser' })).toHaveCount(0);

    // Asked afresh, it says so before anything is typed.
    await running.close();
    running = await launch(profile);
    page = running.page;
    card = page.locator('.connect-card');
    // The sign-in names the server: by its address, where the app has no name for it.
    await expect(card.getByRole('heading', { name: `Sign in to 127.0.0.1:${port}` })).toBeVisible({ timeout: 30_000 });
    await expect(card.getByRole('alert')).toHaveText(refusal);
    await expect(card.getByLabel('Email')).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Sign in in browser' })).toHaveCount(0);

    await page.evaluate(() => window.__nb.commands().get('file.preferences')!.run());
    await page.locator('.prefs-nav button', { hasText: /^Servers$/ }).click();
    const prefs = page.locator('.servers-prefs');
    await prefs.getByRole('button', { name: 'Sign in', exact: true }).click();
    const note = prefs.locator('p[role="status"]');
    await expect.soft(note).toHaveText('Close Preferences, open the Collaborate panel and choose Sign in.');
    await prefs.getByRole('button', { name: 'Disconnect' }).click();
    await expect(prefs.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
    await expect.soft(note).toHaveCount(0);
  } finally {
    await running?.close();
    await host?.close();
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

test('a hosted server that takes a password: signed in on its own screen in the app, with two-factor', async () => {
  test.skip(test.info().project.name !== 'desktop', 'hosted servers belong to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.setTimeout(180_000);
  const key = createHostKey();
  const email = `alex-${randomUUID().slice(0, 8)}@example.test`;
  const profile = makeTempDir('rc-e2e-host-');
  const blobDir = makeTempDir('rc-e2e-blobs-');
  const server = await startRedcolumn(blobDir, email, { DESKTOP_DIRECT_AUTH: 'true' });
  let host: Awaited<ReturnType<typeof listenAs>> | null = null;
  let running: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    const secret = await turnOnTwoFactor(server.port, email);
    const port = await freePort();
    writeFileSync(
      join(profile, 'servers.json'),
      JSON.stringify({ servers: [], selectedOrigin: `https://127.0.0.1:${port}`, hosted: [{ hostId: hostIdOf(key), address: `127.0.0.1:${port}`, addresses: [`127.0.0.1:${port}`] }] }),
    );
    host = await listenAs(key, port, server.port);
    running = await launch(profile);
    const { app, page } = running;
    await app.evaluate(({ shell }) => {
      shell.openExternal = async (url: string) => {
        (globalThis as { openedUrl?: string }).openedUrl = url;
      };
    });
    const card = page.locator('.connect-card');
    const passwordField = card.getByLabel('Password', { exact: true });
    const signInWith = async (password: string) => {
      await card.getByLabel('Email').fill(email);
      await passwordField.fill(password);
      await card.getByRole('button', { name: 'Sign in', exact: true }).click();
    };

    await card.getByLabel('Email').fill(email);
    await page.evaluate(() => window.__nb.commands().get('file.preferences')!.run());
    await page.locator('.prefs-nav button', { hasText: /^Servers$/ }).click();
    await page.locator('.servers-prefs').getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.locator('.servers-prefs p[role="status"]')).toBeVisible();
    await page.getByRole('dialog', { name: 'Preferences' }).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('.servers-prefs')).toHaveCount(0);
    await expect(card.getByLabel('Email')).toHaveValue(email);

    await signInWith('not the password');
    await expect(card.getByRole('alert')).toHaveText('Invalid email or password.');
    await expect(passwordField).toHaveValue('');
    // The button that was pressed is disabled while it is sent, so the cursor is put back.
    await expect.soft(passwordField).toBeFocused({ timeout: 2000 });

    await signInWith(PASSWORD);
    const codeField = card.getByLabel('Authentication code');
    await codeField.fill('000000');
    await card.getByRole('button', { name: 'Verify and sign in' }).click();
    await expect(card.getByRole('alert')).toHaveText('That code was not accepted. Check the code and try again.');
    await expect.soft(codeField).toBeFocused({ timeout: 2000 });
    await card.getByRole('button', { name: 'Start again' }).click();
    await expect.soft(passwordField).toBeFocused({ timeout: 2000 });
    await signInWith(PASSWORD);
    await codeField.fill(totpCode(secret, Date.now()));
    await card.getByRole('button', { name: 'Verify and sign in' }).click();
    await expect(card.getByText(`Signed in as Alex Example (${email})`)).toBeVisible({ timeout: 30_000 });
    await expect.soft(card.getByRole('button', { name: 'Show projects' })).toBeFocused({ timeout: 2000 });
    const state = await page.evaluate(() => (window as unknown as Bridge).redcolumn.servers.list());
    expect(state.servers.map((s) => [s.hostId, s.user?.email])).toEqual([[hostIdOf(key), email]]);
    expect(await app.evaluate(() => (globalThis as { openedUrl?: string }).openedUrl ?? null)).toBeNull();

    // Kept like any sign-in: still signed in after a restart.
    await running.close();
    running = await launch(profile);
    await expect(running.page.locator('.connect-card').getByText(`Signed in as Alex Example (${email})`)).toBeVisible({ timeout: 30_000 });

    // And from the Collaborate panel, after signing out.
    const again = running.page;
    await again.locator('.connect-card').getByRole('button', { name: 'Sign out' }).click();
    await expect(again.locator('.connect-card').getByLabel('Email')).toBeVisible();
    const prompt = again.locator('.server-projects-prompt').first();
    // The panel may be open already, where choosing it again would close it.
    if (!(await prompt.isVisible())) await again.getByRole('button', { name: /^Collaborate/ }).first().click();
    await prompt.getByRole('button', { name: 'Sign in', exact: true }).click();
    await prompt.getByLabel('Email').fill(email);
    await prompt.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await prompt.getByRole('button', { name: 'Sign in', exact: true }).click();
    // The next step's code: the one for now has been used.
    await prompt.getByLabel('Authentication code').fill(totpCode(secret, Date.now() + 30_000));
    await prompt.getByRole('button', { name: 'Verify and sign in' }).click();
    await expect(again.locator('.connect-card').getByText(`Signed in as Alex Example (${email})`)).toBeVisible({ timeout: 30_000 });
    await expect.soft(again.locator('.server-overview-row')).toBeFocused({ timeout: 2000 });
  } finally {
    await running?.close();
    await host?.close();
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
