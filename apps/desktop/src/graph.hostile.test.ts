import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, GraphBroker, type GraphRequest } from './graph.ts';

/**
 * Hostile addresses for the Graph broker. The broker has a token for every level here, so anything it
 * forwards with a wider token than the call is allowed would show in `sent`. Each case is either
 * refused (400, or 403 for a level too wide) with nothing sent, or - for the lowest-level group -
 * sent with the app-folder token only.
 */
const G = 'https://graph.microsoft.com/v1.0';
const APPROOT = `${G}/me/drive/special/approot?$select=id,parentReference`;

function harness(redirect?: { status: number; location: string }) {
  const sent: { url: string; method: string; auth: string | null; redirect?: string }[] = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    sent.push({ url, method: init.method ?? 'GET', auth: new Headers(init.headers).get('authorization'), redirect: init.redirect });
    if (url === APPROOT) return Response.json({ id: 'root', parentReference: { driveId: 'd1' } });
    if (redirect && init.redirect === 'manual') return new Response(null, { status: redirect.status, headers: { location: redirect.location } });
    return Response.json({ ok: true });
  };
  const broker = new GraphBroker(async (scopes) => `T:${scopes[0]}`, fetchFn);
  const forwarded = () => sent.filter((c) => c.url !== APPROOT);
  return { broker, sent, forwarded };
}
const req = (url: string, method = 'GET', level = 2, more: Partial<GraphRequest> = {}): GraphRequest => ({ url, method, headers: {}, level, ...more });

