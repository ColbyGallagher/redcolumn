import type { ByteSealer } from '@nb/sync';
import type { ServerSessionsResponse, ServerUser } from '../connect/client.ts';
import type { DocumentSummary, RevisionOpenInfo, RevisionTarget } from './documentsApi.ts';

/*
 * What this device keeps of the server's projects so they can be read when it cannot be reached:
 * who was signed in, their project list, each project's documents, and the revisions they opened
 * (what the viewer needs to open one, and its PDF).
 *
 * It is kept for one person on one server. Every entry names the person it is for, and is read back
 * only for them, so what one person saw is never shown to another. It is dropped when its person
 * signs out or their session ends, and when anyone else signs in on this device. Changes not yet
 * sent are not here: a document keeps those itself (review/openRevision.ts).
 *
 * Entries are sealed with the same layer as the changes a document keeps, so with "Encrypt local
 * data" on, the desktop app's copy of a project is unreadable off the disk.
 */

/** Where sealed entries are kept. Keys are text; values are the sealed bytes. */
export interface CacheBackend {
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, bytes: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export class MemoryCacheBackend implements CacheBackend {
  readonly entries = new Map<string, Uint8Array>();
  async get(key: string) {
    const bytes = this.entries.get(key);
    return bytes && new Uint8Array(bytes);
  }
  async put(key: string, bytes: Uint8Array) {
    this.entries.set(key, new Uint8Array(bytes));
  }
  async delete(key: string) {
    this.entries.delete(key);
  }
  async keys() {
    return [...this.entries.keys()];
  }
}

const STORE = 'entries';

/** The cache in this browser's IndexedDB, opened when first used. */
export class IndexedDbCacheBackend implements CacheBackend {
  private opened: Promise<IDBDatabase> | null = null;
  private readonly name: string;
  private readonly factory?: IDBFactory;

  constructor(name = 'nb-server-cache', factory?: IDBFactory) {
    this.name = name;
    this.factory = factory;
  }

  private db(): Promise<IDBDatabase> {
    this.opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const idb = this.factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (!idb) return reject(new Error('IndexedDB is not available'));
      const req = idb.open(this.name, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => {
        const db = req.result;
        const reopen = () => {
          this.opened = null;
        };
        db.onversionchange = () => {
          db.close();
          reopen();
        };
        db.onclose = reopen;
        resolve(db);
      };
      req.onerror = () => {
        this.opened = null;
        reject(req.error ?? new Error('Could not open the offline cache'));
      };
      req.onblocked = () => {
        this.opened = null;
        reject(new Error('The offline cache is blocked by another window'));
      };
    });
    return this.opened;
  }

  private async run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.db();
    const tx = db.transaction(STORE, mode);
    const request = act(tx.objectStore(STORE));
    return new Promise<T>((resolve, reject) => {
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error ?? new Error('The offline cache failed'));
      tx.onabort = () => reject(tx.error ?? new Error('The offline cache failed'));
    });
  }

  async get(key: string) {
    const raw = await this.run<unknown>('readonly', (s) => s.get(key));
    if (raw === undefined || raw === null) return undefined;
    if (raw instanceof Uint8Array) return raw;
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    throw new Error('Unexpected value in the offline cache');
  }
  async put(key: string, bytes: Uint8Array) {
    await this.run('readwrite', (s) => s.put(bytes, key));
  }
  async delete(key: string) {
    await this.run('readwrite', (s) => s.delete(key));
  }
  async keys() {
    return (await this.run('readonly', (s) => s.getAllKeys())).map(String);
  }
}

/** A value kept for a person, and when. */
export interface Kept<T> {
  data: T;
  /** When it was saved, by this device's clock. */
  at: number;
}

export interface KeptRevision {
  info: RevisionOpenInfo;
  bytes: ArrayBuffer;
  at: number;
}

/** How many PDFs, and how many bytes of them, are kept for one person. The oldest go first. */
export const MAX_KEPT_FILES = 20;
export const MAX_KEPT_FILE_BYTES = 600 * 1024 * 1024;

