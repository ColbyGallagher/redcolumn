import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
import { dropMicrosoftStepUps, OneDrive, parseOneDriveInvite, shareIdFromUrl, urlFromShareId } from './onedrive';
import { isSharePointId, isSharePointUrl, libraryLabel, parseSharePointLibrary, rememberSharePointLibrary, SharePointDrive, sharePointLibraries } from './sharepoint';
import { CheckedOutError, Project } from '../projects/Project';

// ---- A stand-in for Microsoft Graph: two people's OneDrives and one SharePoint document library ----

interface Item {
  id: string;
  name: string;
  driveId: string;
  parent: string | null;
  folder: boolean;
  eTag: string;
  body: Buffer;
  createdBy: string;
  created: string;
}

const PEOPLE: Record<string, { email: string; name: string; drive: string }> = {
  'tok-hana': { email: 'hana@contoso.example', name: 'Hana', drive: 'od-hana' },
  'tok-sam': { email: 'sam@contoso.example', name: 'Sam', drive: 'od-sam' },
};
const LIBRARY_URL = 'https://contoso.sharepoint.com/:f:/s/Jobs/EjobsFolder';
const LIBRARY_DRIVE = 'sp-jobs';

class FakeGraph {
  items = new Map<string, Item>();
  /** Sharing URLs to the item they open. */
  links = new Map<string, string>();
  calls: { method: string; path: string; body?: unknown; who: string }[] = [];
  /** Link scopes Graph refuses (as a tenant that turned them off would). */
  refuseScopes = new Set<string>();
  invites: { item: string; email: string; roles: string[] }[] = [];
  /** Make the signed-in person's own-drive lookup fail, or answer without a drive ID. */
  approot: 'ok' | 'fail' | 'no-drive' = 'ok';
  private n = 0;

  constructor() {
    for (const p of Object.values(PEOPLE)) this.add({ id: `${p.drive}-approot`, name: 'redcolumn', driveId: p.drive, parent: null, folder: true, createdBy: p.email });
    const lib = this.add({ id: 'jobs-folder', name: 'Jobs', driveId: LIBRARY_DRIVE, parent: null, folder: true, createdBy: 'admin@contoso.example' });
    this.links.set(LIBRARY_URL, lib.id);
  }

  private add(i: Omit<Item, 'eTag' | 'body' | 'created'> & { body?: Buffer }): Item {
    const item: Item = { body: Buffer.alloc(0), ...i, eTag: `"${i.id},${++this.n}"`, created: new Date(Date.UTC(2026, 0, 1, 0, 0, this.n)).toISOString() };
    this.items.set(item.id, item);
    return item;
  }

  private json(i: Item) {
    const by = Object.values(PEOPLE).find((p) => p.email === i.createdBy);
    return {
      id: i.id,
      name: i.name,
      eTag: i.eTag,
      size: i.body.byteLength,
      createdDateTime: i.created,
      createdBy: { user: { email: i.createdBy, displayName: by?.name ?? 'Admin' } },
      parentReference: { driveId: i.driveId, driveType: i.driveId === LIBRARY_DRIVE ? 'documentLibrary' : 'business', ...(i.parent ? { id: i.parent } : {}) },
      ...(i.folder ? { folder: { childCount: 0 } } : { file: { mimeType: /\.pdf$/i.test(i.name) ? 'application/pdf' : 'application/json' } }),
    };
  }