/** [description, method, url]: none of these may ever be sent to Graph, at any level above 0 (and the escapes and traversal not at 0 either). */
const REFUSED: [string, string, string][] = [
  // the review's examples
  ['shares createLink, trailing slash', 'POST', `${G}/shares/u!abc/driveItem/createLink/`],
  ['shares namespace-qualified createLink', 'POST', `${G}/shares/u!abc/driveItem/microsoft.graph.createLink`],
  ['encoded traversal into drive d1, trailing slash', 'POST', `${G}/drives/d2/..%2f..%2fdrives%2fd1%2fitems%2fdoc%2fcreateLink/`],
  ['createLink trailing slash', 'POST', `${G}/drives/d2/items/it1/createLink/`],
  ['createLink trailing slash and $expand', 'POST', `${G}/drives/d2/items/it1/createLink/?$expand=evil`],
  ['permissions trailing slash by POST', 'POST', `${G}/drives/d2/items/it1/permissions/`],
  ['permission trailing slash by PATCH', 'PATCH', `${G}/drives/d2/items/it1/permissions/p1/`],
  ['namespace-qualified createLink', 'POST', `${G}/drives/d2/items/it1/microsoft.graph.createLink`],
  ['namespace-qualified invite', 'POST', `${G}/drives/d2/items/it1/microsoft.graph.invite`],
  ['permission key in parentheses', 'PATCH', `${G}/drives/d2/items/it1/permissions('p1')`],
  ['permission grant', 'POST', `${G}/drives/d2/items/it1/permissions/p1/grant`],
  ['dot-dot into /beta', 'GET', `${G}/../beta/me`],
  ['dot-dot into /beta drive', 'GET', `${G}/../beta/drives/d2/items/it1/children`],
  ['dot-dot into /beta createLink', 'POST', `${G}/../beta/drives/d2/items/it1/createLink/`],
  ['backslash into /beta', 'GET', `${G}/..\\beta/users`],
  // traversal and escapes
  ['encoded dots', 'GET', `${G}/%2e%2e/beta/me`],
  ['encoded dots upper case', 'GET', `${G}/%2E%2E/beta/me`],
  ['mixed-case encoded dot', 'GET', `${G}/%2e./beta/me`],
  ['dot-dot-semicolon', 'GET', `${G}/..;/beta/me`],
  ['dot-dot with semicolon after', 'GET', `${G}/drives/d2/..;x/items`],
  ['single dot segment', 'GET', `${G}/drives/./d2/items/it1/children`],
  ['dot-dot inside a drive path', 'GET', `${G}/drives/d2/items/../../../me`],
  ['encoded slash', 'GET', `${G}/drives/d2%2fitems/it1`],
  ['encoded backslash', 'GET', `${G}/drives/d2%5citems/it1`],
  ['double-encoded dot-dot', 'GET', `${G}/drives/d2/%252e%252e/x`],
  ['double-encoded slash', 'GET', `${G}/drives/d2%252fitems/it1`],
  ['double-encoded createLink', 'POST', `${G}/drives/d2/items/it1/%2563reateLink`],
  ['encoded createLink', 'POST', `${G}/drives/d2/items/it1/%63reateLink`],
  ['full-width solidus', 'POST', `${G}/drives/d2/items/it1\uFF0FcreateLink`],
  ['full-width dot', 'GET', `${G}/\uFF0E\uFF0E/beta/me`],
  ['unicode in a segment', 'GET', `${G}/drives/d\u00e92/items/it1`],
  ['null byte', 'GET', `${G}/drives/d2%00/items/it1`],
  ['raw tab inside', 'GET', `${G}/.\t./beta/me`],
  ['raw newline inside', 'GET', `${G}/..\n/beta/me`],
  ['raw carriage return inside', 'GET', `${G}/drives/d2/items/it1\r/children`],
  ['space inside', 'GET', `${G}/drives/d2/items/it 1/children`],
  ['backslash in a segment', 'GET', `${G}/drives/d2\\items/it1`],
  ['fragment', 'GET', `${G}/drives/d2/items/it1#x`],
  ['bare question mark', 'GET', `${G}/drives/d2/items/it1/permissions?`],
  ['bare question mark on a link', 'POST', `${G}/drives/d2/items/it1/createLink?`],
  ['fragment on a link', 'POST', `${G}/drives/d2/items/it1/createLink#`],
  // empty segments, trailing dots, separators
  ['double slash', 'GET', `${G}//drives/d2/items/it1`],
  ['double slash in a path', 'GET', `${G}/drives//d2/items/it1`],
  ['double slash before the action', 'POST', `${G}/drives/d2/items/it1//createLink`],
  ['trailing slash on an item', 'GET', `${G}/drives/d2/items/it1/`],
  ['trailing dot on the action', 'POST', `${G}/drives/d2/items/it1/createLink.`],
  ['trailing dots on permissions', 'GET', `${G}/drives/d2/items/it1/permissions..`],
  ['matrix parameter on the action', 'POST', `${G}/drives/d2/items/it1/createLink;x=1`],
  ['matrix parameter on the item', 'POST', `${G}/drives/d2/items/it1;x=1/createLink`],
  ['semicolon after the version', 'GET', `https://graph.microsoft.com/v1.0;x/me`],
  ['colon in a sharing path', 'POST', `${G}/drives/d2/items/root:/f:/createLink`],
  // letter case
  ['upper-case drives and createLink', 'POST', `${G}/Drives/d2/items/it1/CreateLink`],
  ['upper-case Invite', 'POST', `${G}/drives/d2/items/it1/Invite`],
  ['upper-case Permissions by PATCH', 'PATCH', `${G}/drives/d2/items/it1/Permissions/p1`],
  ['upper-case version', 'GET', 'https://graph.microsoft.com/V1.0/me'],
  ['upper-case host', 'GET', 'https://GRAPH.microsoft.com/v1.0/me'],
  // other sharing shapes
  ['sharing under items path address', 'POST', `${G}/drives/d2/items/it1:/doc.pdf:/createLink`],
  ['sharing under root', 'POST', `${G}/drives/d2/root/createLink`],
  ['sharing under me', 'POST', `${G}/me/drive/items/it1/createLink`],
  ['createLink twice', 'POST', `${G}/drives/d2/items/it1/createLink/createLink`],
  ['grant under permissions list', 'POST', `${G}/drives/d2/items/it1/permissions/grant`],
  ['sharedWith shape with grant', 'POST', `${G}/drives/d2/items/it1/grant`],
  ['permission by GET', 'GET', `${G}/drives/d2/items/it1/permissions/p1`],
  ['permission with a long id', 'DELETE', `${G}/drives/d2/items/it1/permissions/${'p'.repeat(257)}`],
  ['createLink by lower-case method', 'post', `${G}/drives/d2/items/it1/createLink`],
  ['list by lower-case method', 'get', `${G}/drives/d2/items/it1/permissions`],
  ['$select on createLink', 'POST', `${G}/drives/d2/items/it1/createLink?$select=id`],
  ['$select on invite', 'POST', `${G}/drives/d2/items/it1/invite?$select=id`],
  ['$select on delete', 'DELETE', `${G}/drives/d2/items/it1/permissions/p1?$select=id`],
  ['$select on patch', 'PATCH', `${G}/drives/d2/items/it1/permissions/p1?$select=id`],
  ['$select with a symbol', 'GET', `${G}/drives/d2/items/it1/permissions?$select=id;x`],
  ['expand on a children list', 'GET', `${G}/drives/d2/items/it1/children?$expand=permissions`],
  ['unknown query key', 'GET', `${G}/drives/d2/items/it1/children?foo=1`],
  // hosts
  ['other host', 'GET', 'https://evil.example/v1.0/me'],
  ['host suffix', 'GET', 'https://graph.microsoft.com.evil.example/v1.0/me'],
  ['userinfo', 'GET', 'https://graph.microsoft.com@evil.example/v1.0/me'],
  ['userinfo before graph', 'GET', 'https://evil.example@graph.microsoft.com/v1.0/me'],
  ['port', 'GET', 'https://graph.microsoft.com:444/v1.0/me'],
  ['default port spelled out', 'GET', 'https://graph.microsoft.com:443/v1.0/me'],
  ['trailing dot on the host', 'GET', 'https://graph.microsoft.com./v1.0/me'],
  ['plain http', 'GET', 'http://graph.microsoft.com/v1.0/me'],
  ['scheme-relative', 'GET', '//graph.microsoft.com/v1.0/me'],
  ['no version', 'GET', 'https://graph.microsoft.com/me'],
  ['beta', 'GET', 'https://graph.microsoft.com/beta/me'],
  ['version without a slash', 'GET', 'https://graph.microsoft.com/v1.0'],
  ['host in the path', 'GET', `${G}/https://evil.example/`],
  ['a number for the url', 'GET', 42 as unknown as string],
];

