import { msg } from '@nb/i18n';
import { toB64url } from '../crypto/keys';
import { DriveForbiddenError, DriveLockedError, type DriveApi, type DriveFile, type DriveProps } from './DriveApi';
import { parseRelayId, RELAY_API, relayKey, relayOrigin, relaySessionId } from './relay';

/** Lock files are the only files the app deletes (as OneDrive's adapter allows). */
const REMOVABLE = /^lock-[^/\\]+\.json$/i;

/** Live Sessions on a relay, loaded when a relay session is first made or joined; addresses and invites stay in relay.ts. */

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
      res = await (this.opts.fetch ?? fetch)(`${origin}${RELAY_API}${path}`, { cache: 'no-store', ...init, headers });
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
    const source = new Source(`${at.origin}${RELAY_API}/f/${at.cap}/events`);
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