  handle(method: string, path: string, query: URLSearchParams, who: string, raw: Buffer): { status: number; body?: unknown } {
    const me = PEOPLE[who]!;
    const body = raw.byteLength && method !== 'PUT' ? (JSON.parse(raw.toString()) as Record<string, unknown>) : undefined;
    this.calls.push({ method, path, body, who });
    const notFound = { status: 404, body: { error: { code: 'itemNotFound', message: 'The resource could not be found.' } } };
    if (method === 'GET' && path === '/me/drive/special/approot' && this.approot === 'fail') return { status: 403, body: { error: { code: 'accessDenied', message: 'no' } } };
    if (method === 'GET' && path === '/me/drive/special/approot' && this.approot === 'no-drive') return { status: 200, body: { id: 'x', name: 'redcolumn', folder: {} } };
    if (method === 'GET' && path === '/me/drive/special/approot') return { status: 200, body: this.json(this.items.get(`${me.drive}-approot`)!) };
    let m = /^\/shares\/(u![\w-]+)\/driveItem$/.exec(path);
    if (m) {
      const id = this.links.get(urlFromShareId(m[1]!) ?? '');
      return id ? { status: 200, body: this.json(this.items.get(id)!) } : notFound;
    }
    m = /^\/drives\/([^/]+)\/items\/([^/:]+)(.*)$/.exec(path);
    if (!m) return { status: 400, body: { error: { message: `unexpected ${method} ${path}` } } };
    const [, driveId, itemId, rest] = m as unknown as [string, string, string, string];
    const item = this.items.get(itemId);
    if (!item || item.driveId !== driveId) return notFound;
    if (method === 'GET' && rest === '') return { status: 200, body: this.json(item) };
    if (method === 'GET' && rest === '/children') return { status: 200, body: { value: [...this.items.values()].filter((i) => i.parent === itemId).map((i) => this.json(i)) } };
    if (method === 'GET' && rest === '/content') return { status: 200, body: item.body };
    if (method === 'POST' && rest === '/children') {
      const b = body as { name: string; '@microsoft.graph.conflictBehavior': string };
      let name = b.name;
      for (let k = 1; [...this.items.values()].some((i) => i.parent === itemId && i.name === name); k++) name = `${b.name} ${k}`;
      return { status: 201, body: this.json(this.add({ id: `i${++this.n}`, name, driveId, parent: itemId, folder: true, createdBy: me.email })) };
    }
    if (method === 'POST' && rest === '/createLink') {
      const b = body as { type: string; scope: string };
      if (this.refuseScopes.has(b.scope)) return { status: 403, body: { error: { code: 'accessDenied', message: `${b.scope} links are turned off` } } };
      const url = `https://contoso.sharepoint.com/:f:/s/Jobs/E${itemId}${b.scope[0]}`;
      this.links.set(url, itemId);
      return { status: 201, body: { link: { type: b.type, scope: b.scope, webUrl: url } } };
    }
    if (method === 'POST' && rest === '/invite') {
      const b = body as { recipients: { email: string }[]; roles: string[] };
      this.invites.push({ item: itemId, email: b.recipients[0]!.email, roles: b.roles });
      return { status: 200, body: { value: [] } };
    }
    m = /^:\/(.+):\/content$/.exec(rest);
    if (method === 'PUT' && m) {
      const name = decodeURIComponent(m[1]!);
      const taken = (n: string) => [...this.items.values()].find((i) => i.parent === itemId && i.name.toLowerCase() === n.toLowerCase());
      let target = taken(name);
      if (target && query.get('@microsoft.graph.conflictBehavior') === 'rename') {
        const dot = name.lastIndexOf('.');
        let k = 1;
        while (taken(`${name.slice(0, dot)} ${k}${name.slice(dot)}`)) k++;
        target = undefined;
        return { status: 201, body: this.json(this.add({ id: `i${++this.n}`, name: `${name.slice(0, dot)} ${k}${name.slice(dot)}`, driveId, parent: itemId, folder: false, createdBy: me.email, body: raw })) };
      }
      if (target) {
        target.body = raw;
        target.eTag = `"${target.id},${++this.n}"`;
        return { status: 200, body: this.json(target) };
      }
      return { status: 201, body: this.json(this.add({ id: `i${++this.n}`, name, driveId, parent: itemId, folder: false, createdBy: me.email, body: raw })) };
    }
    if (method === 'PUT' && rest === '/content') {
      item.body = raw;
      item.eTag = `"${item.id},${++this.n}"`;
      return { status: 200, body: this.json(item) };
    }
    if (method === 'DELETE' && rest === '') {
      this.items.delete(itemId);
      return { status: 204 };
    }
    return { status: 400, body: { error: { message: `unexpected ${method} ${path}` } } };
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

let graph: FakeGraph;
let server: Server;
let base = '';

before(async () => {
  server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const url = new URL(req.url!, 'http://x');
    const who = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (!PEOPLE[who]) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { code: 'InvalidAuthenticationToken' } }));
    }
    const out = graph.handle(req.method!, decodeURIComponent(url.pathname.replace(/^\/v1\.0/, '')), url.searchParams, who, raw);
    if (out.body instanceof Buffer) {
      res.writeHead(out.status, { 'content-type': 'application/octet-stream' });
      return res.end(out.body);
    }
    res.writeHead(out.status, out.body === undefined ? {} : { 'content-type': 'application/json' });
    res.end(out.body === undefined ? undefined : JSON.stringify(out.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1.0`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  dropMicrosoftStepUps();
  graph = new FakeGraph();
  asked = [];
  store.clear();
});

const library = () => parseSharePointLibrary(LIBRARY_URL);
/** The scopes each token request asked for, in order. */
let asked: string[][] = [];
const as = (who: 'hana' | 'sam') => ({ token: async (scopes: string[]) => (asked.push(scopes), `tok-${who}`), options: { sharing: true, graph: base, email: () => PEOPLE[`tok-${who}`]!.email } });
const sharePoint = (who: 'hana' | 'sam') => new SharePointDrive(library().id, as(who).token, as(who).options);
/** The drive used to open a Project by its link (the same one OneDrive Projects use). */
const opener = (who: 'hana' | 'sam') => new OneDrive(as(who).token, as(who).options);
const pdf = (text: string) => new Blob([`%PDF-1.7 ${text}`], { type: 'application/pdf' });

test('a SharePoint link names a library folder; a OneDrive for work link does not', () => {
  assert.equal(isSharePointUrl(LIBRARY_URL), true);
  assert.equal(isSharePointUrl('https://contoso-my.sharepoint.com/:f:/g/personal/hana/Eabc'), false);
  assert.equal(isSharePointUrl('https://1drv.ms/f/s!abc'), false);
  // Only a tenant's own host: not one that merely contains or ends with the name.
  assert.equal(isSharePointUrl('https://contoso.sharepoint.com.example.net/:f:/s/Jobs/E'), false);
  assert.equal(isSharePointUrl('https://evilsharepoint.com/:f:/s/Jobs/E'), false);
  assert.deepEqual(library(), { id: shareIdFromUrl(LIBRARY_URL), url: LIBRARY_URL });
  assert.throws(() => parseSharePointLibrary('https://contoso-my.sharepoint.com/:f:/g/personal/hana/Eabc'), /not a SharePoint link/);
  // Opening a Project by its SharePoint link still goes through /shares, as for OneDrive.
  assert.equal(parseOneDriveInvite(LIBRARY_URL), shareIdFromUrl(LIBRARY_URL));
  assert.equal(isSharePointId(shareIdFromUrl(LIBRARY_URL)), true);
  assert.equal(isSharePointId(shareIdFromUrl('https://contoso-my.sharepoint.com/:f:/g/personal/hana/Eabc')), false);
});

test('the Project folder is made inside the chosen library folder and shared with the organization first', async () => {
  const sp = sharePoint('hana');
  const folder = await sp.createFolder('Tower (redcolumn project)');
  const made = graph.items.get(folder)!;
  assert.deepEqual([made.driveId, made.parent, made.name], [LIBRARY_DRIVE, 'jobs-folder', 'Tower (redcolumn project)']);
  // Nothing was made in Hana's own OneDrive.
  assert.equal([...graph.items.values()].filter((i) => i.driveId === 'od-hana').length, 1);
  const id = await sp.shareWithLink(folder, 'reader');
  assert.deepEqual(graph.calls.filter((c) => c.path.endsWith('/createLink')).map((c) => c.body), [{ type: 'view', scope: 'organization' }]);
  assert.equal(isSharePointId(id), true);
  assert.equal(graph.links.get(urlFromShareId(id)!), folder);
});

test('where organization links are turned off, an anyone link is tried next', async () => {
  graph.refuseScopes.add('organization');
  const sp = sharePoint('hana');
  await sp.shareWithLink(await sp.createFolder('P'), 'writer');
  // A refusal first steps up the access the call asks for (as any call into a library may), then the next scope is tried.
  const scopes = graph.calls.filter((c) => c.path.endsWith('/createLink')).map((c) => (c.body as { scope: string }).scope);
  assert.deepEqual([...new Set(scopes)], ['organization', 'anonymous']);
  assert.equal(scopes.at(-1), 'anonymous');
  // The first sharing call asks for the app-folder access only; the refusal steps up to level 2 (Files.ReadWrite.All), and nothing wider.
  assert.deepEqual(asked[0], ['Files.ReadWrite.AppFolder']);
  assert.ok(asked.some((s) => s.some((x) => /Files.ReadWrite.All$/.test(x))), JSON.stringify(asked));
  assert.ok(asked.every((s) => s.every((x) => !/Sites./.test(x))), JSON.stringify(asked));
});

test('in a library, whoever made the manifest owns the Project', async () => {
  const sp = sharePoint('hana');
  const id = await sp.shareWithLink(await sp.createFolder('P'), 'reader');
  const mf = await sp.createFile(id, 'manifest.json', 'application/json', new Blob(['{"v":1}'], { type: 'application/json' }), { nbRole: 'manifest' });
  assert.equal(await sp.ownedByMe(mf.id), true);
  const sam = opener('sam');
  await sam.list(id);
  assert.equal(await sam.ownedByMe(mf.id), false);
  const hana = opener('hana');
  await hana.list(id);
  assert.equal(await hana.ownedByMe(mf.id), true);
});

test('in someone else’s OneDrive, making a file does not make you its owner', async () => {
  // Sam's file in Hana's OneDrive: the drive is a person's, so only Hana owns what is in it.
  const hana = opener('hana');
  const folder = await hana.createFolder('P');
  const id = await hana.shareWithLink(folder, 'writer');
  const sam = opener('sam');
  const f = await sam.createFile(id, 'manifest.json', 'application/json', new Blob(['{}'], { type: 'application/json' }), { nbRole: 'manifest' });
  assert.equal(graph.items.get(f.id)!.createdBy, 'sam@contoso.example');
  assert.equal(await sam.ownedByMe(f.id), false);
});

test('a Project in a SharePoint library: check-out and check-in across two people', async () => {
  const opts = { authorize: async () => {}, markupPollMs: 0 };
  const hana = { name: 'hana@contoso.example', email: 'hana@contoso.example' };
  const sam = { name: 'sam@contoso.example', email: 'sam@contoso.example' };
  const owner = await Project.create(sharePoint('hana'), 'Tower', hana, opts);
  assert.equal(isSharePointId(owner.id), true);
  const file = await owner.addFile('A-101.pdf', null, new TextEncoder().encode('%PDF-1.7 one').buffer as ArrayBuffer);
  await owner.invite('sam@contoso.example', 'editor');
  assert.deepEqual(graph.invites.map((i) => [i.email, i.roles]), [['sam@contoso.example', ['write']]]);

  const member = await Project.open(opener('sam'), owner.id, sam, opts);
  assert.equal(member.level, 'editor');
  await member.checkOut(file.id);
  await owner.poll();
  assert.equal(owner.getSnapshot().files[0]!.checkout?.by, 'sam@contoso.example');
  await assert.rejects(owner.checkOut(file.id), CheckedOutError);
  await member.checkIn(file.id, new TextEncoder().encode('%PDF-1.7 two').buffer as ArrayBuffer, 'Revised');
  await owner.poll();
  const seen = owner.getSnapshot().files[0]!;
  assert.deepEqual([seen.checkout, seen.revisions.length], [null, 2]);
  assert.equal([...graph.items.values()].filter((i) => i.name.startsWith('lock-')).length, 0);
  // The owner, opening it again by its link, is still its owner.
  const again = await Project.open(opener('hana'), owner.id, hana, opts);
  assert.equal(again.level, 'owner');
  for (const p of [owner, member, again]) p.close();
});

test('documents in a library are never deleted, only lock files', async () => {
  const sp = sharePoint('hana');
  const id = await sp.shareWithLink(await sp.createFolder('P'), 'reader');
  const doc = await sp.createFile(id, 'A.pdf', 'application/pdf', pdf('a'), {});
  await assert.rejects(sp.remove(doc.id), /only deletes its own lock files/);
  assert.ok(graph.items.has(doc.id));
});

test('only an https SharePoint link without embedded credentials names a library', () => {
  for (const bad of ['http://contoso.sharepoint.com/:f:/s/Jobs/E', 'ftp://contoso.sharepoint.com/s/Jobs', 'https://user:pw@contoso.sharepoint.com/:f:/s/Jobs/E', 'https://user@contoso.sharepoint.com/:f:/s/Jobs/E']) {
    assert.equal(isSharePointUrl(bad), false, bad);
    assert.throws(() => parseSharePointLibrary(bad), /not a SharePoint link/, bad);
  }
});

test('a ?onedrive= parameter on a SharePoint link cannot name a share outside SharePoint', () => {
  const elsewhere = shareIdFromUrl('https://contoso-my.sharepoint.com/:f:/g/personal/hana/Eabc');
  const link = `https://contoso.sharepoint.com/?onedrive=${elsewhere}`;
  const parsed = parseSharePointLibrary(link);
  assert.equal(isSharePointId(parsed.id), true);
  assert.equal(parsed.id, shareIdFromUrl(link));
  assert.notEqual(parsed.id, elsewhere);
});

