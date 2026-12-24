// Downloading the PostgreSQL package. Every request goes to a server this file starts on 127.0.0.1.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, beforeEach, test } from 'node:test';
import { makeTempDir, removeTempDir } from '../safe';
import {
  ComponentError,
  downloadPackage,
  electronDownloadFetch,
  isReleaseUrl,
  type ComponentErrorCode,
  type DownloadOptions,
  type NetRequestLike,
} from './download';
import type { PostgresComponent } from './package';

const good = Buffer.from('the package, or anything of its length. '.repeat(20));
let base = '';
let requests: string[] = [];
let route: (request: IncomingMessage, response: ServerResponse) => void;
const send = (body: Buffer) => (_: IncomingMessage, response: ServerResponse) => {
  response.writeHead(200, { 'content-length': body.length });
  response.end(body);
};
const server = createServer((request, response) => {
  requests.push(request.url!);
  route(request, response);
});
const temp: string[] = [];

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
beforeEach(() => {
  requests = [];
  route = send(good);
});
after(() => {
  server.closeAllConnections();
  server.close();
  temp.forEach(removeTempDir);
});

const component = (): PostgresComponent => ({
  build: '17.12-1',
  version: '17.12',
  url: `${base}/package.zip`,
  size: good.length,
  installedSize: 1000,
  sha256: '',
  filesSha256: '',
});

/** Downloads into a new folder, and returns the file. */
async function download(extra: Partial<DownloadOptions> = {}, progress: (received: number) => void = () => undefined): Promise<string> {
  const dir = makeTempDir('download-test-');
  temp.push(dir);
  const file = path.join(dir, 'download.zip');
  const options: DownloadOptions = { fetch: (url, init) => fetch(url, init), allowUrl: (url) => url.hostname === '127.0.0.1', ...extra };
  await downloadPackage(options, component(), file, progress);
  return file;
}

async function fails(work: Promise<unknown>, code: ComponentErrorCode): Promise<void> {
  await assert.rejects(work, (err: unknown) => {
    assert.ok(err instanceof ComponentError, String(err));
    assert.equal(err.code, code, err.message);
    return true;
  });
}

test('writes what the server sends, and says how much has arrived', async () => {
  let received = 0;
  const file = await download({}, (n) => (received = n));
  assert.deepEqual(readFileSync(file), good);
  assert.equal(received, good.length);
});

test('wrong size: refused from the header, or as soon as too much arrives', async () => {
  route = send(Buffer.concat([good, Buffer.from('x')]));
  await fails(download(), 'size_mismatch');
  route = (_, response) => {
    response.writeHead(200); // chunked: no length to judge by
    response.write(good);
    response.end('more');
  };
  await fails(download(), 'size_mismatch');
});

test('a length in the header that is wrong is refused before the body is read', async () => {
  route = (_, response) => {
    response.writeHead(200, { 'content-length': good.length + 100 });
    response.write(good, () => response.destroy());
  };
  await fails(download(), 'size_mismatch');
});

test('a download that is cut off, or that ends early', async () => {
  route = (_, response) => {
    response.writeHead(200, { 'content-length': good.length });
    response.write(good.subarray(0, 100), () => response.destroy());
  };
  await fails(download(), 'download_incomplete');
  route = (_, response) => {
    response.writeHead(200);
    response.end(good.subarray(0, 100));
  };
  await fails(download(), 'download_incomplete');
});

test('a server that stops sending, before the headers or in the middle', async () => {
  route = () => undefined;
  await fails(download({ stallMs: 200 }), 'download_stalled');
  route = (_, response) => {
    response.writeHead(200, { 'content-length': good.length });
    response.write(good.subarray(0, 100));
  };
  await fails(download({ stallMs: 200 }), 'download_stalled');
});

