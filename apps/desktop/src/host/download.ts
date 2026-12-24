// Downloads the PostgreSQL package (package.ts) to a file, from the addresses releases are served
// from, and gives up on a server that stalls. No Electron imports, so it runs under node --test; the
// caller passes in the fetch.
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { PostgresComponent } from './package';

/** Stable codes for the screens to translate. The message beside them is for logs only. */
export type ComponentErrorCode =
  | 'cancelled'
  | 'disk_full'
  | 'filesystem'
  | 'redirect_refused'
  | 'download_failed'
  | 'download_stalled'
  | 'download_incomplete'
  | 'download_timeout'
  | 'proxy_auth_required'
  | 'size_mismatch'
  | 'hash_mismatch'
  | 'unsafe_archive'
  | 'unpack_failed'
  | 'install_incomplete'
  | 'wrong_version'
  /** The folder to install into has too long a path for Windows. */
  | 'path_too_long'
  /**
   * The installed copy could not be checked, or PostgreSQL does not run as it should although its
   * files are the package's. Neither shows that it is damaged, so it is not replaced.
   */
  | 'check_failed'
  /** The copy that has to be replaced is being used. Nothing was changed. */
  | 'in_use';

export class ComponentError extends Error {
  readonly code: ComponentErrorCode;
  /** `detail` goes into logs: codes, counts and names within the package, never a full path. */
  constructor(code: ComponentErrorCode, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ComponentError';
    this.code = code;
  }
}

export const codeOf = (err: unknown): string => String((err as NodeJS.ErrnoException | null)?.code ?? '');

/** What a detail says of a failure: its code, never its message, which may hold a path or a user name. */
export function errorCode(err: unknown): string {
  const e = err as (Error & { killed?: boolean; cause?: unknown }) | null | undefined;
  const code = codeOf(e) || codeOf(e?.cause) || /net::ERR_[A-Z0-9_]+/.exec(String(e?.message))?.[0];
  return code || (e?.killed ? 'killed' : (e?.name ?? 'unknown'));
}

/**
 * One request that does not follow redirects: a 3xx answer comes back with its Location header.
 * Node's fetch does this with `redirect: 'manual'`. Electron's net.fetch does not (it fails with
 * "Redirect was cancelled"), so the app passes electronDownloadFetch(net.request).
 */
export type DownloadFetch = (url: string, init: { redirect: 'manual'; signal: AbortSignal }) => Promise<Response>;

export interface DownloadOptions {
  fetch: DownloadFetch;
  signal?: AbortSignal;
  /** Which addresses may be fetched, the first one and every redirect. */
  allowUrl?: (url: URL) => boolean;
  /** How long the download may wait for the network without a byte. */
  stallMs?: number;
  /** How long the whole download may take. */
  limitMs?: number;
  open?: typeof fs.open;
}

/**
 * The longest a download that never stalls may take. It works out at about 4 kB/s for the whole
 * package, so it only ends a connection that trickles.
 */
const DOWNLOAD_LIMIT_MS = 2 * 60 * 60_000;

/** Where GitHub serves a release asset from: it redirects github.com to its own file hosts. */
const RELEASE_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
export function isReleaseUrl(url: URL): boolean {
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && RELEASE_HOSTS.has(url.hostname);
}

