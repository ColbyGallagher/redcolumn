import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  dropboxArgHeader,
  dropboxFetch,
  isSafeDropboxId,
  isSafeDropboxName,
  isSafeDropboxPath,
  isSafeRev,
  isSafeSharedFolderId,
  listAllDropbox,
  readDropboxJson,
  type DropboxPage,
} from './dropboxHttp';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const json = (value: unknown, init?: ResponseInit) => new Response(JSON.stringify(value), init);
const streamOf = (chunks: Uint8Array[], headers?: HeadersInit) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(chunk);
        c.close();
      },
    }),
    { headers },
  );

test('dropboxFetch passes the abort signal and never caches', async () => {
  let seen: RequestInit | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen = init;
    return json({});
  }) as typeof fetch;
  await dropboxFetch('https://api.example/x', { method: 'POST' }, 'do it');
  assert.equal(seen?.cache, 'no-store');
  assert.ok(seen?.signal instanceof AbortSignal);
  assert.equal(seen?.method, 'POST');
});

test('dropboxFetch gives up on a call Dropbox never answers, with a message that holds no address or token', async () => {
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
  await assert.rejects(
    dropboxFetch('https://api.example/secret-path', { headers: { authorization: 'Bearer SECRET-TOKEN' } }, 'list files', 20),
    (err: Error) => err.name === 'Error' && /did not answer in time/.test(err.message) && !/SECRET|secret-path|Bearer/.test(err.message),
  );
});

test('dropboxFetch turns a network failure into an offline TypeError without the cause', async () => {
  globalThis.fetch = (async () => {
    throw new Error('connect ECONNREFUSED https://api.example/?access_token=SECRET');
  }) as typeof fetch;
  await assert.rejects(dropboxFetch('https://api.example/x', {}, 'list files'), (err: Error) => err instanceof TypeError && /^Offline: could not list files/.test(err.message) && !/SECRET/.test(err.message));
});

test('readDropboxJson reads an answer within the limit', async () => {
  assert.deepEqual(await readDropboxJson(json({ a: 1, name: 'é' }), 1000), { a: 1, name: 'é' });
});

test('readDropboxJson reads a multi-byte character split across chunks', async () => {
  const bytes = new TextEncoder().encode('{"n":"é"}');
  const cut = bytes.indexOf(0xc3) + 1;
  assert.deepEqual(await readDropboxJson(streamOf([bytes.slice(0, cut), bytes.slice(cut)]), 1000), { n: 'é' });
});

test('readDropboxJson refuses an answer that says it is too big, without reading it', async () => {
  let pulled = false;
  const res = new Response(
    new ReadableStream<Uint8Array>({
      pull() {
        pulled = true;
      },
    }),
    { headers: { 'content-length': '5000' } },
  );
  await assert.rejects(readDropboxJson(res, 1000), /too large/);
  assert.equal(pulled, false);
});

test('readDropboxJson stops an answer that grows past the limit with no length given', async () => {
  let sent = 0;
  const res = new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 100;
        c.enqueue(new Uint8Array(100).fill(0x20));
        if (sent > 100_000) c.close();
      },
    }),
  );
  await assert.rejects(readDropboxJson(res, 1000), /too large/);
  assert.ok(sent < 10_000, `read ${sent} bytes of an unbounded answer`);
});

test('readDropboxJson reports text that is not JSON without echoing it', async () => {
  await assert.rejects(readDropboxJson(new Response('<html>Bearer SECRET</html>')), (err: Error) => /could not read/.test(err.message) && !/SECRET/.test(err.message));
});

test('listAllDropbox follows cursors until has_more is false', async () => {
  const pages: Record<string, DropboxPage<number>> = {
    first: { entries: [1, 2], cursor: 'c1', has_more: true },
    c1: { entries: [3], cursor: 'c2', has_more: true },
    c2: { entries: [4], has_more: false },
  };
  const asked: string[] = [];
  const out = await listAllDropbox(
    async () => pages.first!,
    async (cursor) => {
      asked.push(cursor);
      return pages[cursor]!;
    },
  );
  assert.deepEqual(out, { entries: [1, 2, 3, 4], truncated: false });
  assert.deepEqual(asked, ['c1', 'c2']);
});

