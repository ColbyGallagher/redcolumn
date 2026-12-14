import { msg } from '@nb/i18n';
import { readLocal, writeLocal } from '../local';
import { toB64url } from '../crypto/keys';
import { DriveForbiddenError, DriveLockedError, type DriveApi, type DriveFile, type DriveProps } from './DriveApi';

/**
 * Live Sessions through a redcolumn relay (services/relay): a small server a team runs on its own
 * network or host, so nobody needs a Microsoft account. To the session it is just another drive:
 * a folder of files reached by a capability in the invite link. The relay also says the moment
 * anything in the folder changes (Server-Sent Events), so attendees see each other's markups at
 * once instead of at the next poll.
 *
 * Sessions on a relay are always end-to-end encrypted by DriveSession: the relay keeps ciphertext,
 * file names and the few plain properties the app finds files by.
 *
 * A session's ID carries the relay's address: `rl!<capability>.<base64url origin>`, so an invite
 * link (`?relay=<id>#rk=<key>`) is all anyone needs to join.
 */

const API = '/relay/v1';
const KEYS = 'nb.relay.keys';
const LAST = 'nb.relay.last';
const ID = /^rl!([\w-]{22})\.([\w-]+)$/;
/** Lock files are the only files the app deletes (as OneDrive's adapter allows). */
const REMOVABLE = /^lock-[^/\\]+\.json$/i;

export const isRelayId = (id: string) => ID.test(id);

function fromB64urlText(text: string): string | null {
  try {
    const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/**
 * A relay's origin from what someone typed: `https://review.example`, `localhost:8787` or
 * `192.168.1.20:8787`. Only http(s), with no user name or path. Null when it is not an address.
 */
export function relayOrigin(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(t) ? t : `http://${t}`);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || !url.hostname) return null;
  return url.origin;
}

export function relaySessionId(origin: string, cap: string): string {
  return `rl!${cap}.${toB64url(new TextEncoder().encode(origin))}`;
}

/** The relay and capability inside a session ID, or null when it is not one. */
export function parseRelayId(id: string): { origin: string; cap: string } | null {
  const m = ID.exec(id.trim());
  if (!m) return null;
  const origin = relayOrigin(fromB64urlText(m[2]!) ?? '');
  return origin ? { origin, cap: m[1]! } : null;
}

/** The relay's host name and port from a session ID, to show where a session is. */
export function relayHost(id: string): string {
  const at = parseRelayId(id);
  return at ? new URL(at.origin).host : '';
}

/** A relay session from what someone pasted: this app's `?relay=` link or the bare session ID. */
export function parseRelayInvite(text: string): string | null {
  const t = text.trim();
  if (parseRelayId(t)) return t;
  try {
    const param = new URL(t).searchParams.get('relay');
    if (param && parseRelayId(param)) return param;
  } catch {
    // Not a link.
  }
  return null;
}

/**
 * This browser's private key for a relay, made on first use. The relay keeps only its hash, as who
 * made each file, so only this browser (and the host) can change the files it wrote.
 */
export function relayKey(origin: string): string {
  const all = readLocal<Record<string, string>>(KEYS, {});
  let key = all[origin] ?? keysThisVisit.get(origin);
  if (!key) {
    key = toB64url(crypto.getRandomValues(new Uint8Array(32)));
    writeLocal(KEYS, { ...all, [origin]: key });
  }
  // Where storage is blocked, the key lasts for this visit (and files made with it can be changed until then).
  keysThisVisit.set(origin, key);
  return key;
}
const keysThisVisit = new Map<string, string>();

/** The relay last used to start a session here, to offer it again. */
export const lastRelay = (): string => readLocal<string>(LAST, '');
export const rememberRelay = (origin: string) => writeLocal(LAST, origin);