/** The promise, or 'cancelled' as soon as the signal fires, whichever comes first. */
export function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ComponentError('cancelled'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Downloads the package into `file`, which must not exist yet, and checks its size (the caller checks
 * the hash). A failure of the disk is thrown as it is; every other failure is a ComponentError.
 */
export async function downloadPackage(
  options: DownloadOptions,
  component: PostgresComponent,
  file: string,
  progress: (received: number) => void,
): Promise<void> {
  const allowUrl = options.allowUrl ?? isReleaseUrl;
  const stallMs = options.stallMs ?? 60_000;
  const stalled = new AbortController();
  const overdue = new AbortController();
  // Aborted however the download ends, so that no request is left open.
  const ended = new AbortController();
  const signal = AbortSignal.any([stalled.signal, overdue.signal, ended.signal, ...(options.signal ? [options.signal] : [])]);
  const limit = setTimeout(() => overdue.abort(), options.limitMs ?? DOWNLOAD_LIMIT_MS);
  // Waits on the network. Only this time counts towards a stall, not the time the disk takes.
  const network = async <T>(work: () => Promise<T>, code: ComponentErrorCode): Promise<T> => {
    const timer = setTimeout(() => stalled.abort(), stallMs);
    try {
      return await unlessAborted(work(), signal);
    } catch (err) {
      if (options.signal?.aborted) throw new ComponentError('cancelled');
      if (stalled.signal.aborted) throw new ComponentError('download_stalled');
      if (overdue.signal.aborted) throw new ComponentError('download_timeout');
      throw err instanceof ComponentError ? err : new ComponentError(code, errorCode(err));
    } finally {
      clearTimeout(timer);
    }
  };

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    let url = component.url;
    let response: Response;
    for (let hop = 0; ; hop++) {
      if (!URL.canParse(url) || !allowUrl(new URL(url))) throw new ComponentError('redirect_refused', URL.canParse(url) ? 'an address that is not allowed' : 'a bad address');
      response = await network(() => options.fetch(url, { redirect: 'manual', signal }), 'download_failed');
      // A fetch that followed a redirect by itself has skipped the check above.
      if (response.redirected) throw new ComponentError('redirect_refused', 'followed without being asked');
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      void response.body?.cancel().catch(() => undefined);
      if (!location || hop >= 5) throw new ComponentError('download_failed', 'too many redirects, or one with no address');
      url = URL.canParse(location, url) ? new URL(location, url).href : location;
    }
    if (response.status === 407) throw new ComponentError('proxy_auth_required');
    if (response.status !== 200 || !response.body) throw new ComponentError('download_failed', `HTTP ${response.status}`);
    reader = response.body.getReader();
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) !== component.size) throw new ComponentError('size_mismatch', `${length} bytes offered`);

    handle = await (options.open ?? fs.open)(file, 'wx');
    let received = 0;
    const body = reader;
    for (;;) {
      const chunk = await network(() => body.read(), 'download_incomplete');
      if (chunk.done) break;
      received += chunk.value.length;
      if (received > component.size) throw new ComponentError('size_mismatch', 'more bytes than expected');
      await handle.writeFile(chunk.value);
      progress(received);
    }
    if (received !== component.size) throw new ComponentError('download_incomplete', `${received} bytes of ${component.size}`);
    await handle.sync();
  } finally {
    clearTimeout(limit);
    ended.abort();
    void reader?.cancel().catch(() => undefined);
    await handle?.close();
  }
}

/** The part of Electron's net.request that electronDownloadFetch uses. */
export interface NetRequestLike {
  on(event: 'redirect', listener: (status: number, method: string, redirectUrl: string) => void): unknown;
  on(event: 'response', listener: (response: NodeJS.ReadableStream & { statusCode: number; headers: Record<string, string | string[]> }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  abort(): void;
  end(): void;
}

/**
 * A DownloadFetch made from Electron's net.request, which uses the computer's proxy settings as
 * net.fetch does but lets a redirect be looked at before it is followed.
 */
export function electronDownloadFetch(request: (options: { url: string; redirect: 'manual' }) => NetRequestLike): DownloadFetch {
  return (url, { signal }) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const sent = request({ url, redirect: 'manual' });
      const abort = () => {
        sent.abort();
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      sent.on('error', reject);
      // A throw in one of these listeners would be an uncaught exception in the main process. Response
      // throws for some answers (204, 304) and Headers for some values.
      const answer = (make: () => Response) => {
        try {
          resolve(make());
          return true;
        } catch (err) {
          reject(err);
          sent.abort();
          return false;
        }
      };
      sent.on('redirect', (status, _method, location) => {
        // Not following it: the caller checks the address and asks again.
        if (answer(() => new Response(null, { status, headers: { location } }))) sent.abort();
      });
      sent.on('response', (response) => {
        answer(() => {
          const headers = new Headers();
          const length = response.headers['content-length'];
          if (length !== undefined) headers.set('content-length', String(length));
          const body = Readable.toWeb(response as unknown as Readable) as ReadableStream<Uint8Array>;
          return new Response(body, { status: response.statusCode, headers });
        });
      });
      sent.end();
    });
}
