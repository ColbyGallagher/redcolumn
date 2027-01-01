// What the desktop tests against a hosted server share (host-join.spec.ts, server-clarity.spec.ts).
// A relay with the host's key stands for the hosted server's TLS. A link never names this computer
// itself, so a relay is given a name, which the app under test is told is 127.0.0.1.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { createServer as createTlsServer } from 'node:tls';
import { promisify } from 'node:util';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import { issueCertificate } from '../../apps/desktop/src/host/certificate.ts';

export const DATABASE_URL = process.env.E2E_DATABASE_URL;
export const ROOT = resolve(import.meta.dirname, '../..');
export const PASSWORD = 'correct horse battery staple';
export const HOST = 'studio-pc';

export const hostIdOf = (key: string) => createHash('sha256').update(createPublicKey(key).export({ type: 'spki', format: 'der' })).digest('base64url');

export async function freePort(): Promise<number> {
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
export async function listenAs(key: string, port: number, to: number | null, name = HOST) {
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
export async function startHosted(blobDir: string, email: string, identity: object, database = DATABASE_URL!): Promise<{ port: number; child: ChildProcess }> {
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
export async function invite(port: number, admin: string, project: string, emails: string[], role = 'reviewer'): Promise<string[]> {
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
export async function launch(profile: string, hosts = [HOST], env: Record<string, string> = {}) {
  const app = await electron.launch({
    cwd: join(ROOT, 'apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`, `--host-resolver-rules=${hosts.map((h) => `MAP ${h} 127.0.0.1`).join(', ')}`],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '', ...env },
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
  // Taken now: an app that a test has already quit no longer says which process it was.
  const proc = app.process();
  const close = async () => {
    const exited = proc.exitCode !== null ? Promise.resolve() : new Promise<void>((done) => proc.once('exit', () => done()));
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
    if (proc.exitCode === null) proc.kill();
  };
  return { app, page, close };
}

/** Both themes, attached to the test's output folder. */
export async function shot(page: Page, name: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: test.info().outputPath(`${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: null });
}

export function remove(dirs: string[]): void {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
    } catch (err) {
      console.warn(`Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
