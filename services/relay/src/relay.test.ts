import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type http from 'node:http';
import { clientAddress, SessionRateLimiter } from './rateLimit.ts';
import { DEFAULT_UPLOAD_TIMEOUT_MS, startTestRelay } from './server.ts';
import { diskBacking, hashKey, MAX_PROPS_BYTES, RelayError, RelayStore } from './store.ts';

const HOST_KEY = 'h'.repeat(40);
const GUEST_KEY = 'g'.repeat(40);
const OTHER_KEY = 'o'.repeat(40);

let relay: Awaited<ReturnType<typeof startTestRelay>>;
before(async () => {
  relay = await startTestRelay();
});
after(() => relay.close());

const api = (p: string) => `${relay.url}/relay/v1${p}`;
const props = (o: Record<string, string>) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function newFolder(key = HOST_KEY): Promise<{ writeCap: string; readCap: string }> {
  const res = await fetch(api('/folders'), { method: 'POST', headers: { 'x-relay-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Level 2 review' }) });
  assert.equal(res.status, 201);
  return (await res.json()) as { writeCap: string; readCap: string };
}

async function upload(cap: string, key: string, name: string, body: string, p: Record<string, string> = {}) {
  return fetch(api(`/f/${cap}/files`), { method: 'POST', headers: { 'x-relay-key': key, 'x-relay-name': encodeURIComponent(name), 'x-relay-props': props(p), 'content-type': 'application/json' }, body });
}

interface Listed {
  canWrite: boolean;
  owner: boolean;
  files: { id: string; name: string; version: string; size: number; properties: Record<string, string>; mine: boolean }[];
}
const list = async (cap: string, key?: string): Promise<Listed> => (await (await fetch(api(`/f/${cap}`), { headers: key ? { 'x-relay-key': key } : {} })).json()) as Listed;

test('a folder keeps files with their properties, and says which are the caller’s', async () => {
  const { writeCap } = await newFolder();
  const made = await upload(writeCap, HOST_KEY, 'session.json', '{"v":1}', { nbRole: 'manifest' });
  assert.equal(made.status, 201);
  const seat = await upload(writeCap, GUEST_KEY, 'Guest (ab12).nbseat', '{"v":2}', { nbRole: 'seat', nbName: 'Guest' });
  assert.equal(seat.status, 201);
  const asGuest = await list(writeCap, GUEST_KEY);
  assert.equal(asGuest.canWrite, true);
  assert.equal(asGuest.owner, false);
  assert.deepEqual(
    asGuest.files.map((f) => [f.name, f.properties.nbRole, f.size, f.version, f.mine]),
    [
      ['session.json', 'manifest', 7, '1', false],
      ['Guest (ab12).nbseat', 'seat', 7, '1', true],
    ],
  );
  const asHost = await list(writeCap, HOST_KEY);
  assert.equal(asHost.owner, true);
  const id = asHost.files[0]!.id;
  const got = await fetch(api(`/f/${writeCap}/files/${id}`));
  assert.equal(await got.text(), '{"v":1}');
  // Bytes, never a page a browser would render.
  assert.equal(got.headers.get('content-type'), 'application/octet-stream');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
});

