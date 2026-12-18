import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GraphBroker, type GraphRequest } from './graph.ts';

const G = 'https://graph.microsoft.com/v1.0';

/** A fake Graph: the app folder is 'root' in drive 'd1'; 'lock' and 'doc' are files, 'sess' a session folder, 'other' a folder elsewhere. */
function fakeGraph() {
  const calls: { url: string; method: string; auth: string | null }[] = [];
  const items: Record<string, unknown> = {
    lock: { id: 'lock', name: 'lock-f1-abc.json', file: {}, parentReference: { driveId: 'd1', id: 'proj' } },
    doc: { id: 'doc', name: 'project.json', file: {}, parentReference: { driveId: 'd1', id: 'proj' } },
    sess: { id: 'sess', name: 'L2', folder: {}, parentReference: { driveId: 'd1', id: 'root' } },
    other: { id: 'other', name: 'Documents', folder: {}, parentReference: { driveId: 'd1', id: 'top' } },
  };
  const fetchFn = async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get('authorization');
    const method = init.method ?? 'GET';
    calls.push({ url, method, auth });
    const path = decodeURIComponent(new URL(url).pathname.replace(/^\/v1\.0/, ''));
    if (path === '/me/drive/special/approot') return Response.json({ id: 'root', parentReference: { driveId: 'd1' } });
    if (path === '/drives/d1/items/sess:/session.json') return Response.json({ id: 'm' });
    if (path.endsWith(':/session.json')) return Response.json({ error: {} }, { status: 404 });
    const m = /^\/drives\/d1\/items\/([^/]+)$/.exec(path);
    if (m && method === 'GET') return items[m[1]!] ? Response.json(items[m[1]!]) : Response.json({ error: {} }, { status: 404 });
    if (m && method === 'DELETE') return new Response(null, { status: 204 });
    if (path === '/drives/d1/items/doc/content') return new Response(null, { status: 302, headers: { location: 'https://public.dm.files.1drv.com/abc' } });
    if (url.startsWith('https://public.dm.files.1drv.com/')) return new Response('pdf bytes');
    return Response.json({ ok: true, path });
  };
  const token = async (scopes: string[]) => (scopes[0] === 'Files.ReadWrite.All' ? null : `T:${scopes[0]}`);
  return { broker: new GraphBroker(token, fetchFn), calls };
}

const req = (url: string, more: Partial<GraphRequest> = {}): GraphRequest => ({ url, method: 'GET', headers: {}, level: 0, ...more });
const text = (b: Uint8Array) => new TextDecoder().decode(b);

test('only Graph is ever sent the token, and page headers cannot replace it', async () => {
  const { broker, calls } = fakeGraph();
  for (const url of ['https://evil.example/v1.0/me', 'https://graph.microsoft.com.evil.example/v1.0/x', 'http://graph.microsoft.com/v1.0/x', 'https://user@graph.microsoft.com/v1.0/x']) {
    const r = await broker.request(req(url));
    assert.equal(r.status, 400, url);
  }
  assert.equal(calls.length, 0);
  await broker.request(req(`${G}/me/drive/special/approot`, { headers: { Authorization: 'Bearer stolen', 'content-type': 'application/json' } }));
  assert.equal(calls.at(-1)!.auth, 'Bearer T:Files.ReadWrite.AppFolder');
});

test('wider access only for sharing calls and other drives', async () => {
  const { broker, calls } = fakeGraph();
  assert.equal((await broker.request(req(`${G}/drives/d1/items/doc/children`, { level: 1 }))).status, 403, 'own folder: app folder only');
  assert.equal((await broker.request(req(`${G}/drives/d1/items/doc/createLink`, { method: 'POST', level: 1 }))).status, 200);
  assert.equal(calls.at(-1)!.auth, 'Bearer T:Files.ReadWrite');
  assert.equal((await broker.request(req(`${G}/drives/d1/items/doc/createLink`, { method: 'POST', level: 2 }))).status, 403, 'sharing never needs files shared with you');
  const shared = await broker.request(req(`${G}/shares/u!abc/driveItem`, { level: 2 }));
  assert.equal(shared.authNeeded, true, 'no token for that level without a sign-in');
  assert.equal((await broker.request(req(`${G}/drives/d2/items/x/children`, { level: 1 }))).status, 200, "someone else's drive may step up");
});