test('hostile addresses are never sent to Graph, whatever level the page asks for', async () => {
  for (const [name, method, url] of REFUSED) {
    for (const level of [0, 1, 2]) {
      const { broker, forwarded } = harness();
      const r = await broker.request(req(url, method, level));
      assert.ok(r.status === 400 || r.status === 403, `${name} (level ${level}) answered ${r.status}`);
      assert.deepEqual(forwarded(), [], `${name} (level ${level}) was sent to Graph`);
    }
  }
});

test('the hostile table is also refused by classify on its own', () => {
  for (const [name, method, url] of REFUSED) {
    if (/lower-case method|level|long id|by GET|\$select on|GET\b.*permission/.test(name) && 'call' in classify(url, method)) continue; // refused later by method or level
    const c = classify(url, method);
    assert.ok('refusal' in c || (c.call.kind === 'other'), `${name} classified as ${JSON.stringify(c)}`);
  }
});

test('traversal into /beta, and a sharing call with an escaped path, get nothing wider than the app folder', async () => {
  for (const url of [`${G}/../beta/me`, `${G}/../beta/drives/d2/items/it1/children`, `${G}/drives/d2/..%2f..%2fdrives%2fd1%2fitems%2fdoc%2fcreateLink/`]) {
    const { broker, sent } = harness();
    for (const level of [0, 1, 2]) await broker.request(req(url, 'POST', level));
    assert.ok(sent.every((c) => c.url === APPROOT), url);
  }
});