test('only the browser that made a file, or the host, may change or delete it', async () => {
  const { writeCap } = await newFolder();
  const seat = (await (await upload(writeCap, GUEST_KEY, 'g.nbseat', '{}', { nbSeen: '1' })).json()) as { id: string };
  const put = (key: string) => fetch(api(`/f/${writeCap}/files/${seat.id}`), { method: 'PUT', headers: { 'x-relay-key': key }, body: 'changed' });
  assert.equal((await put(OTHER_KEY)).status, 403);
  const own = await put(GUEST_KEY);
  assert.equal(own.status, 200);
  assert.equal(((await own.json()) as { version: string }).version, '2');
  const patch = (key: string) => fetch(api(`/f/${writeCap}/files/${seat.id}`), { method: 'PATCH', headers: { 'x-relay-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ properties: { nbSeen: '2' } }) });
  assert.equal((await patch(OTHER_KEY)).status, 403);
  const patched = (await (await patch(HOST_KEY)).json()) as { version: string; properties: Record<string, string> };
  assert.deepEqual([patched.version, patched.properties.nbSeen], ['3', '2']);
  assert.equal((await fetch(api(`/f/${writeCap}/files/${seat.id}`), { method: 'DELETE', headers: { 'x-relay-key': OTHER_KEY } })).status, 403);
  assert.equal((await fetch(api(`/f/${writeCap}/files/${seat.id}`), { method: 'DELETE', headers: { 'x-relay-key': GUEST_KEY } })).status, 200);
  assert.deepEqual((await list(writeCap)).files, []);
});

test('the read link only views; writes need a key; unknown links are not found', async () => {
  const { writeCap, readCap } = await newFolder();
  assert.equal((await upload(readCap, GUEST_KEY, 'x.nbseat', '{}')).status, 403);
  assert.equal((await list(readCap, GUEST_KEY)).canWrite, false);
  // The host writes through either link.
  assert.equal((await upload(readCap, HOST_KEY, 'doc.pdf', '%PDF')).status, 201);
  assert.equal((await fetch(api(`/f/${writeCap}/files`), { method: 'POST', headers: { 'x-relay-name': 'a' }, body: 'x' })).status, 401);
  assert.equal((await fetch(api(`/f/${'A'.repeat(22)}`))).status, 404);
  assert.equal((await fetch(api('/f/not-a-token'))).status, 404);
});

test('ending a session removes it for everyone and only the host may', async () => {
  const { writeCap, readCap } = await newFolder();
  await upload(writeCap, GUEST_KEY, 'g.nbseat', '{}');
  assert.equal((await fetch(api(`/f/${writeCap}`), { method: 'DELETE', headers: { 'x-relay-key': GUEST_KEY } })).status, 403);
  assert.equal((await fetch(api(`/f/${writeCap}`), { method: 'DELETE', headers: { 'x-relay-key': HOST_KEY } })).status, 200);
  assert.equal((await fetch(api(`/f/${writeCap}`))).status, 404);
  assert.equal((await fetch(api(`/f/${readCap}`))).status, 404);
});

test('limits: a file over the size limit is refused before it is stored', async () => {
  const small = await startTestRelay({ store: new RelayStore((await import('./store.ts')).memoryBacking(), { maxFileBytes: 10 }) });
  try {
    const res = await fetch(`${small.url}/relay/v1/folders`, { method: 'POST', headers: { 'x-relay-key': HOST_KEY }, body: '{}' });
    const { writeCap } = (await res.json()) as { writeCap: string };
    const big = await fetch(`${small.url}/relay/v1/f/${writeCap}/files`, { method: 'POST', headers: { 'x-relay-key': HOST_KEY, 'x-relay-name': 'big' }, body: 'x'.repeat(11) });
    assert.equal(big.status, 413);
    assert.equal(small.store.totalBytes, 0);
    const ok = await fetch(`${small.url}/relay/v1/f/${writeCap}/files`, { method: 'POST', headers: { 'x-relay-key': HOST_KEY, 'x-relay-name': 'ok' }, body: 'x'.repeat(10) });
    assert.equal(ok.status, 201);
    assert.equal(small.store.totalBytes, 10);
  } finally {
    await small.close();
  }
});

/** Reads Server-Sent Events from a stream until `count` arrive. */
async function nextEvents(res: Response, count: number): Promise<string[]> {
  const reader = res.body!.getReader();
  const out: string[] = [];
  let buf = '';
  while (out.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += Buffer.from(value).toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? (/^data:/m.test(block) ? 'change' : null);
      if (event) out.push(event);
    }
  }
  reader.releaseLock();
  return out;
}

test('everyone listening hears each change, and hears the session end', async () => {
  const { writeCap } = await newFolder();
  const controller = new AbortController();
  const stream = await fetch(api(`/f/${writeCap}/events`), { signal: controller.signal });
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  assert.deepEqual(await nextEvents(stream, 1), ['hello']);
  await upload(writeCap, GUEST_KEY, 'g.nbseat', '{}');
  assert.deepEqual(await nextEvents(stream, 1), ['change']);
  await fetch(api(`/f/${writeCap}`), { method: 'DELETE', headers: { 'x-relay-key': HOST_KEY } });
  assert.deepEqual(await nextEvents(stream, 1), ['removed']);
  controller.abort();
});

test('sessions kept on disk are there after a restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-'));
  try {
    const first = await startTestRelay({ store: new RelayStore(diskBacking(dir)) });
    const made = await fetch(`${first.url}/relay/v1/folders`, { method: 'POST', headers: { 'x-relay-key': HOST_KEY }, body: '{"name":"Kept"}' });
    const { writeCap } = (await made.json()) as { writeCap: string };
    await fetch(`${first.url}/relay/v1/f/${writeCap}/files`, { method: 'POST', headers: { 'x-relay-key': GUEST_KEY, 'x-relay-name': 'a.nbsnap' }, body: 'abc' });
    await first.close();
    const store = new RelayStore(diskBacking(dir));
    await store.load();
    const second = await startTestRelay({ store });
    try {
      const listed = (await (await fetch(`${second.url}/relay/v1/f/${writeCap}`, { headers: { 'x-relay-key': GUEST_KEY } })).json()) as Listed;
      assert.deepEqual(listed.files.map((f) => [f.name, f.mine]), [['a.nbsnap', true]]);
      assert.equal(await (await fetch(`${second.url}/relay/v1/f/${writeCap}/files/${listed.files[0]!.id}`)).text(), 'abc');
      assert.equal(store.totalBytes, 3);
    } finally {
      await second.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the web app is served from its folder and nothing outside it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-web-'));
  const web = path.join(dir, 'dist');
  await fs.mkdir(web);
  await fs.writeFile(path.join(web, 'index.html'), '<!doctype html><title>app</title>');
  await fs.writeFile(path.join(dir, 'secret.txt'), 'no');
  const served = await startTestRelay({ webDir: web });
  try {
    const page = await fetch(`${served.url}/`);
    assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await page.text(), /<title>app<\/title>/);
    assert.equal((await fetch(`${served.url}/..%2Fsecret.txt`)).status, 404);
    assert.equal((await fetch(`${served.url}/%2e%2e/secret.txt`)).status, 404);
  } finally {
    await served.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('browsers on another origin may call it (CORS), and preflights name the relay headers', async () => {
  const pre = await fetch(api('/folders'), { method: 'OPTIONS', headers: { origin: 'https://app.example', 'access-control-request-method': 'POST' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.match(pre.headers.get('access-control-allow-headers') ?? '', /x-relay-key/);
  const limited = await startTestRelay({ allowedOrigins: ['https://app.example'] });
  try {
    const ok = await fetch(`${limited.url}/relay/v1/info`, { headers: { origin: 'https://app.example' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://app.example');
    const other = await fetch(`${limited.url}/relay/v1/info`, { headers: { origin: 'https://elsewhere.example' } });
    assert.equal(other.headers.get('access-control-allow-origin'), null);
  } finally {
    await limited.close();
  }
});

test('a change that waited behind the end of a session is refused, and does not bring the session back on disk', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-'));
  try {
    const disk = diskBacking(dir);
    // Holds the first upload's bytes until released, so the end of the session queues behind it.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let hold = true;
    const store = new RelayStore({
      ...disk,
      async writeBlob(f, id, bytes) {
        if (hold) {
          hold = false;
          await held;
        }
        return disk.writeBlob(f, id, bytes);
      },
    });
    const host = hashKey(HOST_KEY);
    const folder = await store.createFolder('Ends', host);
    const first = store.createFile(folder.writeCap, host, 'a.nbsnap', 'application/octet-stream', {}, new Uint8Array([1]));
    const ended = store.deleteFolder(folder.writeCap, host);
    const late = store.createFile(folder.writeCap, host, 'b.nbsnap', 'application/octet-stream', {}, new Uint8Array([2, 3]));
    release();
    await first;
    await ended;
    await assert.rejects(late, (err: unknown) => err instanceof RelayError && err.status === 404);
    assert.equal(store.totalBytes, 0);
    const reloaded = new RelayStore(diskBacking(dir));
    await reloaded.load();
    assert.equal(reloaded.folderCount, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('properties added one change at a time are held to the same limit as one change', async () => {
  const { writeCap } = await newFolder();
  const seat = (await (await upload(writeCap, GUEST_KEY, 'g.nbseat', '{}')).json()) as { id: string };
  const patch = (properties: Record<string, string>) => fetch(api(`/f/${writeCap}/files/${seat.id}`), { method: 'PATCH', headers: { 'x-relay-key': GUEST_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ properties }) });
  // Each change is a bit over half the limit on its own: fine alone, too much together.
  const value = 'x'.repeat(MAX_PROPS_BYTES / 2);
  assert.equal((await patch({ a: value })).status, 200);
  assert.equal((await patch({ b: value })).status, 400);
  // Replacing a value does not grow the set, so it is still allowed.
  assert.equal((await patch({ a: 'short' })).status, 200);
});

test('a malformed web address is not found, not a relay failure', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-web-'));
  await fs.writeFile(path.join(dir, 'index.html'), '<!doctype html>');
  const served = await startTestRelay({ webDir: dir });
  try {
    assert.equal((await fetch(`${served.url}/%E0%A4%A`)).status, 404);
  } finally {
    await served.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the server gives request bodies a time limit (event streams, already received, are not cut by it)', () => {
  assert.ok(DEFAULT_UPLOAD_TIMEOUT_MS > 0);
  assert.equal(relay.server.requestTimeout, DEFAULT_UPLOAD_TIMEOUT_MS);
});

test('one address may start a burst of sessions, then one more each time the allowance comes back', () => {
  let now = 0;
  const limit = new SessionRateLimiter({ burst: 3, perHour: 6, now: () => now });
  // Three at once; the fourth waits for one start, 3600 / 6 = 600 seconds.
  assert.deepEqual([1, 2, 3, 4].map(() => limit.take('192.0.2.1')), [0, 0, 0, 600]);
  // Another address has its own bucket.
  assert.equal(limit.take('192.0.2.2'), 0);
  now = 599_000;
  assert.equal(limit.take('192.0.2.1'), 1);
  now = 600_000;
  assert.equal(limit.take('192.0.2.1'), 0);
  // Much later the bucket is full again, never fuller than the burst.
  now = 100 * 3_600_000;
  assert.deepEqual([1, 2, 3, 4].map(() => limit.take('192.0.2.1')), [0, 0, 0, 600]);
  // A burst of 0 turns the limit off.
  const off = new SessionRateLimiter({ burst: 0, perHour: 0 });
  assert.deepEqual([1, 2, 3].map(() => off.take('192.0.2.1')), [0, 0, 0]);
});

test('the limiter remembers a bounded number of addresses, forgetting the least recently used', () => {
  const limit = new SessionRateLimiter({ burst: 1, perHour: 1, maxClients: 2, now: () => 0 });
  assert.equal(limit.take('192.0.2.1'), 0);
  assert.equal(limit.take('192.0.2.2'), 0);
  assert.equal(limit.take('192.0.2.1'), 3600);
  // A third address pushes out .2 (used least recently), not .1, which stays limited.
  assert.equal(limit.take('192.0.2.3'), 0);
  assert.equal(limit.size, 2);
  assert.equal(limit.take('192.0.2.1'), 3600);
  assert.equal(limit.take('192.0.2.2'), 0);
});

test('requests count against their address: IPv4 in IPv6 as IPv4, IPv6 by its /64, a proxy’s address only when trusted', () => {
  const req = (remoteAddress: string, xff?: string) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} }) as unknown as http.IncomingMessage;
  assert.equal(clientAddress(req('::ffff:192.0.2.7')), '192.0.2.7');
  assert.equal(clientAddress(req('2001:db8:1:2:aaaa::1')), '2001:db8:1:2::/64');
  assert.equal(clientAddress(req('2001:db8:1:2:bbbb:cccc:dddd:eeee')), '2001:db8:1:2::/64');
  assert.equal(clientAddress(req('2001:0db8::1')), '2001:db8:0:0::/64');
  // Without trustProxy a client cannot pick its own address by sending the header.
  assert.equal(clientAddress(req('192.0.2.9', '198.51.100.1')), '192.0.2.9');
  // Behind a trusted proxy, the last address it added; whatever the client sent before is ignored.
  assert.equal(clientAddress(req('10.0.0.2', '198.51.100.1, 203.0.113.5'), true), '203.0.113.5');
  assert.equal(clientAddress(req('10.0.0.2', 'not an address'), true), '10.0.0.2');
});

test('starting sessions past the allowance is refused with 429 and a Retry-After, and other routes are not limited', async () => {
  let now = 0;
  const limited = await startTestRelay({ sessionRate: { burst: 2, perHour: 60, now: () => now } });
  try {
    const start = () => fetch(`${limited.url}/relay/v1/folders`, { method: 'POST', headers: { 'x-relay-key': HOST_KEY, 'content-type': 'application/json' }, body: '{}' });
    assert.equal((await start()).status, 201);
    const made = (await (await start()).json()) as { writeCap: string };
    const refused = await start();
    assert.equal(refused.status, 429);
    // 60 an hour: one more after 60 seconds.
    assert.equal(refused.headers.get('retry-after'), '60');
    assert.equal(limited.store.folderCount, 2);
    // Working in a session is not limited.
    assert.equal((await fetch(`${limited.url}/relay/v1/f/${made.writeCap}`)).status, 200);
    now = 60_000;
    assert.equal((await start()).status, 201);
  } finally {
    await limited.close();
  }
});

test('event streams across all sessions are capped; a closed one makes room for the next', async () => {
  const capped = await startTestRelay({ maxStreams: 2 });
  const controllers: AbortController[] = [];
  try {
    const folder = async () => ((await (await fetch(`${capped.url}/relay/v1/folders`, { method: 'POST', headers: { 'x-relay-key': HOST_KEY, 'content-type': 'application/json' }, body: '{}' })).json()) as { writeCap: string }).writeCap;
    const listen = async (cap: string) => {
      const controller = new AbortController();
      controllers.push(controller);
      return { controller, res: await fetch(`${capped.url}/relay/v1/f/${cap}/events`, { signal: controller.signal }) };
    };
    // Two sessions, one stream each: the relay's two.
    const a = await listen(await folder());
    const b = await listen(await folder());
    assert.deepEqual(await nextEvents(a.res, 1), ['hello']);
    assert.deepEqual(await nextEvents(b.res, 1), ['hello']);
    const third = await folder();
    const refused = await listen(third);
    assert.equal(refused.res.status, 503);
    // One closes: the server sees it go, and the next stream is let in.
    a.controller.abort();
    let next = await listen(third);
    while (next.res.status === 503) {
      await new Promise((resolve) => setImmediate(resolve));
      next = await listen(third);
    }
    assert.equal(next.res.status, 200);
    assert.deepEqual(await nextEvents(next.res, 1), ['hello']);
  } finally {
    for (const c of controllers) c.abort();
    await capped.close();
  }
});