test('deletes only lock files and session folders in the app folder', async () => {
  const { broker } = fakeGraph();
  const del = (id: string) => broker.request(req(`${G}/drives/d1/items/${id}`, { method: 'DELETE' }));
  assert.equal((await del('lock')).status, 204);
  assert.equal((await del('sess')).status, 204);
  const doc = await del('doc');
  assert.equal(doc.status, 403);
  assert.match(text(doc.body), /only deletes its own lock files/);
  assert.equal((await del('other')).status, 403);
  assert.equal((await broker.request(req(`${G}/drives/d1/items/doc/permissions/p1`, { method: 'DELETE', level: 1 }))).status, 200, 'stop sharing');
  assert.equal((await broker.request(req(`${G}/drives/d1/root`, { method: 'DELETE' }))).status, 403);
});

test('file content follows the download redirect without the token', async () => {
  const { broker, calls } = fakeGraph();
  const r = await broker.request(req(`${G}/drives/d1/items/doc/content`));
  assert.equal(text(r.body), 'pdf bytes');
  assert.equal(calls.at(-1)!.auth, null);
});

/** The calls the app makes to manage sharing, on a drive and item. */
const sharing = (drive: string, item = 'it1') => ({
  link: { url: `${G}/drives/${drive}/items/${item}/createLink`, method: 'POST' },
  invite: { url: `${G}/drives/${drive}/items/${item}/invite`, method: 'POST' },
  list: { url: `${G}/drives/${drive}/items/${item}/permissions?$select=id,roles,grantedToV2,link`, method: 'GET' },
  change: { url: `${G}/drives/${drive}/items/${item}/permissions/aB1-_=`, method: 'PATCH' },
  remove: { url: `${G}/drives/${drive}/items/${item}/permissions/aB1-_=`, method: 'DELETE' },
});
const LIBRARY = 'b!Zr4-_Library01';

test('sharing in a drive that is not the person\'s own may use the wider access, and only there', async () => {
  const { broker, calls } = fakeGraph();
  for (const [name, c] of Object.entries(sharing(LIBRARY))) {
    const r = await broker.request(req(c.url, { method: c.method, level: 1 }));
    assert.equal(r.status, 200, `${name} at level 1`);
  }
  // The test token source has no level-2 token without a sign-in: reaching it proves the level was allowed.
  for (const [name, c] of Object.entries(sharing(LIBRARY))) {
    const r = await broker.request(req(c.url, { method: c.method, level: 2 }));
    assert.equal(r.authNeeded, true, `${name} at level 2 is allowed, and asks for a sign-in`);
  }
  assert.ok(calls.every((c) => !c.url.includes('evil')));
  // In the person's own drive sharing stays at the OneDrive level.
  for (const [name, c] of Object.entries(sharing('d1'))) {
    assert.equal((await broker.request(req(c.url, { method: c.method, level: 2 }))).status, 403, `${name} in the own drive is capped`);
    assert.equal((await broker.request(req(c.url, { method: c.method, level: 1 }))).status, 200, name);
  }
});

test('sharing in another drive stays capped when the own drive cannot be learned', async () => {
  const broker = new GraphBroker(async (s) => `T:${s[0]}`, async () => new Response('{}', { status: 500 }));
  const c = sharing(LIBRARY).link;
  assert.equal((await broker.request(req(c.url, { method: c.method, level: 2 }))).status, 403);
});

