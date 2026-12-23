// Certificate pinning in the running desktop app (apps/desktop/src/pins.ts): the page's fetch and
// WebSocket and the main process's net.fetch. The pins come from a servers.json written into the
// profile before the app starts, as nothing in the interface adds a hosted server yet. Every
// server listens on 127.0.0.1 only, and Chromium is told that the *.local names are that address.
import { createHash, createPublicKey } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { _electron as electron, expect, test } from '@playwright/test';
import { createHostKey, issueCertificate } from '../../apps/desktop/src/host/certificate.ts';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const user = { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user', isAdmin: false };

/** An https server with WebSockets, keeping the host and path of each request it is given. */
async function serve(key: string, issued: Date, seen: string[]) {
  const cert = issueCertificate({ privateKey: key, names: [], addresses: ['127.0.0.1'], now: issued });
  const sockets = new Set<Duplex>();
  const server: Server = createServer({ key, cert }, (req, res) => {
    seen.push(`${req.headers.host} ${req.url}`);
    res.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ access_token: 'access', refresh_token: 'refresh', expires_in: 900, user }));
  });
  server.on('upgrade', (req, socket) => {
    seen.push(`${req.headers.host} ${req.url}`);
    sockets.add(socket);
    socket.on('error', () => {});
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      server.close();
    },
  };
}

test('a pinned host is reached with its key only, and other certificates are checked as before', async () => {
  test.skip(test.info().project.name !== 'desktop', 'certificate pinning belongs to the desktop app');
  const right = createHostKey();
  const hostId = createHash('sha256').update(createPublicKey(right).export({ type: 'spki', format: 'der' })).digest('base64url');
  const other = createHostKey();
  const now = new Date();
  const longAgo = new Date('2001-01-01T00:00:00.000Z');
  const seen: string[] = [];
  const good = await serve(right, now, seen);
  const goodExpired = await serve(right, longAgo, seen);
  const wrong = await serve(other, now, seen);
  const expired = await serve(other, longAgo, seen);

  // A name of its own for each case: Chromium keeps its answer for a name and certificate.
  const name = (kind: string, server: { port: number }) => `${kind}.local:${server.port}`;
  const pinned = [
    name('right-app', good), // the address in use
    name('right-fetch', good),
    name('right-wss', good),
    name('right-net', good),
    name('right-old', goodExpired),
    name('wrong-fetch', wrong),
    name('wrong-wss', wrong),
    name('wrong-net', wrong),
  ];
  // Ordinary servers, so that the page's CSP lets it try them: only their certificate stops it.
  const unpinned = ['plain', 'expired'].flatMap((kind) => ['fetch', 'wss', 'net'].map((by) => name(`${kind}-${by}`, kind === 'plain' ? wrong : expired)));

  const profile = makeTempDir('rc-e2e-pins-');
  writeFileSync(
    join(profile, 'servers.json'),
    JSON.stringify({ servers: unpinned.map((a) => `https://${a}`), selectedOrigin: null, hosted: [{ hostId, address: pinned[0], addresses: pinned }] }),
  );
  const app = await electron.launch({
    cwd: join(ROOT, 'apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`, '--host-resolver-rules=MAP *.local 127.0.0.1'],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '' },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.menubar', { timeout: 30_000 });
    const address = (kind: string) => [...pinned, ...unpinned].find((a) => a.startsWith(`${kind}.local:`))!;

    const byFetch = (kind: string) =>
      page.evaluate((url) => fetch(url, { cache: 'no-store' }).then((r) => `accepted ${r.status}`, () => 'refused'), `https://${address(kind)}/page`);
    const bySocket = (kind: string) =>
      page.evaluate(
        (url) =>
          new Promise<string>((done) => {
            const socket = new WebSocket(url);
            socket.onopen = () => {
              done('accepted');
              socket.close();
            };
            socket.onerror = () => done('refused');
          }),
        `wss://${address(kind)}/socket`,
      );
    const byNet = (kind: string) =>
      app.evaluate(
        ({ net }, url) => net.fetch(url, { cache: 'no-store' }).then((r) => `accepted ${r.status}`, (e: Error) => e.message),
        `https://${address(kind)}/main`,
      );

    expect(await byFetch('right-fetch')).toBe('accepted 200');
    expect(await bySocket('right-wss')).toBe('accepted');
    expect(await byNet('right-net')).toBe('accepted 200');
    // The pin replaces the dates as well: the key is the identity.
    expect(await byNet('right-old')).toBe('accepted 200');

    expect(await byFetch('wrong-fetch')).toBe('refused');
    expect(await bySocket('wrong-wss')).toBe('refused');
    expect(await byNet('wrong-net')).toContain('net::ERR_');

    expect(await byFetch('plain-fetch')).toBe('refused');
    expect(await bySocket('plain-wss')).toBe('refused');
    expect(await byNet('plain-net')).toContain('net::ERR_CERT_AUTHORITY_INVALID');

    expect(await byFetch('expired-fetch')).toBe('refused');
    expect(await bySocket('expired-wss')).toBe('refused');
    expect(await byNet('expired-net')).toContain('net::ERR_CERT_');

    // The app's own requests to the hosted server (servers.ts) go through the same check. The
    // browser that would ask the person to sign in answers at once.
    await app.evaluate(({ shell }) => {
      shell.openExternal = async (url: string) => {
        const asked = new URL(url);
        await fetch(`${asked.searchParams.get('redirect_uri')}?code=code&state=${asked.searchParams.get('state')}`);
      };
    });
    const signedIn = await page.evaluate(
      (origin) =>
        (window as unknown as { redcolumn: { servers: { signIn(o: string): Promise<{ user: { name: string } }> } } }).redcolumn.servers
          .signIn(origin)
          .then((r) => r.user.name),
      `https://${address('right-app')}`,
    );
    expect(signedIn).toBe('Alex');

    // Nothing reached a server that was refused.
    expect(seen.sort()).toEqual(
      [
        `${address('right-app')} /api/auth/desktop/token`,
        `${address('right-fetch')} /page`,
        `${address('right-net')} /main`,
        `${address('right-old')} /main`,
        `${address('right-wss')} /socket`,
      ].sort(),
    );
  } finally {
    const proc = app.process();
    const exited = proc.exitCode !== null ? Promise.resolve() : new Promise<void>((done) => proc.once('exit', () => done()));
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
    if (proc.exitCode === null) proc.kill();
    for (const server of [good, goodExpired, wrong, expired]) server.close();
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
    } catch (err) {
      console.warn(`Could not remove ${profile}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
});