test('listAllDropbox stops at the page limit when a list never ends', async () => {
  let calls = 0;
  const page = async (): Promise<DropboxPage<number>> => ({ entries: [++calls], cursor: 'again', has_more: true });
  const out = await listAllDropbox(page, page, { pages: 5 });
  assert.equal(out.truncated, true);
  assert.equal(out.entries.length, 5);
  assert.equal(calls, 5);
});

test('listAllDropbox stops at the entry limit within a page', async () => {
  const out = await listAllDropbox(async () => ({ entries: [1, 2, 3, 4, 5], has_more: false }), async () => assert.fail('no next page'), { entries: 3 });
  assert.deepEqual(out, { entries: [1, 2, 3], truncated: true });
});

test('listAllDropbox stops when has_more comes with no cursor, and rejects a page that has no entries array', async () => {
  const out = await listAllDropbox(async () => ({ entries: [1], has_more: true }), async () => assert.fail('no cursor to follow'));
  assert.deepEqual(out, { entries: [1], truncated: true });
  await assert.rejects(listAllDropbox(async () => ({ entries: 'x' as unknown as number[] }), async () => assert.fail('')), /could not read/);
});

test('dropboxArgHeader is JSON in printable ASCII with everything else as \\uXXXX', () => {
  const arg = { path: '/Projekt/Größe – 日本語 😀.pdf', mode: 'update', quote: 'a"b\\c\nd\u007f' };
  const header = dropboxArgHeader(arg);
  assert.match(header, /^[\x20-\x7e]*$/);
  assert.deepEqual(JSON.parse(header), arg);
  assert.ok(header.includes('Gr\\u00f6\\u00dfe'));
  assert.ok(header.includes('\\ud83d\\ude00'), 'a character outside the BMP is its surrogate pair');
  // A lone surrogate cannot become invalid text in the header.
  assert.match(dropboxArgHeader({ n: '\ud800' }), /^[\x20-\x7e]*$/);
});

test('dropbox names must be one safe path segment', () => {
  for (const ok of ['a.pdf', 'Plan A (rev 2).pdf', 'Größe.pdf', 'a..b.pdf', '.hidden', '日本語']) assert.equal(isSafeDropboxName(ok), true, ok);
  for (const bad of ['', '.', '..', 'a/b', '../x', 'a\\b', 'a\u0000b', 'a\nb', 'a\u007fb', 'x'.repeat(256), 5, null, undefined]) assert.equal(isSafeDropboxName(bad), false, String(bad));
});

test('dropbox ids, shared folder ids and revs are checked by shape', () => {
  assert.equal(isSafeDropboxId('id:a4ayc_80_OEAAAAAAAAAXw'), true);
  for (const bad of ['id:', 'id:..', 'id:a/b', 'id:a b', 'a4ayc', '/id:abc', 'id:a\\b', 'id:' + 'a'.repeat(129), 7]) assert.equal(isSafeDropboxId(bad), false, String(bad));
  assert.equal(isSafeSharedFolderId('84528192421'), true);
  for (const bad of ['', 'ns:1', '12a', '1/2', '1'.repeat(33)]) assert.equal(isSafeSharedFolderId(bad), false, bad);
  assert.equal(isSafeRev('015f0f0cd8a5c8000000001f2a'), true);
  for (const bad of ['', 'abc', '015f/0f0cd', '015f0f0cd..', 'x'.repeat(65)]) assert.equal(isSafeRev(bad), false, bad);
});

test('dropbox paths: id, ns and absolute forms with safe segments only', () => {
  for (const ok of ['id:abc123', 'ns:123', 'ns:123/Plans', 'ns:123/Plans/a.pdf', '/Projects/a.pdf', '/a']) assert.equal(isSafeDropboxPath(ok), true, ok);
  for (const bad of ['', '/', 'ns:', 'ns:abc', 'ns:123/', 'ns:123//a', 'ns:123/../a', '/../etc', '/a/../b', '/a/./b', '/a//b', 'a/b', '/a\\b', '/a\u0000b', '/a\nb', 'ns:123/a\\b', 'id:../x', '/' + 'a/'.repeat(3000), 5]) assert.equal(isSafeDropboxPath(bad), false, String(bad).slice(0, 40));
});

