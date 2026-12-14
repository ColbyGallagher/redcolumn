import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { clientAddress, DEFAULT_SESSION_BURST, DEFAULT_SESSIONS_PER_HOUR, SessionRateLimiter, type SessionRateOptions } from './rateLimit.ts';
import { hashKey, MAX_PROPS_BYTES, RelayError, RelayStore, type FileRecord, type FolderRecord } from './store.ts';

/**
 * The redcolumn relay: a small HTTP server that carries Live Sessions for teams without a Microsoft
 * account. It stores each session as a folder of opaque files (see store.ts) and tells everyone in
 * a session the moment anything in it changes, over Server-Sent Events. It never sees a session's
 * key: markups, chat, the Record and the documents arrive end-to-end encrypted.
 *
 *   GET    /relay/v1/info                       { relay: 'redcolumn', v: 1 }
 *   POST   /relay/v1/folders                    { name } -> { writeCap, readCap }   (x-relay-key)
 *   GET    /relay/v1/f/:cap                     { canWrite, files }
 *   GET    /relay/v1/f/:cap/events              text/event-stream: a `data:` line per change
 *   POST   /relay/v1/f/:cap/files               raw body; x-relay-name, x-relay-props, content-type
 *   GET    /relay/v1/f/:cap/files/:id           raw body
 *   PUT    /relay/v1/f/:cap/files/:id           raw body (its maker or the host)
 *   PATCH  /relay/v1/f/:cap/files/:id           { properties } (its maker or the host)
 *   DELETE /relay/v1/f/:cap/files/:id           (its maker or the host)
 *   DELETE /relay/v1/f/:cap                     (the host)
 *
 * Writes carry `x-relay-key`, a random secret each browser keeps for the relay; the relay stores
 * only its hash, as who made each file. With `webDir` it also serves the built web app, so one
 * command gives a team both the app and the relay at one address.
 */

export interface RelayOptions {
  store: RelayStore;
  /** Origins allowed to call the relay from a browser (CORS); `*` for any. Same-origin always works. */
  allowedOrigins?: readonly string[];
  /** The built web app (apps/web/dist), served at `/`. */
  webDir?: string | null;
  /** Comment lines sent on idle event streams so proxies keep them open. */
  heartbeatMs?: number;
  /** How many sessions one address may start (rateLimit.ts); defaults to 20 at once, 60 an hour. */
  sessionRate?: SessionRateOptions;
  /** The relay is reached only through a proxy: count requests by the address it adds to X-Forwarded-For. */
  trustProxy?: boolean;
  /** Event streams open at once across all sessions (each holds a connection); defaults to DEFAULT_MAX_STREAMS. */
  maxStreams?: number;
  log?: (line: string) => void;
}

const API = '/relay/v1';
const KEY = /^[\w-]{32,128}$/;
const MAX_JSON = 64 * 1024;
const MAX_LISTENERS_PER_FOLDER = 500;
/** Event streams open at once across all sessions, unless the operator sets another number. */
export const DEFAULT_MAX_STREAMS = 5_000;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.gz': 'application/gzip',
  '.traineddata': 'application/octet-stream',
};

/** What a listing says about a file: everything but who made it, plus whether the caller did. */
function publicFile(f: FileRecord, keyHash: string | null) {
  const { owner, version, ...rest } = f;
  return { ...rest, version: String(version), mine: !!keyHash && owner === keyHash };
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > limit) {
      reject(new RelayError(413, 'That file is larger than this relay accepts.'));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new RelayError(413, 'That file is larger than this relay accepts.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const bytes = await readBody(req, MAX_JSON);
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Falls through.
  }
  throw new RelayError(400, 'Expected a JSON object.');
}

/** File properties: string values only, small. */
function properties(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RelayError(400, 'Properties must be an object.');
  const entries = Object.entries(value);
  if (entries.some(([, v]) => typeof v !== 'string')) throw new RelayError(400, 'Property values must be strings.');
  const out: Record<string, string> = Object.fromEntries(entries.filter(([k]) => k !== '__proto__'));
  if (JSON.stringify(out).length > MAX_PROPS_BYTES) throw new RelayError(400, 'Too many properties.');
  return out;
}