test('ownership: an unknown drive never matches an empty own drive, and a failing lookup is made once', async () => {
  graph.approot = 'no-drive';
  assert.equal(await opener('hana').ownedByMe('unknown-file'), false);
  graph.approot = 'fail';
  graph.calls.length = 0;
  const noEmail = new OneDrive(as('hana').token, { graph: base, email: () => null });
  await assert.rejects(noEmail.ownedByMe('unknown-file'));
  assert.equal(graph.calls.filter((c) => c.path === '/me/drive/special/approot').length, 1);
});

test('ownership in a library ignores the case of the creator’s address', async () => {
  const sp = sharePoint('hana');
  const id = await sp.shareWithLink(await sp.createFolder('P'), 'reader');
  const mf = await sp.createFile(id, 'manifest.json', 'application/json', new Blob(['{}'], { type: 'application/json' }), { nbRole: 'manifest' });
  graph.items.get(mf.id)!.createdBy = 'Hana@Contoso.Example';
  const hana = new OneDrive(as('hana').token, { graph: base, email: () => 'HANA@contoso.example' });
  await hana.list(id);
  assert.equal(await hana.ownedByMe(mf.id), true);
});

test('remembered libraries: most recent first, no repeats, damaged storage ignored, label from the link', () => {
  assert.deepEqual(sharePointLibraries(), []);
  const a = parseSharePointLibrary(LIBRARY_URL);
  const b = parseSharePointLibrary('https://contoso.sharepoint.com/:f:/s/Other/Ex');
  rememberSharePointLibrary(a);
  rememberSharePointLibrary(b);
  rememberSharePointLibrary(a);
  assert.deepEqual(sharePointLibraries(), [a, b]);
  for (const raw of ['{"id":"u!x"}', '"text"', '7', '[null,{"id":1,"url":"u"},{"id":"u!ok","url":"https://contoso.sharepoint.com/"}]']) {
    store.set('nb.sharepoint.libraries', raw);
    assert.doesNotThrow(() => sharePointLibraries(), raw);
  }
  assert.deepEqual(sharePointLibraries(), [{ id: 'u!ok', url: 'https://contoso.sharepoint.com/' }]);
  assert.equal(libraryLabel(a), 'contoso / Jobs / EjobsFolder');
  assert.equal(libraryLabel({ id: 'u!x', url: 'not a url' }), 'not a url');
});