test('a slow download that keeps sending is not stalled', async () => {
  route = (_, response) => {
    response.writeHead(200, { 'content-length': good.length });
    const step = Math.ceil(good.length / 6);
    let at = 0;
    const timer = setInterval(() => {
      response.write(good.subarray(at, (at += step)));
      if (at >= good.length) {
        clearInterval(timer);
        response.end();
      }
    }, 100);
  };
  assert.deepEqual(readFileSync(await download({ stallMs: 450 })), good);
});

test('a download that takes too long altogether is given up', async () => {
  let timer: NodeJS.Timeout | undefined;
  route = (_, response) => {
    response.writeHead(200, { 'content-length': good.length });
    let at = 0;
    timer = setInterval(() => response.write(good.subarray(at, ++at)), 50);
    response.on('close', () => clearInterval(timer));
  };
  await fails(download({ limitMs: 400, stallMs: 10_000 }), 'download_timeout');
});

test('a slow disk is not a stalled network', async () => {
  const slow: typeof fs.open = async (...args) => {
    const handle = await fs.open(...args);
    const write = handle.writeFile.bind(handle);
    handle.writeFile = async (data) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await write(data);
    };
    return handle;
  };
  assert.deepEqual(readFileSync(await download({ open: slow, stallMs: 300 })), good);
});

test('an HTTP error, and a proxy that wants a sign-in', async () => {
  route = (_, response) => response.writeHead(404).end();
  await fails(download(), 'download_failed');
  await fails(download({ fetch: async () => new Response(null, { status: 407 }) }), 'proxy_auth_required');
});

test('redirects are followed only to allowed addresses', async () => {
  route = (request, response) => {
    if (request.url === '/package.zip') response.writeHead(302, { location: '/file' }).end();
    else send(good)(request, response);
  };
  await download();
  assert.deepEqual(requests, ['/package.zip', '/file']);

  requests = [];
  route = (_, response) => response.writeHead(302, { location: `${base.replace('127.0.0.1', 'localhost')}/file` }).end();
  await fails(download(), 'redirect_refused');
  assert.deepEqual(requests, ['/package.zip']);

  route = send(good);
  const follows: DownloadOptions['fetch'] = async (url, init) => {
    const response = await fetch(url, init);
    return Object.defineProperty(response, 'redirected', { value: true });
  };
  await fails(download({ fetch: follows }), 'redirect_refused');
});

test('five redirects are followed, and no more', async () => {
  route = (request, response) => {
    // Ends by itself, so that a missing limit shows as a success rather than a test that hangs.
    if (requests.length < 10) response.writeHead(302, { location: '/again' }).end();
    else send(good)(request, response);
  };
  await fails(download(), 'download_failed');
  assert.equal(requests.length, 6);
});

test('by default only the hosts GitHub serves release downloads from are allowed', async () => {
  for (const url of ['https://github.com/a/b', 'https://objects.githubusercontent.com/x', 'https://release-assets.githubusercontent.com/x?sig=1']) {
    assert.equal(isReleaseUrl(new URL(url)), true, url);
  }
  for (const url of ['http://github.com/a', 'https://github.com.example.org/a', 'https://raw.githubusercontent.com/a', 'https://user@github.com/a', 'https://github.com:8443/a']) {
    assert.equal(isReleaseUrl(new URL(url)), false, url);
  }
  await fails(download({ allowUrl: undefined }), 'redirect_refused');
  assert.deepEqual(requests, []);
});

test('the request is aborted however the download ends', async () => {
  const answers: [string, (request: IncomingMessage, response: ServerResponse) => void][] = [
    ['success', send(good)],
    ['an HTTP error', (_, response) => response.writeHead(404).end('no')],
    ['a wrong size', send(Buffer.concat([good, good]))],
    ['a redirect elsewhere', (_, response) => response.writeHead(302, { location: 'http://localhost:1/x' }).end()],
  ];
  for (const [what, answer] of answers) {
    route = answer;
    let used: AbortSignal | undefined;
    const watched: DownloadOptions['fetch'] = (url, init) => {
      used = init.signal;
      return fetch(url, init);
    };
    await download({ fetch: watched }).catch(() => undefined);
    assert.equal(used?.aborted, true, what);
  }
});