function headerProps(raw: string | string[] | undefined): Record<string, string> {
  if (!raw || Array.isArray(raw)) return {};
  if (raw.length > MAX_PROPS_BYTES * 2) throw new RelayError(400, 'Too many properties.');
  try {
    return properties(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
  } catch (err) {
    if (err instanceof RelayError) throw err;
    throw new RelayError(400, 'Unreadable properties.');
  }
}

export function createRelay(opts: RelayOptions): http.RequestListener & { close(): void; listeners(folderId: string): number } {
  const { store } = opts;
  const allowed = opts.allowedOrigins ?? ['*'];
  const log = opts.log ?? (() => {});
  const streams = new Map<string, Set<http.ServerResponse>>();
  const maxStreams = opts.maxStreams ?? DEFAULT_MAX_STREAMS;
  let openStreams = 0;
  const starts = new SessionRateLimiter(opts.sessionRate ?? { burst: DEFAULT_SESSION_BURST, perHour: DEFAULT_SESSIONS_PER_HOUR });
  let seq = 0;

  const notify = (folder: FolderRecord, event = 'change') => {
    seq++;
    for (const res of streams.get(folder.id) ?? []) res.write(event === 'change' ? `data: ${seq}\n\n` : `event: ${event}\ndata: ${seq}\n\n`);
  };
  const heartbeat = setInterval(() => {
    for (const set of streams.values()) for (const res of set) res.write(': ping\n\n');
  }, opts.heartbeatMs ?? 25_000);
  heartbeat.unref();

  const cors = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const origin = req.headers.origin;
    if (!origin) return;
    if (allowed.includes('*') || allowed.includes(origin)) {
      res.setHeader('access-control-allow-origin', allowed.includes('*') ? '*' : origin);
      res.setHeader('access-control-expose-headers', 'retry-after');
      if (!allowed.includes('*')) res.setHeader('vary', 'origin');
    }
  };

  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(body));
  };

  const keyOf = (req: http.IncomingMessage): string | null => {
    const key = req.headers['x-relay-key'];
    return typeof key === 'string' && KEY.test(key) ? hashKey(key) : null;
  };

  const events = (req: http.IncomingMessage, res: http.ServerResponse, folder: FolderRecord) => {
    if (openStreams >= maxStreams) throw new RelayError(503, 'The relay is serving as many sessions as it can; try again shortly.');
    let set = streams.get(folder.id);
    if (set && set.size >= MAX_LISTENERS_PER_FOLDER) throw new RelayError(429, 'Too many people are listening to this session.');
    if (!set) streams.set(folder.id, (set = new Set()));
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(`retry: 2000\nevent: hello\ndata: ${seq}\n\n`);
    set.add(res);
    openStreams++;
    const done = () => {
      if (!set.delete(res)) return;
      openStreams--;
      if (!set.size && streams.get(folder.id) === set) streams.delete(folder.id);
    };
    req.on('close', done);
    res.on('error', done);
  };

  const api = async (req: http.IncomingMessage, res: http.ServerResponse, parts: string[]) => {
    const method = req.method ?? 'GET';
    const key = keyOf(req);
    if (parts.length === 1 && parts[0] === 'info' && method === 'GET') return send(res, 200, { relay: 'redcolumn', v: 1 });
    if (parts.length === 1 && parts[0] === 'folders' && method === 'POST') {
      if (!key) throw new RelayError(401, 'Writes need a client key.');
      const wait = starts.take(clientAddress(req, opts.trustProxy));
      if (wait) {
        res.setHeader('retry-after', String(wait));
        throw new RelayError(429, 'Too many sessions started from this address; try again later.');
      }
      const body = await readJson(req);
      const folder = await store.createFolder(typeof body.name === 'string' ? body.name : 'Session', key);
      log('created a session');
      return send(res, 201, { writeCap: folder.writeCap, readCap: folder.readCap });
    }
    if (parts[0] !== 'f' || !parts[1]) throw new RelayError(404, 'Not found.');
    const cap = parts[1];
    if (parts.length === 2) {
      if (method === 'GET') {
        const { folder, canWrite } = store.open(cap);
        return send(res, 200, { canWrite: canWrite || (!!key && folder.owner === key), owner: !!key && folder.owner === key, files: folder.files.map((f) => publicFile(f, key)) });
      }
      if (method === 'DELETE') {
        const folder = await store.deleteFolder(cap, key);
        notify(folder, 'removed');
        for (const r of streams.get(folder.id) ?? []) r.end();
        streams.delete(folder.id);
        log('removed a session');
        return send(res, 200, {});
      }
    }
    if (parts.length === 3 && parts[2] === 'events' && method === 'GET') return events(req, res, store.open(cap).folder);
    if (parts.length === 3 && parts[2] === 'files' && method === 'POST') {
      const rawName = req.headers['x-relay-name'];
      if (typeof rawName !== 'string' || !rawName) throw new RelayError(400, 'A file needs a name.');
      let name: string;
      try {
        name = decodeURIComponent(rawName);
      } catch {
        throw new RelayError(400, 'Unreadable file name.');
      }
      const props = headerProps(req.headers['x-relay-props']);
      const bytes = await readBody(req, store.limits.maxFileBytes);
      const mime = String(req.headers['content-type'] ?? 'application/octet-stream').slice(0, 100);
      const f = await store.createFile(cap, key, name, mime, props, bytes);
      notify(store.open(cap).folder);
      return send(res, 201, publicFile(f, key));
    }
    if (parts.length === 4 && parts[2] === 'files') {
      const id = parts[3]!;
      if (method === 'GET') {
        const { bytes } = await store.read(cap, id);
        // Never the stored type: the relay hands out bytes, not pages a browser would render.
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end(bytes);
        return;
      }
      if (method === 'PUT') {
        const bytes = await readBody(req, store.limits.maxFileBytes);
        const f = await store.replace(cap, key, id, bytes);
        notify(store.open(cap).folder);
        return send(res, 200, publicFile(f, key));
      }
      if (method === 'PATCH') {
        const body = await readJson(req);
        const f = await store.setProperties(cap, key, id, properties(body.properties));
        notify(store.open(cap).folder);
        return send(res, 200, publicFile(f, key));
      }
      if (method === 'DELETE') {
        await store.deleteFile(cap, key, id);
        notify(store.open(cap).folder);
        return send(res, 200, {});
      }
    }
    throw new RelayError(404, 'Not found.');
  };

  const serveStatic = async (req: http.IncomingMessage, res: http.ServerResponse, pathname: string) => {
    const root = opts.webDir ? path.resolve(opts.webDir) : null;
    if (!root || (req.method !== 'GET' && req.method !== 'HEAD')) return send(res, 404, { error: 'Not found.' });
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return send(res, 404, { error: 'Not found.' });
    }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(root, `.${rel}`);
    // Nothing outside the web app's folder.
    if (!file.startsWith(`${root}${path.sep}`)) return send(res, 404, { error: 'Not found.' });
    let body: Buffer;
    try {
      body = await fs.readFile(file);
    } catch {
      return send(res, 404, { error: 'Not found.' });
    }
    const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, {
      'content-type': type,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      // The app's own Content-Security-Policy is in each page; this adds what a <meta> cannot.
      'content-security-policy': "frame-ancestors 'none'",
      'cache-control': /\/assets\//.test(rel) ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
    cors(req, res);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://relay.invalid');
    } catch {
      return send(res, 400, { error: 'Bad address.' });
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE',
        'access-control-allow-headers': 'content-type, x-relay-key, x-relay-name, x-relay-props',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }
    const run = url.pathname.startsWith(`${API}/`) ? api(req, res, url.pathname.slice(API.length + 1).split('/')) : serveStatic(req, res, url.pathname);
    run.catch((err: unknown) => {
      const status = err instanceof RelayError ? err.status : 500;
      if (status === 500) log(`error: ${err instanceof Error ? err.message : String(err)}`);
      if (res.headersSent) res.end();
      else send(res, status, { error: err instanceof RelayError ? err.message : 'The relay failed.' });
    });
  };
  return Object.assign(listener, {
    close() {
      clearInterval(heartbeat);
      for (const set of streams.values()) for (const res of set) res.end();
      streams.clear();
    },
    listeners(folderId: string) {
      return streams.get(folderId)?.size ?? 0;
    },
  });
}

/**
 * How long a request may take to arrive, body included: long enough for the largest file on a slow
 * uplink, short enough that a client trickling a body cannot hold a connection forever. Event
 * streams are not affected (Node's request timeout ends once a request has arrived).
 */
export const DEFAULT_UPLOAD_TIMEOUT_MS = 15 * 60_000;

/** The HTTP server for a relay (HTTPS with `tls`). */
export function relayServer(listener: http.RequestListener, opts: { tls?: { cert: Buffer; key: Buffer }; uploadTimeoutMs?: number } = {}): http.Server {
  const server = opts.tls ? https.createServer(opts.tls, listener) : http.createServer(listener);
  server.requestTimeout = opts.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  return server;
}

/** Starts a relay on a free loopback port, kept in memory: for tests and the e2e suite. */
export async function startTestRelay(opts: Partial<Omit<RelayOptions, 'store'>> & { store?: RelayStore; port?: number } = {}): Promise<{ url: string; store: RelayStore; server: http.Server; close(): Promise<void> }> {
  const { memoryBacking } = await import('./store.ts');
  const store = opts.store ?? new RelayStore(memoryBacking());
  const relay = createRelay({ ...opts, store });
  const server = relayServer(relay);
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    store,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        relay.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
