import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { browserTimestampFetch, browserTsaUrls } from './browserTsa.ts';
import { timestampToken } from './pki.ts';

const recorded = new Uint8Array(readFileSync(new URL('../../test/fixtures/tsa/digicert-response.tsr', import.meta.url)));

test('browserTsaUrls keeps https addresses once, and nothing else', () => {
  assert.deepEqual(browserTsaUrls(' https://tsa.example/stamp, http://plain.example/ https://u:p@tsa.example/ not-a-url https://tsa.example/stamp\nhttps://other.example '), ['https://tsa.example/stamp', 'https://other.example/']);
  assert.deepEqual(browserTsaUrls(undefined), []);
  assert.deepEqual(browserTsaUrls(''), []);
});

/** A fake fetch: records what was asked and answers with `respond`. */
function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test('a listed server gets a plain POST of the request, and its answer comes back as bytes', async () => {
  const { fn, calls } = fakeFetch(() => new Response(recorded, { status: 200, headers: { 'content-type': 'application/timestamp-reply' } }));
  const body = new Uint8Array([0x30, 0x00]);
  const bytes = await browserTimestampFetch('https://tsa.example/stamp', body, ['https://tsa.example/stamp'], fn);
  assert.deepEqual(bytes, recorded);
  // The recorded answer reads as a granted token.
  assert.equal(timestampToken(bytes)[0], 0x30);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0]!;
  assert.equal(url, 'https://tsa.example/stamp');
  assert.equal(init.method, 'POST');
  assert.equal(init.body, body);
  assert.deepEqual(init.headers, { 'content-type': 'application/timestamp-query' });
  assert.equal(init.credentials, 'omit');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.equal(init.redirect, 'error');
});

test('a server that is not listed is explained without asking it', async () => {
  const { fn, calls } = fakeFetch(() => new Response(null));
  await assert.rejects(browserTimestampFetch('https://other.example/', new Uint8Array(1), ['https://tsa.example/stamp'], fn), /only from https:\/\/tsa\.example\/stamp\. Use the desktop app/);
  await assert.rejects(browserTimestampFetch('http://timestamp.digicert.com', new Uint8Array(1), [], fn), /need the desktop app/);
  await assert.rejects(browserTimestampFetch('not a url', new Uint8Array(1), [], fn), /not valid/);
  assert.equal(calls.length, 0);
});

test('a server refusing browsers (a network error, as the browser reports CORS) is explained', async () => {
  const { fn } = fakeFetch(() => Promise.reject(new TypeError('Failed to fetch')));
  await assert.rejects(browserTimestampFetch('https://tsa.example/stamp', new Uint8Array(1), ['https://tsa.example/stamp'], fn), /tsa\.example cannot be reached from the browser: it may not allow browsers \(CORS\)/);
});

test('a failed or oversized answer is refused', async () => {
  const allowed = ['https://tsa.example/stamp'];
  await assert.rejects(browserTimestampFetch(allowed[0]!, new Uint8Array(1), allowed, fakeFetch(() => new Response('no', { status: 503 })).fn), /answered 503/);
  const big = new Uint8Array(1024 * 1024 + 1);
  await assert.rejects(browserTimestampFetch(allowed[0]!, new Uint8Array(1), allowed, fakeFetch(() => new Response(big)).fn), /sent too much/);
});