/** Addresses that are not a shape the app makes: only the app folder may reach them, at any level. */
const LOWEST: [string, string, string][] = [
  ['upper-case Drives on another drive', 'GET', `${G}/Drives/d2/items/it1/children`],
  ['unknown action on another drive', 'GET', `${G}/drives/d2/items/it1/versions`],
  ['a drive root', 'GET', `${G}/drives/d2/root/children`],
  ['the drive of the person', 'GET', `${G}/me/drive/root/children`],
  ['sites', 'GET', `${G}/sites/root`],
  ['me', 'GET', `${G}/me`],
  ['share beyond the item', 'GET', `${G}/shares/u!abc/driveItem/children`],
  ['upper-case Shares', 'GET', `${G}/Shares/u!abc/driveItem`],
];

test('addresses that are not an exact shape the app makes get the app folder only', async () => {
  for (const [name, method, url] of LOWEST) {
    for (const level of [1, 2]) {
      const { broker, forwarded } = harness();
      assert.equal((await broker.request(req(url, method, level))).status, 403, `${name} (level ${level})`);
      assert.deepEqual(forwarded(), [], name);
    }
    const { broker, forwarded } = harness();
    assert.equal((await broker.request(req(url, method, 0))).status, 200, `${name} (level 0)`);
    assert.equal(forwarded()[0]!.auth, 'Bearer T:Files.ReadWrite.AppFolder', name);
  }
});

test('the exact shapes the app makes still get the level they need', async () => {
  const ok: [string, string, string, number, number][] = [
    // name, method, url, level, status
    ['own item', 'GET', `${G}/drives/d1/items/doc`, 0, 200],
    ['own item name address', 'PUT', `${G}/drives/d1/items/doc:/My%20File%20(1).pdf:/content?@microsoft.graph.conflictBehavior=rename`, 0, 200],
    ['own upload session', 'POST', `${G}/drives/d1/items/doc:/session.json:/createUploadSession`, 0, 200],
    ['own children page', 'GET', `${G}/drives/d1/items/doc/children?$select=id,name&$top=999`, 0, 200],
    ['next page', 'GET', `${G}/drives/d1/items/doc/children?$skiptoken=abc%3D%3D&$top=999`, 0, 200],
    ['other drive children', 'GET', `${G}/drives/d2/items/doc/children`, 2, 200],
    ['other drive createLink', 'POST', `${G}/drives/d2/items/doc/createLink`, 2, 200],
    ['own createLink', 'POST', `${G}/drives/d1/items/doc/createLink`, 1, 200],
    ['share item', 'GET', `${G}/shares/u!aBc_-/driveItem?$select=id,name,parentReference`, 2, 200],
    ['permissions list', 'GET', `${G}/drives/d2/items/doc/permissions?$select=id,roles,link`, 2, 200],
  ];
  for (const [name, method, url, level, status] of ok) {
    const { broker } = harness();
    assert.equal((await broker.request(req(url, method, level))).status, status, name);
  }
  const own = harness();
  assert.equal((await own.broker.request(req(`${G}/drives/d1/items/doc/createLink`, 'POST', 2))).status, 403, 'own drive stays capped at 1');
  assert.equal((await own.broker.request(req(`${G}/drives/d1/items/doc/children`, 'GET', 1))).status, 403);
});