test('sharing calls with odd drive, item or permission IDs, queries or methods are refused', async () => {
  const { broker, calls } = fakeGraph();
  const long = 'a'.repeat(129);
  const bad: [string, string, string][] = [
    ['dot segments', `${G}/drives/${LIBRARY}/items/../items/it1/createLink`, 'POST'],
    ['encoded dots', `${G}/drives/%2e%2e/items/it1/createLink`, 'POST'],
    ['encoded slash in drive', `${G}/drives/a%2fb/items/it1/createLink`, 'POST'],
    ['encoded slash in item', `${G}/drives/${LIBRARY}/items/x%2f..%2f..%2fme/invite`, 'POST'],
    ['encoded ../ in item', `${G}/drives/${LIBRARY}/items/..%2f..%2fusers/permissions`, 'GET'],
    ['encoded question mark', `${G}/drives/${LIBRARY}/items/it1%3fx=1/createLink`, 'POST'],
    ['encoded hash', `${G}/drives/${LIBRARY}/items/it1%23/createLink`, 'POST'],
    ['query on a link', `${G}/drives/${LIBRARY}/items/it1/createLink?x=1`, 'POST'],
    ['query other than $select', `${G}/drives/${LIBRARY}/items/it1/permissions?$expand=children`, 'GET'],
    ['injected select', `${G}/drives/${LIBRARY}/items/it1/permissions?$select=id&$top=1`, 'GET'],
    ['fragment', `${G}/drives/${LIBRARY}/items/it1/createLink#x`, 'POST'],
    ['backslash', `${G}/drives/${LIBRARY}\\evil/items/it1/createLink`, 'POST'],
    ['encoded backslash', `${G}/drives/${LIBRARY}%5cevil/items/it1/createLink`, 'POST'],
    ['colon path', `${G}/drives/${LIBRARY}/items/root:/folder:/invite`, 'POST'],
    ['dot in item', `${G}/drives/${LIBRARY}/items/it.1/invite`, 'POST'],
    ['long drive', `${G}/drives/${long}/items/it1/createLink`, 'POST'],
    ['long item', `${G}/drives/${LIBRARY}/items/${long}/invite`, 'POST'],
    ['long permission', `${G}/drives/${LIBRARY}/items/it1/permissions/${'p'.repeat(257)}`, 'DELETE'],
    ['empty item', `${G}/drives/${LIBRARY}/items//createLink`, 'POST'],
    ['odd case still checked', `${G}/drives/${LIBRARY}/items/a%2fb/CREATELINK`, 'POST'],
    ['permission with a second segment', `${G}/drives/${LIBRARY}/items/it1/permissions/p1/x/permissions`, 'GET'],
    ['link by GET', `${G}/drives/${LIBRARY}/items/it1/createLink`, 'GET'],
    ['invite by DELETE', `${G}/drives/${LIBRARY}/items/it1/invite`, 'DELETE'],
    ['list by POST', `${G}/drives/${LIBRARY}/items/it1/permissions`, 'POST'],
    ['sharing under /shares', `${G}/shares/u!abc/driveItem/permissions`, 'GET'],
  ];
  for (const [name, url, method] of bad) {
    for (const level of [1, 2]) {
      const r = await broker.request(req(url, { method, level }));
      assert.equal(r.status, 400, `${name} (level ${level})`);
      assert.match(text(r.body), /sharing request is not allowed/);
    }
  }
  assert.equal(calls.length, 0, 'nothing was sent to Graph');
});

test('wider access is not given to Graph endpoints that are not sharing calls on another drive', async () => {
  const { broker } = fakeGraph();
  assert.equal((await broker.request(req(`${G}/me/drive/root/children`, { level: 2 }))).status, 403);
  assert.equal((await broker.request(req(`${G}/sites/root`, { level: 2 }))).status, 403);
  assert.equal((await broker.request(req(`${G}/me`, { level: 1 }))).status, 403);
  assert.equal((await broker.request(req(`${G}/drives/d1/items/doc/versions`, { level: 2 }))).status, 403, 'own drive, not sharing');
});