interface Header {
  v: 1;
  /** The person this is for. */
  userId: string;
  at: number;
}

interface FileIndexEntry {
  key: string;
  at: number;
  size: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function pack(header: Header, payload: Uint8Array): Uint8Array {
  const head = encoder.encode(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + payload.length);
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  out.set(payload, 4 + head.length);
  return out;
}

function unpack(bytes: Uint8Array): { header: Header; payload: Uint8Array } {
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  const header = JSON.parse(decoder.decode(bytes.subarray(4, 4 + length))) as Header;
  if (header.v !== 1 || typeof header.userId !== 'string' || typeof header.at !== 'number') throw new Error('Unreadable offline cache entry');
  return { header, payload: bytes.subarray(4 + length) };
}

export class OfflineCache {
  private readonly origin: string;
  private readonly backend: CacheBackend;
  private readonly sealer: ByteSealer | null;
  private readonly now: () => number;
  /** Writes one at a time, so the file index never loses an update. */
  private writes: Promise<unknown> = Promise.resolve();

  constructor(origin: string, backend: CacheBackend, sealer: ByteSealer | null = null, now: () => number = Date.now) {
    this.origin = origin;
    this.backend = backend;
    this.sealer = sealer;
    this.now = now;
  }

  // Keys: `<origin>|<userId>|<what>`, and `<origin>|who` for the person last signed in.
  private readonly whoKey = () => `${this.origin}|who`;
  private readonly prefix = (userId: string) => `${this.origin}|${userId}|`;
  private readonly keyOf = (userId: string, what: string) => `${this.prefix(userId)}${what}`;

  private async write(key: string, userId: string, payload: Uint8Array): Promise<void> {
    const packed = pack({ v: 1, userId, at: this.now() }, payload);
    await this.backend.put(key, this.sealer ? await this.sealer.seal(packed) : packed);
  }

  /** `null` when there is none, it is not for `userId` (or anyone, with `null`), or it cannot be read. */
  private async read(key: string, userId: string | null): Promise<{ payload: Uint8Array; at: number; userId: string } | null> {
    const stored = await this.backend.get(key);
    if (!stored) return null;
    let unpacked;
    try {
      unpacked = unpack(this.sealer ? await this.sealer.open(stored) : stored);
    } catch {
      return null;
    }
    if (userId !== null && unpacked.header.userId !== userId) return null;
    return { payload: unpacked.payload, at: unpacked.header.at, userId: unpacked.header.userId };
  }

  private async writeJson(key: string, userId: string, data: unknown): Promise<void> {
    await this.write(key, userId, encoder.encode(JSON.stringify(data)));
  }

  private async readJson<T>(key: string, userId: string | null): Promise<(Kept<T> & { userId: string }) | null> {
    const found = await this.read(key, userId);
    if (!found) return null;
    try {
      return { data: JSON.parse(decoder.decode(found.payload)) as T, at: found.at, userId: found.userId };
    } catch {
      return null;
    }
  }

  private queue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writes.then(work, work);
    this.writes = next.catch(() => undefined);
    return next;
  }

  // ---- Who ------------------------------------------------------------------------------------

  /** Notes who is signed in, so a visit with no server to ask can show their projects. */
  remember(user: ServerUser): Promise<void> {
    return this.queue(() => this.writeJson(this.whoKey(), user.id, user));
  }

  /** The person last known to be signed in, unless they signed out or their session ended. */
  async whoWasSignedIn(): Promise<Kept<ServerUser> | null> {
    const found = await this.readJson<ServerUser>(this.whoKey(), null);
    // The entry must be for the person it names.
    return found && found.data.id === found.userId ? { data: found.data, at: found.at } : null;
  }

  // ---- Reads ----------------------------------------------------------------------------------

  saveList(userId: string, list: ServerSessionsResponse): Promise<void> {
    return this.queue(() => this.writeJson(this.keyOf(userId, 'list'), userId, list));
  }
  loadList(userId: string): Promise<Kept<ServerSessionsResponse> | null> {
    return this.readJson(this.keyOf(userId, 'list'), userId);
  }