test('the token is only sent with redirects held back, and a redirect never carries it', async () => {
  const hop = 'https://public.dm.files.1drv.com/abc';
  const get = harness({ status: 302, location: hop });
  await get.broker.request(req(`${G}/drives/d1/items/doc/content`, 'GET', 0));
  const first = get.forwarded()[0]!;
  assert.equal(first.redirect, 'manual', 'the call with the token does not follow redirects');
  assert.match(first.auth ?? '', /^Bearer /);
  const second = get.forwarded()[1]!;
  assert.equal(second.url, hop);
  assert.equal(second.auth, null, 'the hop gets no token');
  for (const [method, url, loc] of [
    ['POST', `${G}/drives/d1/items/doc/children`, hop],
    ['GET', `${G}/drives/d1/items/doc`, 'http://evil.example/x'],
    ['GET', `${G}/drives/d1/items/doc`, '//evil.example/x'],
    ['GET', `${G}/drives/d1/items/doc`, 'https://evil.example@graph.microsoft.com.evil.example/'],
  ] as const) {
    const h = harness({ status: 307, location: loc });
    const r = await h.broker.request(req(url, method, 0));
    assert.equal(r.status, method === 'GET' && loc.startsWith('https://') ? 200 : 307, `${method} ${loc}`);
    const hops = h.forwarded().filter((c) => c.auth === null);
    // Only an https GET redirect is followed, and then without any token.
    assert.ok(hops.every((c) => /^https:\/\//.test(c.url) && c.method === 'GET'), `${method} ${loc}`);
    assert.ok(h.forwarded().filter((c) => c.auth !== null).every((c) => c.url.startsWith(G)), 'the token only went to Graph');
  }
});

test('the own-drive lookup also refuses redirects, and a stale failure cannot clear a newer lookup', async () => {
  let approots = 0;
  const pending: { resolve: (r: Response) => void; reject: (e: Error) => void; init: RequestInit }[] = [];
  const fetchFn = (url: string, init: RequestInit) => {
    if (url !== APPROOT) return Promise.resolve(Response.json({ ok: true }));
    approots++;
    return new Promise<Response>((resolve, reject) => pending.push({ resolve, reject, init }));
  };
  const broker = new GraphBroker(async (s) => `T:${s[0]}`, fetchFn);
  const sharing = req(`${G}/drives/d1/items/doc/createLink`, 'POST', 2);
  const first = broker.request(sharing); // starts lookup #1
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(pending[0]!.init.redirect, 'error');
  broker.reset(); // signing out
  const second = broker.request(sharing); // starts lookup #2
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(approots, 2);
  pending[0]!.reject(new Error('offline')); // the older lookup fails after the newer one began
  await first;
  // The newer lookup must still be the shared one: a third call starts no further lookup.
  const third = broker.request(sharing);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(approots, 2, 'a stale failure forgot the newer lookup');
  pending[1]!.resolve(Response.json({ id: 'root', parentReference: { driveId: 'd1' } }));
  assert.equal((await second).status, 403);
  assert.equal((await third).status, 403, 'the own drive is known, so level 2 sharing is capped');
});

test('a lookup that finishes after a sign-out does not answer for the next person', async () => {
  let release!: (r: Response) => void;
  const fetchFn = (url: string) => (url === APPROOT ? new Promise<Response>((r) => (release = r)) : Promise.resolve(Response.json({ ok: true })));
  const broker = new GraphBroker(async (s) => `T:${s[0]}`, fetchFn);
  const p = broker.request(req(`${G}/drives/d1/items/doc/createLink`, 'POST', 2));
  await new Promise((r) => setTimeout(r, 0));
  broker.reset();
  release(Response.json({ id: 'root', parentReference: { driveId: 'd1' } }));
  // The old answer is dropped, so the lookup fails closed and sharing keeps the narrow cap.
  assert.equal((await p).status, 403);
});

test('methods are matched exactly, in upper case', async () => {
  for (const method of ['get', 'Get', 'delete', 'Delete', 'post', 'TRACE', 'CONNECT', '', 'GET ', 'GET\n']) {
    const { broker, forwarded } = harness();
    const r = await broker.request(req(`${G}/drives/d1/items/lock`, method, 0));
    assert.equal(r.status, 400, JSON.stringify(method));
    assert.deepEqual(forwarded(), []);
  }
  // Delete is judged by the same classification as everything else.
  const { broker } = harness();
  assert.equal((await broker.request(req(`${G}/drives/d1/items/doc/permissions/p1`, 'DELETE', 1))).status, 200);
  assert.equal((await broker.request(req(`${G}/drives/d1/items/doc/permissions/p1/`, 'DELETE', 1))).status, 400);
  assert.equal((await broker.request(req(`${G}/drives/d1/items/doc/Permissions/p1`, 'DELETE', 1))).status, 400);
});
