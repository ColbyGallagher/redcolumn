import { msg } from '@nb/i18n';

/**
 * The safe way to talk to Dropbox's HTTP API: calls that time out, answers that are read up to a
 * size limit, list pages that stop at a limit, arguments for the Dropbox-API-Arg header, and checks
 * for every name and ID that comes back from Dropbox before it is used in a path or an argument.
 */

/** How long a call to Dropbox may take before it is given up on. */
export const DROPBOX_TIMEOUT_MS = 30_000;
/** The most a JSON answer may be (a list page of 2,000 entries is well under it). */
export const DROPBOX_MAX_JSON = 4 * 1024 * 1024;
/** The most pages, and entries, a list is followed for. */
export const DROPBOX_MAX_PAGES = 200;
export const DROPBOX_MAX_ENTRIES = 50_000;

/**
 * `fetch` with a time limit. A call that cannot reach Dropbox is an offline TypeError (the app's
 * way to say so); one that Dropbox never answers is an Error that says so. Neither carries the
 * address or the request, which may hold a token.
 */
export async function dropboxFetch(url: string, init: RequestInit, what: string, timeoutMs = DROPBOX_TIMEOUT_MS): Promise<Response> {
  try {
    // redirect: 'error' (after `init`, so a caller cannot undo it): Dropbox's API v2 and token endpoints
    // answer directly and never redirect (its documented calls return 200, 4xx or 5xx), so a 3xx is
    // never followed, and a 307/308 can never re-send a code, verifier, refresh token or bearer token to
    // another address. Checked against Dropbox's HTTP documentation, not against the live service.
    return await fetch(url, { cache: 'no-store', ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw fetchFailure(err, what);
  }
}

/** The safe error for a call or an answer that failed: a timeout says so, anything else is offline; never the cause (it may name an address or hold a token). */
function fetchFailure(err: unknown, what: string): Error {
  if (err instanceof Error && err.name === 'TimeoutError') return new Error(msg('Dropbox did not answer in time: could not {what}.', { what }));
  return new TypeError(msg('Offline: could not {what}.', { what }));
}

/** The JSON in an answer, read only up to `max` bytes, so an answer that never ends cannot fill memory. */
export async function readDropboxJson(res: Response, max = DROPBOX_MAX_JSON, what = 'read the answer from Dropbox'): Promise<unknown> {
  const tooBig = () => new Error(msg('Dropbox sent an answer that is too large.'));
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw tooBig();
  }
  let text = '';
  const reader = res.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    let total = 0;
    try {
      for (;;) {
        // The call's time limit also ends the body: a stall after the headers, or a dropped connection,
        // rejects here, and is reported like the same failure of the call itself.
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (err) {
          throw fetchFailure(err, what);
        }
        if (chunk.done) break;
        total += chunk.value.byteLength;
        if (total > max) throw tooBig();
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Already released.
      }
    }
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(msg('Dropbox sent an answer redcolumn could not read.'));
  }
}

/** One page of a list: the entries, and the cursor for the next page when there is one. */
export interface DropboxPage<T> {
  entries: T[];
  cursor?: string;
  has_more?: boolean;
}

/** Every entry of a list, following `/continue` pages, up to the limits (the list is cut there, not failed). */
export async function listAllDropbox<T>(
  first: () => Promise<DropboxPage<T>>,
  next: (cursor: string) => Promise<DropboxPage<T>>,
  limits: { pages?: number; entries?: number } = {},
): Promise<{ entries: T[]; truncated: boolean }> {
  const maxPages = limits.pages ?? DROPBOX_MAX_PAGES;
  const maxEntries = limits.entries ?? DROPBOX_MAX_ENTRIES;
  const entries: T[] = [];
  let page = await first();
  for (let pages = 1; ; pages++) {
    if (!Array.isArray(page.entries)) throw new Error(msg('Dropbox sent an answer redcolumn could not read.'));
    for (const e of page.entries) {
      if (entries.length >= maxEntries) return { entries, truncated: true };
      entries.push(e);
    }
    if (!page.has_more) return { entries, truncated: false };
    if (pages >= maxPages || typeof page.cursor !== 'string' || !page.cursor) return { entries, truncated: true };
    page = await next(page.cursor);
  }
}

/**
 * JSON for the Dropbox-API-Arg header, which must be plain ASCII: every character outside
 * printable ASCII is written as a \uXXXX escape (JSON.stringify already escapes controls and lone surrogates).
 */
export const dropboxArgHeader = (arg: unknown): string => JSON.stringify(arg).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Whether a file or folder name from Dropbox (or about to be sent to it) is safe to put in a path. */
export function isSafeDropboxName(name: unknown): name is string {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..') return false;
  // Dropbox's limit is in bytes of UTF-8, not in UTF-16 code units.
  if (new TextEncoder().encode(name).length > 255) return false;
  // Not empty after trimming, no space at either end, no trailing dot (Dropbox's API and Windows both refuse them).
  if (name !== name.trim() || name.endsWith('.')) return false;
  // No separator, no control character (C0, DEL, C1), and nothing that reorders text (a name must display as it is stored).
  if (/[\\/\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name)) return false;
  // Windows device names (CON, NUL, COM1, ...), with or without an extension, cannot be saved or synced on Windows.
  // This also hides a Dropbox folder with such a name (legal on a Mac): the app could not keep it on Windows either.
  return !WINDOWS_DEVICE_NAME.test(name);
}

const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(\..*)?$/i;

/** Whether a file or folder ID from Dropbox is shaped like one (`id:…`), with nothing that could change a path. */
export const isSafeDropboxId = (id: unknown): id is string => typeof id === 'string' && /^id:[A-Za-z0-9_-]{1,128}$/.test(id);

/** Whether a shared folder ID is shaped like one (digits). */
export const isSafeSharedFolderId = (id: unknown): id is string => typeof id === 'string' && /^\d{1,32}$/.test(id);

/** Whether a file's rev is shaped like one. */
export const isSafeRev = (rev: unknown): rev is string => typeof rev === 'string' && /^[0-9A-Za-z]{9,64}$/.test(rev);

/**
 * Whether a path is one Dropbox's API takes and the app means to send: `id:…`, `ns:<shared folder>`,
 * `ns:<shared folder>/<names>`, or `/<names>`; every name safe, none `.` or `..`, no backslash,
 * no control character.
 */
export function isSafeDropboxPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096) return false;
  if (isSafeDropboxId(path as unknown)) return true;
  let rest: string;
  if (path.startsWith('ns:')) {
    const slash = path.indexOf('/');
    if (!isSafeSharedFolderId(slash < 0 ? path.slice(3) : path.slice(3, slash))) return false;
    if (slash < 0) return true;
    rest = path.slice(slash + 1);
  } else if (path.startsWith('/')) {
    rest = path.slice(1);
  } else return false;
  return rest.length > 0 && rest.split('/').every(isSafeDropboxName);
}