  saveDocuments(userId: string, projectId: string, documents: DocumentSummary[]): Promise<void> {
    return this.queue(() => this.writeJson(this.keyOf(userId, `documents:${projectId}`), userId, documents));
  }
  loadDocuments(userId: string, projectId: string): Promise<Kept<DocumentSummary[]> | null> {
    return this.readJson(this.keyOf(userId, `documents:${projectId}`), userId);
  }

  // ---- Revisions ------------------------------------------------------------------------------

  private revisionName = (t: RevisionTarget) => `${t.projectId}:${t.documentId}:${t.revisionId}`;

  /** What the viewer needs to open a revision, without its PDF. */
  saveOpenInfo(userId: string, target: RevisionTarget, info: RevisionOpenInfo): Promise<void> {
    return this.queue(() => this.writeJson(this.keyOf(userId, `open:${this.revisionName(target)}`), userId, info));
  }

  /** Whether the PDF whose hash is `sha256` is kept for `target`. */
  async hasFile(userId: string, target: RevisionTarget, sha256: string): Promise<boolean> {
    const index = await this.readIndex(userId);
    return index.some((e) => e.key === this.keyOf(userId, `file:${this.revisionName(target)}:${sha256}`));
  }

  /** Keeps a revision's PDF, dropping the oldest ones past the limits. A PDF over the limit is not kept. */
  saveFile(userId: string, target: RevisionTarget, sha256: string, bytes: ArrayBuffer): Promise<void> {
    if (bytes.byteLength > MAX_KEPT_FILE_BYTES) return Promise.resolve();
    return this.queue(async () => {
      const key = this.keyOf(userId, `file:${this.revisionName(target)}:${sha256}`);
      await this.write(key, userId, new Uint8Array(bytes));
      // Newest first: the one just kept leads, and the rest stay in the order they were kept.
      const index = [{ key, at: this.now(), size: bytes.byteLength }, ...(await this.readIndex(userId)).filter((e) => e.key !== key)];
      let total = 0;
      const kept: FileIndexEntry[] = [];
      for (const entry of index) {
        total += entry.size;
        if (kept.length < MAX_KEPT_FILES && total <= MAX_KEPT_FILE_BYTES) kept.push(entry);
        else await this.backend.delete(entry.key);
      }
      await this.writeJson(this.keyOf(userId, 'files'), userId, kept);
    });
  }

  private async readIndex(userId: string): Promise<FileIndexEntry[]> {
    return (await this.readJson<FileIndexEntry[]>(this.keyOf(userId, 'files'), userId))?.data ?? [];
  }

  /** A revision opened before: what the viewer needs, and the PDF. Null unless both were kept for `userId`. */
  async loadRevision(userId: string, target: RevisionTarget): Promise<KeptRevision | null> {
    const info = await this.readJson<RevisionOpenInfo>(this.keyOf(userId, `open:${this.revisionName(target)}`), userId);
    if (!info) return null;
    const key = this.keyOf(userId, `file:${this.revisionName(target)}:${info.data.revision.fileSha256}`);
    const file = await this.read(key, userId);
    if (!file) return null;
    const bytes = file.payload.slice().buffer;
    return { info: info.data, bytes, at: file.at };
  }

  // ---- Forgetting -----------------------------------------------------------------------------

  /** Drops everything kept for `userId`, and who was signed in if it was them. */
  forget(userId: string): Promise<void> {
    return this.queue(async () => {
      const prefix = this.prefix(userId);
      for (const key of await this.backend.keys()) if (key.startsWith(prefix)) await this.backend.delete(key);
      const who = await this.read(this.whoKey(), null);
      if (who?.userId === userId) await this.backend.delete(this.whoKey());
    });
  }

  /** Drops everything on this server kept for anyone but `userId`. */
  forgetOthers(userId: string): Promise<void> {
    return this.queue(async () => {
      const own = this.prefix(userId);
      const mine = `${this.origin}|`;
      for (const key of await this.backend.keys()) {
        if (key.startsWith(mine) && !key.startsWith(own) && key !== this.whoKey()) await this.backend.delete(key);
      }
    });
  }
}
