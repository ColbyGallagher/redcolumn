// Joining a workspace hosted on someone's computer from an invite link (desktop only), against a
// real redcolumn server. Skipped unless E2E_DATABASE_URL names a Postgres database the server may
// migrate. As in host-identity.spec.ts, a relay with the host's key stands for the hosted server's
// TLS. A link never names this computer itself, so the relay is called `studio-pc`, which the app
// under test is told is 127.0.0.1; nothing listens on the network.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { createServer as createTlsServer } from 'node:tls';
import { promisify } from 'node:util';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createHostKey, issueCertificate } from '../../apps/desktop/src/host/certificate.ts';
import { createDb } from '../../services/server/src/db.ts';
import { buildJoinLink } from '../../apps/web/src/connect/joinLink.ts';
import { escapeRegExp, makeTempDir } from '../../scripts/lib/safe-node.mjs';

/** The part of the desktop bridge used here (apps/web/src/desktop/host.ts). */
interface Bridge {
  redcolumn: {
    servers: {
      list(): Promise<{ servers: { hostId: string | null; name: string | null; user: { email: string } | null }[] }>;
    };
  };
}

const DATABASE_URL = process.env.E2E_DATABASE_URL;
const ROOT = resolve(import.meta.dirname, '../..');
const PASSWORD = 'correct horse battery staple';
const HOST = 'studio-pc';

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
async function listenAs(key: string, port: number, to: number | null, name = HOST) {
  const sockets = new Set<Socket>();
  const received: Buffer[] = [];
  const seen = { connections: 0 };
  /** While stalled, what the app sends waits here instead of reaching the server. */
  let stalled = false;
  /** A request with this in it waits until released. */
  let holding: string | null = null;
  const held: (() => void)[] = [];
  const cert = issueCertificate({ privateKey: key, names: [name], addresses: ['127.0.0.1'], now: new Date() });
  const server = createTlsServer({ key, cert }, (socket) => {
    socket.on('error', () => {});
    if (to === null) return void socket.on('data', (data: Buffer) => received.push(data));
    const upstream = connect(to, '127.0.0.1');
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    const gate = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        if (holding && chunk.includes(holding)) held.push(() => done(null, chunk));
        else done(null, chunk);
      },
    });
    socket.pipe(gate).pipe(upstream).pipe(socket);
    if (stalled) socket.pause();
  });
  server.on('connection', (socket: Socket) => {
    seen.connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  return {
    received,
    seen,
    held,
    hold: (text: string) => (holding = text),
    release: () => {
      holding = null;
      for (const go of held.splice(0)) go();
    },
    stall: (on: boolean) => {
      stalled = on;
      for (const socket of sockets) socket[on ? 'pause' : 'resume']();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}

/** A hosted redcolumn server on a plain port of its own, with an administrator. */
async function startHosted(blobDir: string, email: string, identity: object, database = DATABASE_URL!): Promise<{ port: number; child: ChildProcess }> {
  const port = await freePort();
  const env = {
    ...process.env,
    DATABASE_URL: database,
    HOST: '127.0.0.1',
    PORT: String(port),
    BLOB_DIR: blobDir,
    TOTP_ENCRYPTION_KEY: randomUUID(),
    REDCOLUMN_ADMIN_PASSWORD: PASSWORD,
    DESKTOP_DIRECT_AUTH: 'true',
    E2E_HOST_IDENTITY: JSON.stringify(identity),
  };
  const output: string[] = [];
  const child = spawn(process.execPath, ['e2e/support/hosted-server.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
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

/** A project of the administrator's, and an invite to it for each address given. */
async function invite(port: number, admin: string, project: string, emails: string[], role = 'reviewer'): Promise<string[]> {
  const at = `http://127.0.0.1:${port}`;
  let cookie = '';
  const post = async (path: string, body: object) => {
    const res = await fetch(`${at}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: at }, body: JSON.stringify(body) });
    expect(res.ok, `${path} ${res.status}`).toBe(true);
    cookie ||= res.headers.get('set-cookie')!.split(';')[0]!;
    return res.json();
  };
  await post('/auth/login', { email: admin, password: PASSWORD });
  const made = (await post('/api/projects', { name: project })) as { project: { id: string } };
  const tokens: string[] = [];
  for (const email of emails) {
    tokens.push(((await post(`/api/projects/${made.project.id}/invites`, { email, role })) as { token: string }).token);
  }
  return tokens;
}

/** The app on this profile folder, told where `studio-pc` is. */
async function launch(profile: string, hosts = [HOST]) {
  const app = await electron.launch({
    cwd: join(ROOT, 'apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`, `--host-resolver-rules=${hosts.map((h) => `MAP ${h} 127.0.0.1`).join(', ')}`],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '' },
  });
  // The main process asks which key the computer has through Node, which has its own name lookup.
  await app.evaluate((_electron, known) => {
    const dns = process.getBuiltinModule('node:dns');
    const lookup = dns.lookup;
    dns.lookup = ((name: string, ...rest: unknown[]) => (lookup as (...args: unknown[]) => void)(known.includes(name) ? '127.0.0.1' : name, ...rest)) as typeof dns.lookup;
  }, hosts);
  const page = await app.firstWindow();
  await page.waitForSelector('.menubar', { timeout: 30_000 });
  // Follows the system's colours, so that each screenshot can be taken in both.
  await page.evaluate(() => localStorage.setItem('nb.settings', JSON.stringify({ theme: 'system' })));
  await page.reload();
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

/** As the system hands a clicked link to a running app. */
const openLink = (app: ElectronApplication, link: string) => app.evaluate(({ app }, url) => void app.emit('open-url', { preventDefault: () => {} }, url), link);
const joinCommand = (page: Page) => page.evaluate(() => window.__nb.commands().get('server.join')!.run());
const servers = (page: Page) => page.evaluate(() => (window as unknown as Bridge).redcolumn.servers.list()).then((s) => s.servers);

async function drawingPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([842, 595]).drawText('ROOF FRAMING PLAN  S-101', { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

/** Both themes, attached to the test's output folder. */
async function shot(page: Page, name: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: test.info().outputPath(`${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: null });
}

function remove(dirs: string[]): void {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
    } catch (err) {
      console.warn(`Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

test('a new person joins from a pasted link: nothing is sent before Join, Cancel leaves nothing, and a used link says so', async () => {
  test.skip(test.info().project.name !== 'desktop', 'joining belongs to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.setTimeout(240_000);
  const key = createHostKey();
  const id = randomUUID().slice(0, 8);
  const admin = `alex-${id}@example.test`;
  const person = `sam-${id}@example.test`;
  const project = `Kestrel Road ${id}`;
  const profile = makeTempDir('rc-e2e-join-');
  const blobDir = makeTempDir('rc-e2e-blobs-');
  const relayPort = await freePort();
  const addresses = [`${HOST}:${relayPort}`];
  const server = await startHosted(blobDir, admin, { id: hostIdOf(key), name: 'Studio PC', addresses });
  let host: Awaited<ReturnType<typeof listenAs>> | null = null;
  let running: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    const [token] = await invite(server.port, admin, project, [person], 'project_admin');
    const link = buildJoinLink({ hostId: hostIdOf(key), addresses, token: token! })!;
    host = await listenAs(key, relayPort, server.port);
    running = await launch(profile);
    const { app, page } = running;
    const dialog = page.getByRole('dialog');
    const paste = async () => {
      await joinCommand(page);
      await expect(dialog.getByLabel('Join link')).toBeFocused();
      await dialog.getByLabel('Join link').fill(link);
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await expect(dialog.getByRole('heading', { name: `Join a workspace on ${HOST}?` })).toBeVisible();
      await expect.soft(dialog.getByText('This name comes from the link, so it does not prove whose computer it is. Nothing has been sent to it yet. Join only if someone you know told you to expect this link.')).toBeVisible({ timeout: 2000 });
    };

    // Cancelled before agreeing: the computer was never contacted.
    await paste();
    await shot(page, 'join-1-confirm');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(host.seen.connections).toBe(0);

    // A link that opens while someone is typing: a press of Space contacts nothing.
    await openLink(app, link);
    await expect(dialog.getByRole('heading')).toBeVisible();
    await expect.soft(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused({ timeout: 2000 });
    await page.keyboard.press('Space');
    await expect.soft(dialog).toHaveCount(0, { timeout: 2000 });
    expect.soft(host.seen.connections).toBe(0);
    if (await dialog.count()) await page.keyboard.press('Escape');

    // Cancelled at the invite: nothing is kept.
    await paste();
    await dialog.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: 'Join Studio PC?' })).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByText(`You were invited to ${project}.`)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await servers(page)).toEqual([]);

    await paste();
    await dialog.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(dialog.getByLabel('Name')).toBeFocused({ timeout: 30_000 });
    await expect(dialog.getByLabel('Email')).toHaveValue(person);
    await expect(dialog.getByLabel('Email')).not.toBeEditable();
    await expect.soft(dialog.getByText('This makes an account on Studio PC. The password you type is sent to that computer, so use one you do not use anywhere else.')).toBeVisible({ timeout: 2000 });
    await shot(page, 'join-2-invite');
    await dialog.getByLabel('Name').fill('Sam Example');
    await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Create account and join' }).click();
    await expect(dialog.getByRole('button', { name: 'Reload to finish' })).toBeVisible({ timeout: 30_000 });
    await shot(page, 'join-3-reload');
    await dialog.getByRole('button', { name: 'Reload to finish' }).click();
    await expect(page.getByRole('region', { name: `Documents in ${project}` })).toBeVisible({ timeout: 60_000 });
    await expect(dialog).toHaveCount(0);
    await shot(page, 'join-4-joined');
    expect((await servers(page)).map((s) => [s.hostId, s.name, s.user?.email])).toEqual([[hostIdOf(key), 'Studio PC', person]]);

    // Someone invited from here is given a link for the app, with where the computer says it is.
    await page.getByRole('button', { name: 'Members' }).click();
    const members = page.getByRole('dialog', { name: 'Members' });
    await members.getByRole('button', { name: 'Create invite link' }).click();
    const shared = members.getByLabel('Shareable single-use invite link');
    await expect(shared).toHaveValue(new RegExp(`^redcolumn://join/\\?v=1&k=${escapeRegExp(hostIdOf(key))}&a=${escapeRegExp(HOST)}:${escapeRegExp(String(relayPort))}&t=[A-Za-z0-9_-]+$`));
    await expect(members.getByText(/must be on the same network/)).toBeVisible();
    const made = await shared.inputValue();
    await shot(page, 'join-7-members');
    await members.getByRole('button', { name: 'Close' }).first().click();
    await expect(members).toHaveCount(0);
    // Opened here, by someone signed in there already.
    await openLink(app, made);
    await dialog.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(dialog.getByText(`You are signed in there as Sam Example (${person}).`)).toBeVisible({ timeout: 30_000 });
    await shot(page, 'join-8-signed-in');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);

    // The first link again.
    await openLink(app, link);
    await dialog.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(dialog.getByText('This link has already been used. If you joined with it, sign in.')).toBeVisible({ timeout: 30_000 });
    await shot(page, 'join-5-used');
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('servers:list');
      ipcMain.handle('servers:list', () => Promise.reject(new Error('broken for the test')));
    });
    await dialog.getByLabel('Email').fill(person);
    await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Sign in and join' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('The project could not be opened. Open it from the Projects panel.', { timeout: 30_000 });
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);
  } finally {
    await running?.close();
    await host?.close();
    server.child.kill();
    remove([profile, blobDir]);
  }
});

/** The account an invite makes, made over HTTP as the person would have made it earlier. */
async function makeAccount(port: number, token: string, email: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/desktop/invite`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ invite_token: token, name: 'Sam Example', email, password: PASSWORD, device_name: 'an earlier computer' }),
  });
  expect(res.status).toBe(200);
}

test('an existing account joins by signing in; unsaved work holds back the reload, and another link gives way to it', async () => {
  test.skip(test.info().project.name !== 'desktop', 'joining belongs to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.setTimeout(240_000);
  const key = createHostKey();
  const id = randomUUID().slice(0, 8);
  const admin = `alex-${id}@example.test`;
  const person = `sam-${id}@example.test`;
  const project = `Quay Offices ${id}`;
  const profile = makeTempDir('rc-e2e-join-');
  const blobDir = makeTempDir('rc-e2e-blobs-');
  const relayPort = await freePort();
  const addresses = [`${HOST}:${relayPort}`];
  const server = await startHosted(blobDir, admin, { id: hostIdOf(key), name: 'Studio PC', addresses });
  let host: Awaited<ReturnType<typeof listenAs>> | null = null;
  let running: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    const [earlier] = await invite(server.port, admin, `Kestrel Road ${id}`, [person]);
    await makeAccount(server.port, earlier!, person);
    const [token] = await invite(server.port, admin, project, [person]);
    const link = buildJoinLink({ hostId: hostIdOf(key), addresses, token: token! })!;
    host = await listenAs(key, relayPort, server.port);
    const drawing = join(profile, 'S-101 roof.pdf');
    writeFileSync(drawing, await drawingPdf());
    running = await launch(profile);
    const { app, page } = running;
    // As a second start of the app with the file hands it to this one.
    await app.evaluate(({ app }, file) => void app.emit('second-instance', {}, ['redcolumn', file]), drawing);
    const dialog = page.getByRole('dialog');

    // Work that is not saved.
    await page.waitForFunction(() => !!window.__nb.tools?.store, undefined, { timeout: 30_000 });
    await page.evaluate(() => window.__nb.tools.setTool('rect'));
    const box = (await page.locator('.pane canvas').first().boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.4, { steps: 6 });
    await page.mouse.up();
    // The first markup asks who is drawing.
    const naming = page.getByRole('dialog', { name: 'Your name' });
    await naming.getByRole('textbox').fill('Sam Example');
    await naming.getByRole('textbox').press('Enter');
    await expect(naming).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.__nb.tools.store.all().length)).toBe(1);
    await page.evaluate(() => ((window as unknown as { notReloaded: boolean }).notReloaded = true));

    await openLink(app, link);
    await dialog.getByRole('button', { name: 'Join', exact: true }).click();
    const password = dialog.getByLabel('Password', { exact: true });
    await expect(password).toBeVisible({ timeout: 30_000 });
    await expect.soft(dialog.getByText('Your password is sent to Studio PC. Use the one you chose for this workspace.')).toBeVisible({ timeout: 2000 });
    await password.fill('not the password');
    await dialog.getByRole('button', { name: 'Sign in and join' }).click();
    const alert = dialog.getByRole('alert');
    await expect(alert).toHaveText('The email or password is not right.', { timeout: 30_000 });
    // The same words a second time are a new message, which is read out again.
    const first = await alert.elementHandle();
    await password.fill('not the password either');
    await dialog.getByRole('button', { name: 'Sign in and join' }).click();
    await expect.soft.poll(() => first!.evaluate((node) => node.isConnected), { timeout: 10_000 }).toBe(false);
    await expect(dialog.getByRole('button', { name: 'Sign in and join' })).toBeEnabled({ timeout: 30_000 });

    // Cancel is there while the computer takes its time over a password.
    host.stall(true);
    await password.fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Sign in and join' }).click();
    await expect(dialog.getByRole('button', { name: 'Joining…' })).toBeVisible();
    await expect.soft(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled({ timeout: 2000 });
    // Once the invite is being accepted it is too late, and Cancel says so.
    host.hold('/accept');
    host.stall(false);
    await expect.poll(() => host!.held.length, { timeout: 60_000 }).toBe(1);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect.soft(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled({ timeout: 5000 });
    host.release();
    await expect(dialog.getByRole('button', { name: 'Reload to finish' })).toBeVisible({ timeout: 60_000 });

    // Escape is Later: the join is kept.
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await joinCommand(page);
    await expect.soft(dialog.getByRole('button', { name: 'Reload to finish' })).toBeVisible({ timeout: 5000 });

    // The drawing has not been saved: nothing is loaded again.
    await dialog.getByRole('button', { name: 'Reload to finish' }).click();
    await expect(dialog.getByRole('alert')).toContainText('There are changes that are not saved yet.');
    expect(await page.evaluate(() => (window as unknown as { notReloaded?: boolean }).notReloaded)).toBe(true);
    await shot(page, 'join-9-unsaved');

    // Another link takes its turn, and this one comes back.
    await openLink(app, link);
    await expect.soft(dialog.getByRole('heading', { name: `Join a workspace on ${HOST}?` })).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog.getByRole('button', { name: 'Reload to finish' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Later' }).click();

    // Meanwhile both places that list the server say that it is waiting.
    await page.getByRole('button', { name: /^Projects/ }).first().click();
    await expect.soft(page.getByText('Reload redcolumn to allow connections to the newly added server.')).toBeVisible({ timeout: 10_000 });
    await shot(page, 'join-10-projects-waiting');
    await page.evaluate(() => window.__nb.commands().get('file.preferences')!.run());
    await page.locator('.prefs-nav button', { hasText: /^Servers$/ }).click();
    await expect.soft(page.locator('.servers-prefs').getByText('Reload redcolumn to allow connections to the newly added server.')).toBeVisible({ timeout: 10_000 });
    await shot(page, 'join-11-prefs-waiting');
  } finally {
    await running?.close();
    await host?.close();
    server.child.kill();
    remove([profile, blobDir]);
  }
});

test('a link to a computer that has another key: no way past, and nothing is sent to it', async () => {
  test.skip(test.info().project.name !== 'desktop', 'joining belongs to the desktop app');
  test.setTimeout(120_000);
  const profile = makeTempDir('rc-e2e-join-');
  const port = await freePort();
  const link = buildJoinLink({ hostId: hostIdOf(createHostKey()), addresses: [`${HOST}:${port}`], token: 'a'.repeat(43) })!;
  const other = await listenAs(createHostKey(), port, null);
  let running: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    running = await launch(profile);
    const { app, page } = running;
    const dialog = page.getByRole('dialog');
    await openLink(app, link);
    await dialog.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(dialog.getByRole('alert')).toHaveText(
      'This is not the computer the link was made for, so redcolumn did not connect. Ask for a new link.',
      { timeout: 30_000 },
    );
    await expect(dialog.getByRole('button', { name: 'Join', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    await shot(page, 'join-6-wrong-computer');
    expect(await servers(page)).toEqual([]);
    expect(Buffer.concat(other.received).toString()).toBe('');
  } finally {
    await running?.close();
    await other.close();
    remove([profile]);
  }
});

test('from a server that cannot be reached, the panel joins another, and what was not sent is kept', async () => {
  test.skip(test.info().project.name !== 'desktop', 'joining belongs to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.setTimeout(300_000);
  const id = randomUUID().slice(0, 8);
  const profile = makeTempDir('rc-e2e-join-');
  const blobDir = makeTempDir('rc-e2e-blobs-');
  const made: { child: ChildProcess }[] = [];
  const relays: Awaited<ReturnType<typeof listenAs>>[] = [];
  let running: Awaited<ReturnType<typeof launch>> | null = null;
  // A hosted server's database is its own, and who hosts it is read there as its first administrator.
  const database = `rc_e2e_join_${id}`;
  const admin = createDb(DATABASE_URL!);
  await admin.pool.query(`CREATE DATABASE ${database}`);
  const ownDatabase = Object.assign(new URL(DATABASE_URL!), { pathname: `/${database}` }).href;
  /** A hosted workspace called `computer`, reached as `name`, with an invite of Sam's to a project. */
  const workspace = async (name: string, computer: string, project: string, databaseUrl?: string) => {
    const key = createHostKey();
    const email = `alex-${name}-${id}@example.test`;
    const person = `sam-${name}-${id}@example.test`;
    const port = await freePort();
    const server = await startHosted(blobDir, email, { id: hostIdOf(key), name: computer, addresses: [`${name}:${port}`] }, databaseUrl);
    made.push(server);
    const [token] = await invite(server.port, email, project, [person], 'project_admin');
    const link = buildJoinLink({ hostId: hostIdOf(key), addresses: [`${name}:${port}`], token: token! })!;
    const relay = await listenAs(key, port, server.port, name);
    relays.push(relay);
    return { key, port, server, relay, link };
  };
  try {
    const first = await workspace(HOST, 'Studio PC', `Kestrel Road ${id}`, ownDatabase);
    const second = await workspace('site-pc', 'Site PC', `Quay Offices ${id}`);
    running = await launch(profile, [HOST, 'site-pc']);
    const { app, page } = running;
    const dialog = page.getByRole('dialog');
    const join = async (project: string) => {
      await dialog.getByRole('button', { name: 'Join', exact: true }).click();
      await dialog.getByLabel('Name').fill('Sam Example', { timeout: 60_000 });
      await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await dialog.getByRole('button', { name: 'Create account and join' }).click();
      await dialog.getByRole('button', { name: 'Reload to finish' }).click({ timeout: 60_000 });
      await expect(page.getByRole('region', { name: `Documents in ${project}` })).toBeVisible({ timeout: 60_000 });
    };
    const documents = page.getByRole('region', { name: /^Documents in / });
    const markupCount = () => page.evaluate(() => window.__nb.tools.store.all().length);
    const drag = async (from: number) => {
      await page.evaluate(() => window.__nb.tools.setTool('rect'));
      const box = (await page.locator('.pane canvas').first().boundingBox())!;
      await page.mouse.move(box.x + box.width * from, box.y + box.height * from);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * (from + 0.15), box.y + box.height * (from + 0.1), { steps: 6 });
      await page.mouse.up();
    };

    await openLink(app, first.link);
    await join(`Kestrel Road ${id}`);
    await page.getByTestId('add-pdf-input').setInputFiles({ name: 'S-101 roof.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
    await documents.getByRole('button', { name: 'Open' }).click({ timeout: 60_000 });
    await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 60_000 });

    // The computer goes, and a markup is drawn that it never gets.
    await first.relay.close();
    await expect(page.locator('.sync-status[data-sync-state="synced"]')).toHaveCount(0, { timeout: 60_000 });
    await drag(0.3);
    await expect.poll(markupCount).toBe(1);
    await expect(page.locator('.sync-status-main')).toContainText('pending');
    await page.waitForTimeout(1000);

    // The panel still has the way in, without the File menu.
    const panel = page.locator('.panel.side');
    if (!(await panel.getByRole('button', { name: 'Join a Shared Workspace…' }).isVisible())) await page.getByRole('button', { name: /^Projects/ }).first().click();
    // The panel learns of it when it next asks, as after a restart.
    await panel.getByRole('button', { name: 'Refresh' }).click();
    await expect(panel.getByRole('button', { name: 'Disconnect' })).toBeVisible({ timeout: 60_000 });
    // Who to ask, from the copy kept while the computer answered: in the panel and at the document.
    const help = `Studio PC cannot be reached. It is hosted by Alex Example (alex-${HOST}-${id}@example.test). Ask them whether that computer is on, awake and hosting, and that you are on the same network.`;
    await expect(panel.getByTestId('offline-notice')).toContainText(help);
    await expect(page.locator('.sync-status')).toContainText(help);
    await shot(page, 'join-12-unreachable');
    await panel.getByRole('button', { name: 'Join a Shared Workspace…' }).click();
    await dialog.getByLabel('Join link').fill(second.link);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await join(`Quay Offices ${id}`);
    expect((await servers(page)).map((s) => s.name).sort()).toEqual(['Site PC', 'Studio PC']);
    // Reachable: the way in stays, and there is nothing to get away from.
    await expect(panel.getByRole('button', { name: 'Join a Shared Workspace…' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
    await shot(page, 'join-13-on-the-other');

    // The other goes too, and the panel leads back to the first, which is up again.
    await second.relay.close();
    const back = await listenAs(first.key, first.port, first.server.port);
    relays.push(back);
    await panel.getByRole('button', { name: 'Refresh' }).click();
    await panel.getByRole('button', { name: 'Connect to Studio PC' }).click({ timeout: 60_000 });
    await page.locator('.server-project-row', { hasText: `Kestrel Road ${id}` }).click({ timeout: 60_000 });
    await documents.getByRole('button', { name: 'Open' }).click({ timeout: 60_000 });
    await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 60_000 });
    await expect.poll(markupCount).toBe(1);
  } finally {
    await running?.close();
    for (const relay of relays) await relay.close().catch(() => {});
    for (const server of made) server.child.kill();
    await admin.pool.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.close();
    remove([profile, blobDir]);
  }
});