/** Whether a redcolumn relay answers at an origin (the page's own, when the relay serves the app). */
export async function isRelay(origin: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${origin}${API}/info`, { cache: 'no-store' });
    if (!res.ok) return false;
    return ((await res.json()) as { relay?: string }).relay === 'redcolumn';
  } catch {
    return false;
  }
}

/**
 * Browsers only give pages their encryption (and the locks that keep two tabs off one seat) on
 * https or this computer: a relay reached over plain http on a network cannot carry a session.
 */
export function relayNeedsHttps(origin: string): boolean {
  const { protocol, hostname } = new URL(origin);
  return protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

interface RelayFile {
  id: string;
  name: string;
  mimeType: string;
  version: string;
  size: number;
  createdTime: string;
  properties: DriveProps;
  mine: boolean;
}

export interface RelayDriveOptions {
  fetch?: typeof fetch;
  /** Stands in for the browser's EventSource (tests). */
  EventSource?: typeof EventSource;
  /** This browser's key for the relay (tests); otherwise the one kept for its origin. */
  key?: string;
}

export class RelayDrive implements DriveApi {
  readonly backend = 'relay' as const;
  /** Where new sessions are made; joining needs none (the session ID names its relay). */
  private readonly home: string | null;
  private readonly opts: RelayDriveOptions;
  /** Each file's session, by file ID. */
  private where = new Map<string, { origin: string; cap: string }>();
  /** Files this browser made (from the last listing). */
  private mine = new Set<string>();
  private names = new Map<string, string>();
  /** Read capabilities of sessions made here, by write capability (for view-only links). */
  private readCaps = new Map<string, string>();

  constructor(origin: string | null = null, opts: RelayDriveOptions = {}) {
    this.home = origin ? relayOrigin(origin) : null;
    if (origin && !this.home) throw new Error(msg('That is not a relay address.'));
    this.opts = opts;
  }

  private key(origin: string) {
    return this.opts.key ?? relayKey(origin);
  }

  /** The relay and capability a folder ID (a session ID) or file ID reaches. */
  private folder(folderId: string): { origin: string; cap: string } {
    const parsed = parseRelayId(folderId);
    if (!parsed) throw new Error(msg('That is not a relay session.'));
    return parsed;
  }

  private file(fileId: string): { origin: string; cap: string } {
    const at = this.where.get(fileId);
    if (!at) throw new Error(msg('The relay has not listed that file yet.'));
    return at;
  }

  private async call(origin: string, path: string, init: RequestInit, what: string): Promise<Response> {
    const headers = new Headers(init.headers);
    // Reads send it too, so listings can say which files are this browser's.
    headers.set('x-relay-key', this.key(origin));
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${origin}${API}${path}`, { cache: 'no-store', ...init, headers });
    } catch {
      throw new TypeError(msg('Offline: could not {what}.', { what }));
    }
    if (res.ok) return res;
    const detail = ((await res.json().catch(() => null)) as { error?: string } | null)?.error;
    if (res.status === 403) throw new DriveForbiddenError(detail ?? msg('Not allowed to {what}.', { what }));
    // Matched by the session (/could not find/) to tell that the host ended it, so kept in English as OneDrive's is.
    if (res.status === 404) throw new Error(`The relay could not find what was needed to ${what}. The host may have ended the session.`);
    if (res.status === 409) throw new DriveLockedError(detail ?? msg('Could not {what}.', { what }));
    throw new Error(msg('The relay could not {what}{value}.', { what, value: detail ? `: ${detail}` : ` (${res.status})` }));
  }

  folderUrl(): string {
    return '';
  }

  async list(folderId: string): Promise<DriveFile[]> {
    const at = this.folder(folderId);
    const body = (await (await this.call(at.origin, `/f/${at.cap}`, {}, msg('read the session'))).json()) as { files: RelayFile[] };
    return body.files.map((f) => this.adopt(at, f));
  }

  private adopt(at: { origin: string; cap: string }, f: RelayFile): DriveFile {
    this.where.set(f.id, at);
    this.names.set(f.id, f.name);
    if (f.mine) this.mine.add(f.id);
    else this.mine.delete(f.id);
    return { id: f.id, name: f.name, mimeType: f.mimeType, version: f.version, size: f.size, createdTime: f.createdTime, properties: f.properties };
  }

  async download(fileId: string): Promise<ArrayBuffer> {
    const at = this.file(fileId);
    return (await this.call(at.origin, `/f/${at.cap}/files/${fileId}`, {}, msg('download a session file'))).arrayBuffer();
  }

  /** Makes a session on the relay. Its name stays out of the relay: it is in the encrypted manifest. */
  async createFolder(_name: string): Promise<string> {
    if (!this.home) throw new Error(msg('Choose a relay to start the session on.'));
    const res = await this.call(this.home, '/folders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, msg('start the session'));
    const { writeCap, readCap } = (await res.json()) as { writeCap: string; readCap: string };
    this.readCaps.set(writeCap, readCap);
    return relaySessionId(this.home, writeCap);
  }

  async createFile(folderId: string, name: string, mimeType: string, body: Blob, properties: DriveProps): Promise<DriveFile> {
    const at = this.folder(folderId);
    const res = await this.call(
      at.origin,
      `/f/${at.cap}/files`,
      {
        method: 'POST',
        headers: { 'content-type': mimeType, 'x-relay-name': encodeURIComponent(name), 'x-relay-props': toB64url(new TextEncoder().encode(JSON.stringify(properties))) },
        body,
      },
      msg('upload {name}', { name }),
    );
    return this.adopt(at, (await res.json()) as RelayFile);
  }

  async updateContent(fileId: string, body: Blob): Promise<string> {
    const at = this.file(fileId);
    const res = await this.call(at.origin, `/f/${at.cap}/files/${fileId}`, { method: 'PUT', body }, msg('save your changes'));
    return ((await res.json()) as RelayFile).version;
  }

  async updateProperties(fileId: string, properties: DriveProps): Promise<string> {
    const at = this.file(fileId);
    const res = await this.call(at.origin, `/f/${at.cap}/files/${fileId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ properties }) }, msg('update your status'));
    return ((await res.json()) as RelayFile).version;
  }

  /** The link others join by: the write capability, or the read one for a view-only link. */
  async shareWithLink(fileId: string, role: 'reader' | 'writer'): Promise<string> {
    const at = this.folder(fileId);
    if (role === 'writer') return fileId;
    const read = this.readCaps.get(at.cap);
    if (!read) throw new Error(msg('Only the host can make a view-only link.'));
    return relaySessionId(at.origin, read);
  }

  async shareWithUser(): Promise<void> {
    throw new Error(msg('A relay cannot send email. Copy the invite link and send it yourself.'));
  }

  async ownedByMe(fileId: string): Promise<boolean> {
    return this.mine.has(fileId);
  }

  async remove(fileId: string): Promise<void> {
    const name = this.names.get(fileId);
    if (!name || !REMOVABLE.test(name)) throw new Error('redcolumn only deletes its own lock files.');
    const at = this.file(fileId);
    await this.call(at.origin, `/f/${at.cap}/files/${fileId}`, { method: 'DELETE' }, msg('delete a file'));
    this.where.delete(fileId);
    this.mine.delete(fileId);
  }

  /** Ends a session: the relay deletes it and everything in it (only for the host). */
  async removeFolder(folderId: string): Promise<void> {
    const at = this.folder(folderId);
    await this.call(at.origin, `/f/${at.cap}`, { method: 'DELETE' }, msg('remove the session'));
  }

  /**
   * Calls `onChange` whenever anything in the session changes (and when the stream comes back after
   * a drop, to catch up), and `onOnline` as the stream connects and drops. Returns a stop function.
   */
  watch(folderId: string, onChange: () => void, onOnline?: (online: boolean) => void): () => void {
    const at = this.folder(folderId);
    const Source = this.opts.EventSource ?? (typeof EventSource === 'undefined' ? null : EventSource);
    if (!Source) return () => {};
    const source = new Source(`${at.origin}${API}/f/${at.cap}/events`);
    source.onmessage = () => onChange();
    source.addEventListener('hello', () => {
      onOnline?.(true);
      onChange();
    });
    source.addEventListener('removed', () => onChange());
    source.onerror = () => onOnline?.(false);
    return () => source.close();
  }
}