/** Stands in for net.request: it answers as Electron does, with events. */
const netRequest = (answer: (url: string, sent: EventEmitter) => void) => (options: { url: string; redirect: 'manual' }) => {
  assert.equal(options.redirect, 'manual');
  const sent = Object.assign(new EventEmitter(), {
    aborted: false,
    abort() {
      sent.aborted = true;
    },
    end() {
      queueMicrotask(() => answer(options.url, sent));
    },
  });
  return sent as unknown as NetRequestLike;
};

test('Electron: a redirect is shown to the checks, not followed, and the answer streams to disk', async () => {
  const asked: string[] = [];
  const fake = netRequest((url, sent) => {
    asked.push(url);
    if (url.endsWith('/package.zip')) return void sent.emit('redirect', 302, 'GET', `${base}/file`);
    const response = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-length': String(good.length) } });
    sent.emit('response', response);
    response.end(good);
  });
  assert.deepEqual(readFileSync(await download({ fetch: electronDownloadFetch(fake) })), good);
  assert.deepEqual(asked, [`${base}/package.zip`, `${base}/file`]);
});

test('Electron: a failed request and a cancelled one', async () => {
  const failing = netRequest((_, sent) => sent.emit('error', new Error('net::ERR_CONNECTION_RESET')));
  await assert.rejects(download({ fetch: electronDownloadFetch(failing) }), { message: 'download_failed: net::ERR_CONNECTION_RESET' });
  const stop = new AbortController();
  const silent = netRequest(() => stop.abort());
  await fails(download({ fetch: electronDownloadFetch(silent), signal: stop.signal }), 'cancelled');
});

/** One call of the DownloadFetch for Electron, with a request that `answer` drives. */
const electron = (answer: (sent: EventEmitter) => void, signal = new AbortController().signal) => {
  let sent: (EventEmitter & { aborted: boolean }) | undefined;
  const fake = netRequest((_, s) => answer((sent = s as EventEmitter & { aborted: boolean })));
  const response = electronDownloadFetch(fake)(`${base}/x`, { redirect: 'manual', signal });
  return { response, aborted: () => sent!.aborted };
};
const answerWith = (statusCode: number, headers: Record<string, string>) => (sent: EventEmitter) =>
  void sent.emit('response', Object.assign(new PassThrough(), { statusCode, headers }));

test('Electron: an answer that cannot be turned into a Response is refused, not thrown', async () => {
  for (const [what, answer] of [
    ['204', answerWith(204, {})],
    ['304', answerWith(304, {})],
    ['a length that is no header value', answerWith(200, { 'content-length': '東' })],
    ['a redirect to an address that is no header value', (sent: EventEmitter) => void sent.emit('redirect', 302, 'GET', 'http://example.org/東')],
  ] as const) {
    const { response, aborted } = electron(answer);
    await assert.rejects(response, TypeError, what);
    assert.equal(aborted(), true, what);
  }
});

test('Electron: headers that are not needed are left out', async () => {
  const { response } = electron(answerWith(200, { 'content-length': '5', 'content-disposition': 'filename=東' }));
  assert.deepEqual([...(await response).headers], [['content-length', '5']]);
});

test('Electron: a redirect and a cancel each abort the request', async () => {
  const redirected = electron((sent) => void sent.emit('redirect', 302, 'GET', `${base}/file`));
  assert.equal((await redirected.response).headers.get('location'), `${base}/file`);
  assert.equal(redirected.aborted(), true);
  const stop = new AbortController();
  const cancelled = electron(() => stop.abort(), stop.signal);
  await assert.rejects(cancelled.response, { name: 'AbortError' });
  assert.equal(cancelled.aborted(), true);
});