test('dropboxFetch never follows a redirect, and a caller cannot turn that back on', async () => {
  let seen: RequestInit | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen = init;
    return json({});
  }) as typeof fetch;
  await dropboxFetch('https://api.example/x', { method: 'POST', redirect: 'follow' }, 'do it');
  assert.equal(seen?.redirect, 'error');
});

test('readDropboxJson turns a timeout in the middle of the body into the safe timeout error, and frees the stream', async () => {
  let sent = false;
  const res = new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (!sent) {
          sent = true;
          c.enqueue(new TextEncoder().encode('{"a"'));
        } else c.error(new DOMException('api.example stalled, Bearer SECRET', 'TimeoutError'));
      },
    }),
  );
  await assert.rejects(readDropboxJson(res), (err: Error) => err instanceof Error && !(err instanceof DOMException) && /did not answer in time/.test(err.message) && !/SECRET|stalled/.test(err.message));
  assert.equal(res.body!.locked, false);
});

test('readDropboxJson turns a dropped connection in the middle of the body into the offline error, and frees the stream', async () => {
  const res = new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new TypeError('terminated: SECRET'));
      },
    }),
  );
  await assert.rejects(readDropboxJson(res), (err: Error) => err instanceof TypeError && /^Offline: could not/.test(err.message) && !/SECRET/.test(err.message));
  assert.equal(res.body!.locked, false);
});

test('readDropboxJson frees the stream after an answer that is too big', async () => {
  const res = streamOf([new Uint8Array(600), new Uint8Array(600)]);
  await assert.rejects(readDropboxJson(res, 1000), /too large/);
  assert.equal(res.body!.locked, false);
});

test('dropbox names: no blank, padded or dotted-off names, no hidden controls or text reordering, no Windows device names', () => {
  for (const bad of ['   ', ' a.pdf', 'a.pdf ', 'a.pdf.', '...', 'a.', '\u00a0', 'a\u00a0', 'a\u0085b', 'a\u009fb', 'plan\u202efdp.exe', 'a\u200eb', 'a\u200fb', 'a\u2066b', 'a\u2069b', 'a\u061cb']) assert.equal(isSafeDropboxName(bad), false, JSON.stringify(bad));
  for (const bad of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9', 'COM¹', 'CON.txt', 'nul.tar.gz', 'Aux.pdf', 'CONIN$', 'CONOUT$']) assert.equal(isSafeDropboxName(bad), false, bad);
  for (const ok of ['CONFIG', 'console.log', 'COM0', 'COM10', 'LPT', 'my CON.pdf', 'auxiliary', 'a b', 'ünï']) assert.equal(isSafeDropboxName(ok), true, ok);
});

test('dropbox names are limited by their UTF-8 bytes (255), not their UTF-16 length', () => {
  assert.equal(isSafeDropboxName('a'.repeat(255)), true);
  assert.equal(isSafeDropboxName('a'.repeat(256)), false);
  assert.equal(isSafeDropboxName('é'.repeat(127) + 'a'), true, '255 bytes');
  assert.equal(isSafeDropboxName('é'.repeat(128)), false, '256 bytes in 128 characters');
  assert.equal(isSafeDropboxName('あ'.repeat(85)), true, '255 bytes');
  assert.equal(isSafeDropboxName('あ'.repeat(86)), false, '258 bytes in 86 characters');
  assert.equal(isSafeDropboxName('\u{1f4c4}'.repeat(64)), false, '256 bytes in 128 code units');
});

test('a path is unsafe when any of its names is', () => {
  for (const bad of ['/a/CON/b', '/a/ b', '/Plans/x.pdf.', 'ns:123/plan\u202efdp.exe']) assert.equal(isSafeDropboxPath(bad), false, bad);
});
