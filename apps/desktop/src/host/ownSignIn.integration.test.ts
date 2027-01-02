// Signing this app in to its own server, against the real one: two-factor, and an account locked by wrong
// passwords. Windows only, and skipped unless REDCOLUMN_PG_BIN names PostgreSQL's `bin` folder:
//
//   REDCOLUMN_PG_BIN=<folder>/bin pnpm --filter @nb/desktop test
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { PORTS } from '../../test/own-ports';
import { INPUT, realWorld, skipReal } from '../../test/real-host';
import { testCipher } from '../../test/test-cipher';
import { DesktopServers } from '../servers';
import { HostBridge } from './bridge';
import { HostController } from './controller';
import { ownHost } from './ownSignIn';

/** The six digits an authenticator shows for `secret` (base 32), `ahead` half-minutes from now. */
function authenticator(secret: string, ahead = 0): string {
  const bits = [...secret.replace(/=+$/, '')].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + ahead));
  const mac = createHmac('sha1', key).update(counter).digest();
  const at = mac[mac.length - 1]! & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

describe('signing in to this computer’s own server', { skip: skipReal, timeout: 600_000 }, () => {
  let world: Awaited<ReturnType<typeof realWorld>>;
  let controller: HostController;
  let bridge: HostBridge;
  let own: ReturnType<typeof ownHost>;
  let hostId = '';
  let request: ReturnType<Awaited<ReturnType<typeof realWorld>>['workspace']>['request'];

  before(async () => {
    world = await realWorld(PORTS.ownSignIn);
    const host = world.workspace('host');
    request = host.request;
    // As Electron's fetch with the pin: the server's own certificate and no other.
    let certificate = '';
    const { startServer } = host.parts;
    host.parts.startServer = (dir, settings, tls) => ((certificate = tls.cert), startServer(dir, settings, tls));
    const hostedFetch = (async (input: string | URL | Request, init: RequestInit = {}) =>
      new Promise<Response>((resolve, reject) => {
        const sent = https.request(String(input), { method: init.method ?? 'GET', ca: certificate, headers: init.headers as Record<string, string>, ...(init.signal && { signal: init.signal }) }, (answer) => {
          const chunks: Buffer[] = [];
          answer.on('data', (chunk) => chunks.push(chunk));
          answer.on('end', () => resolve(new Response(answer.statusCode === 204 ? null : Buffer.concat(chunks), { status: answer.statusCode!, headers: answer.headers as Record<string, string> })));
        });
        sent.on('error', reject);
        sent.end(init.body as string | undefined);
      })) as typeof fetch;

    const dir = path.join(world.root, 'app');
    await fs.mkdir(dir);
    const servers = new DesktopServers({ dir, policy: { presetServers: [], allowedServers: null }, cipher: testCipher, openExternal: async () => undefined, hostedFetch });
    await servers.load();
    own = ownHost(servers);
    controller = new HostController(host.parts, {
      beforeMigrate: async () => {
        throw new Error('nothing here should need migrating');
      },
      log: () => undefined,
    });
    bridge = new HostBridge({
      controller,
      checkFolder: async () => ({ freeBytes: null, blocked: null }),
      openLogs: async () => undefined,
      computerName: INPUT.displayName,
      downloadBytes: 0,
      connectOwnHost: own.connect,
      connectCode: own.code,
      signedInTo: own.signedInTo,
      ownEmail: own.email,
    });
    await controller.initialize();
    assert.equal((await controller.setUp(INPUT)).phase, 'stopped');
    assert.equal((await controller.start()).phase, 'running');
    hostId = (await controller.config())!.hostId;
  });

  after(async () => {
    await controller?.shutdown();
    await world?.close();
  });

  /** How the sign-in that was just asked for ends. */
  async function ended() {
    for (let i = 0; i < 600 && bridge.current().ownHost === 'connecting'; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    return bridge.current().ownHost;
  }

  test('two-factor: a wrong code is said, and the same sign-in then takes the right one', async () => {
    const web = await request('POST', '/auth/login', { email: INPUT.email, password: INPUT.password });
    const enrolment = await request('POST', '/api/auth/totp/setup', { password: INPUT.password }, web.cookie);
    assert.equal(enrolment.status, 200);
    const secret = enrolment.body.secret as string;
    assert.equal((await request('POST', '/api/auth/totp/confirm', { code: authenticator(secret) }, web.cookie)).status, 200);

    await bridge.signInWith({ email: INPUT.email, password: INPUT.password });
    assert.equal(await ended(), 'code_needed');
    // None of the three the server would take now.
    const taken = [-1, 0, 1, 2].map((ahead) => authenticator(secret, ahead));
    await bridge.signInCode(['000000', '111111', '222222', '333333', '444444'].find((code) => !taken.includes(code)));
    assert.equal(await ended(), 'wrong_code');

    // "Not now" asks the app for nothing, and coming back shows the code again: the one challenge still works.
    // The code after the one that confirmed the enrolment, which is spent.
    await bridge.signInCode(authenticator(secret, 1));
    assert.equal(await ended(), 'connected');
    assert.equal(own.signedInTo(hostId), true);
    assert.equal((await bridge.accountState()).signedIn, true);
  });

  test('a locked account is said to be locked, and a reset of its password lets it in', async () => {
    const account = { email: 'riley@example.com', password: 'a password of their own' };
    await bridge.signInWith({ name: 'Riley Example', ...account });
    assert.equal(await ended(), 'connected');

    const said: unknown[] = [];
    for (let i = 0; i < 5; i++) {
      await bridge.signInWith({ email: account.email, password: 'not the password' });
      said.push(await ended());
    }
    // The server's limit is five failures; this computer knows of the lock it then holds.
    assert.deepEqual(said, ['wrong_password', 'wrong_password', 'wrong_password', 'wrong_password', 'locked']);
    await bridge.signInWith(account);
    assert.equal(await ended(), 'locked');

    const password = 'another password of their own';
    assert.deepEqual(await bridge.resetPassword({ email: account.email, password, signIn: true }), { ok: true });
    assert.equal(await ended(), 'connected');
    const listed = await bridge.accounts();
    assert.equal(listed.ok && listed.accounts.find((a) => a.email === account.email)?.locked, false);
  });
});
