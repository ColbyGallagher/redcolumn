import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * What the relay keeps: folders of opaque files. A Live Session is one folder; its files are the
 * session's manifest, documents, seats and Yjs room files, end-to-end encrypted by the app, so the
 * relay holds ciphertext plus the few plain properties the app needs to find files (their role,
 * the attendee's display name and where they are looking).
 *
 * A folder is reached only by a capability: an unguessable token in the invite link. Its write
 * token lets people add files; its read token only lets them look. Who made a file is the hash of
 * the private key their browser sends with each write, so a file can be changed or deleted only by
 * the browser that made it (or the folder's owner): attendees cannot overwrite each other.
 */

export interface FileRecord {
  id: string;
  name: string;
  mimeType: string;
  version: number;
  size: number;
  createdTime: string;
  properties: Record<string, string>;
  /** SHA-256 of the key of the browser that made it. */
  owner: string;
}

export interface FolderRecord {
  id: string;
  name: string;
  owner: string;
  writeCap: string;
  readCap: string;
  createdTime: string;
  files: FileRecord[];
}

/** 128 random bits, base64url (22 characters). */
export const newToken = () => randomBytes(16).toString('base64url');
export const TOKEN = /^[\w-]{22}$/;
export const hashKey = (key: string) => createHash('sha256').update(key).digest('base64url');

/** Where blobs and folder records live: memory (tests, `--memory`) or a data directory. */
export interface Backing {
  load(): Promise<FolderRecord[]>;
  saveFolder(folder: FolderRecord): Promise<void>;
  deleteFolder(folderId: string): Promise<void>;
  readBlob(folderId: string, fileId: string): Promise<Uint8Array | null>;
  writeBlob(folderId: string, fileId: string, bytes: Uint8Array): Promise<void>;
  deleteBlob(folderId: string, fileId: string): Promise<void>;
}

export function memoryBacking(): Backing {
  const blobs = new Map<string, Uint8Array>();
  const key = (f: string, id: string) => `${f}/${id}`;
  return {
    async load() {
      return [];
    },
    async saveFolder() {},
    async deleteFolder(folderId) {
      for (const k of [...blobs.keys()]) if (k.startsWith(`${folderId}/`)) blobs.delete(k);
    },
    async readBlob(f, id) {
      return blobs.get(key(f, id)) ?? null;
    },
    async writeBlob(f, id, bytes) {
      blobs.set(key(f, id), bytes);
    },
    async deleteBlob(f, id) {
      blobs.delete(key(f, id));
    },
  };
}

/** Folders as directories: `<dir>/<folder id>/folder.json` plus one file per blob, written atomically. */
export function diskBacking(dir: string): Backing {
  const folderDir = (id: string) => {
    if (!TOKEN.test(id)) throw new Error('bad folder id');
    return path.join(dir, id);
  };
  const blobPath = (f: string, id: string) => {
    if (!TOKEN.test(id)) throw new Error('bad file id');
    return path.join(folderDir(f), `${id}.bin`);
  };
  const atomic = async (file: string, bytes: Uint8Array | string) => {
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmp, bytes);
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  };
  return {
    async load() {
      await fs.mkdir(dir, { recursive: true });
      const out: FolderRecord[] = [];
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !TOKEN.test(entry.name)) continue;
        try {
          out.push(JSON.parse(await fs.readFile(path.join(dir, entry.name, 'folder.json'), 'utf8')) as FolderRecord);
        } catch {
          // A folder whose record was never finished: skipped (its blobs stay for an operator to look at).
        }
      }
      return out;
    },
    async saveFolder(folder) {
      await fs.mkdir(folderDir(folder.id), { recursive: true });
      await atomic(path.join(folderDir(folder.id), 'folder.json'), JSON.stringify(folder));
    },
    async deleteFolder(folderId) {
      await fs.rm(folderDir(folderId), { recursive: true, force: true });
    },
    async readBlob(f, id) {
      try {
        return new Uint8Array(await fs.readFile(blobPath(f, id)));
      } catch {
        return null;
      }
    },
    async writeBlob(f, id, bytes) {
      await fs.mkdir(folderDir(f), { recursive: true });
      await atomic(blobPath(f, id), bytes);
    },
    async deleteBlob(f, id) {
      await fs.rm(blobPath(f, id), { force: true });
    },
  };
}

export class RelayError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface StoreLimits {
  /** Largest single file. */
  maxFileBytes: number;
  /** All files of all folders together, their metadata included (see `metaBytes`). */
  maxTotalBytes: number;
  maxFolders: number;
  maxFilesPerFolder: number;
  /** One folder's files and their metadata together. */
  maxBytesPerFolder: number;
  /** One folder's metadata alone: it is held in memory and rewritten in full to folder.json on every change. */
  maxMetaBytesPerFolder: number;
  /** A folder nobody has reached for this long (milliseconds) is ended by `sweep`; 0 keeps folders for ever. */
  sessionTtlMs: number;
  /** Changes one folder may have waiting (each can hold a whole upload in memory); past it a change is refused as busy. */
  maxQueuedPerFolder: number;
}

export const DEFAULT_LIMITS: StoreLimits = {
  maxFileBytes: 200 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024 * 1024,
  maxFolders: 10_000,
  maxFilesPerFolder: 20_000,
  maxBytesPerFolder: 1024 * 1024 * 1024,
  maxMetaBytesPerFolder: 8 * 1024 * 1024,
  sessionTtlMs: 30 * 24 * 3600 * 1000,
  maxQueuedPerFolder: 64,
};

/** The most a file's properties may hold, as UTF-8 JSON. */
export const MAX_PROPS_BYTES = 8 * 1024;
export const MAX_NAME_LENGTH = 255;
export const MAX_MIME_LENGTH = 255;
/** What a file's record costs besides its name, type and properties (ids, owner, times, JSON punctuation). */
export const FILE_OVERHEAD_BYTES = 256;

/** What a file's record weighs, which counts toward the limits like its bytes do, so empty files are not free. */
export function metaBytes(f: Pick<FileRecord, 'name' | 'mimeType' | 'properties'> & Partial<Pick<FileRecord, 'owner'>>): number {
  return FILE_OVERHEAD_BYTES + jsonBytes(f.name) + jsonBytes(f.mimeType) + (f.owner ? jsonBytes(f.owner) : 0) + Buffer.byteLength(JSON.stringify(f.properties));
}

/** A string's size inside folder.json: escaped as JSON writes it (a control character takes 6 bytes), without its quotes. */
const jsonBytes = (s: string) => Buffer.byteLength(JSON.stringify(s)) - 2;

/** The first `max` UTF-16 units of `s`, never ending in half of a surrogate pair. */
export function cut(s: string, max: number): string {
  const t = s.slice(0, max);
  const last = t.charCodeAt(t.length - 1);
  return s.length > max && last >= 0xd800 && last <= 0xdbff ? t.slice(0, -1) : t;
}

/** A client key hash is a SHA-256 digest (43 characters); anything much longer is not one. */
export const MAX_KEY_HASH_LENGTH = 128;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** A plain copy of caller-supplied properties: string values only, prototype-polluting keys dropped. */
export function cleanProperties(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RelayError(400, 'Properties must be an object of strings.');
  const out: Record<string, string> = {};
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const value = (input as Record<string, unknown>)[key];
    if (typeof value !== 'string') throw new RelayError(400, 'Properties must be an object of strings.');
    out[key] = value;
  }
  return out;
}

const propsTooBig = (props: Record<string, string>) => Buffer.byteLength(JSON.stringify(props), 'utf8') > MAX_PROPS_BYTES;

/** A folder as one caller reaches it: through its write or read token. */
export interface Access {
  folder: FolderRecord;
  canWrite: boolean;
}

export interface StoreOptions {
  /** The clock, in milliseconds (tests pass their own). */
  now?: () => number;
}

export class RelayStore {
  private folders = new Map<string, FolderRecord>();
  private byCap = new Map<string, Access>();
  /** Files and metadata of each folder, in bytes. */
  private sizes = new Map<string, number>();
  /** When each folder was last reached. */
  private touched = new Map<string, number>();
  /** Folders being ended by their owner, so a repeated request shares the first one instead of queueing again. */
  private ending = new Map<string, Promise<FolderRecord>>();
  private total = 0;
  /** Each folder's changes run one after another, so its record is never written from two states. An entry exists only while changes are waiting or running. */
  private queues = new Map<string, { tail: Promise<unknown>; pending: number }>();
  private readonly backing: Backing;
  private readonly now: () => number;
  readonly limits: StoreLimits;

  constructor(backing: Backing, limits: Partial<StoreLimits> = {}, options: StoreOptions = {}) {
    this.backing = backing;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = options.now ?? Date.now;
  }

  async load() {
    for (const folder of await this.backing.load()) {
      // A restart is not a visit: an idle folder keeps the age it had, or restarts more often than the TTL would keep it for ever.
      const created = Date.parse(folder.createdTime);
      this.index(folder, folder.files.reduce((n, f) => n + f.size + metaBytes(f), 0), Number.isFinite(created) ? Math.min(created, this.now()) : this.now());
    }
  }

  private index(folder: FolderRecord, bytes: number, touchedAt = this.now()) {
    this.folders.set(folder.id, folder);
    this.byCap.set(folder.writeCap, { folder, canWrite: true });
    this.byCap.set(folder.readCap, { folder, canWrite: false });
    this.sizes.set(folder.id, bytes);
    this.touched.set(folder.id, touchedAt);
    this.total += bytes;
  }

  private unindex(folder: FolderRecord) {
    this.byCap.delete(folder.writeCap);
    this.byCap.delete(folder.readCap);
    this.folders.delete(folder.id);
    this.touched.delete(folder.id);
    this.total -= this.sizes.get(folder.id) ?? 0;
    this.sizes.delete(folder.id);
  }

  /**
   * Runs after the folder's earlier changes; refused if one of them ended the session (a write then would bring it back on disk).
   * At most `maxQueuedPerFolder` changes wait per folder (`urgent` ones, which end the session, are exempt): each can hold an upload in memory.
   */
  private serial<T>(folder: FolderRecord, job: () => Promise<T>, urgent = false): Promise<T> {
    const queue = this.queues.get(folder.id) ?? { tail: Promise.resolve(), pending: 0 };
    if (queue.pending >= this.limits.maxQueuedPerFolder && !urgent) return Promise.reject(new RelayError(503, 'This session is busy: try again in a moment.'));
    const live = () => {
      if (this.folders.get(folder.id) !== folder) throw new RelayError(404, 'No such session on this relay.');
      return job();
    };
    queue.pending++;
    this.queues.set(folder.id, queue);
    const run = queue.tail.then(live, live);
    // Registered before the caller's own continuation, so the entry is gone when the caller sees the result.
    const settled = () => {
      if (--queue.pending === 0 && this.queues.get(folder.id) === queue) this.queues.delete(folder.id);
    };
    queue.tail = run.then(settled, settled);
    return run;
  }

  /** The folder a token opens, or a 404 (the same for a wrong token and a deleted folder). */
  open(cap: string): Access {
    const access = TOKEN.test(cap) ? this.byCap.get(cap) : undefined;
    if (!access) throw new RelayError(404, 'No such session on this relay.');
    this.touched.set(access.folder.id, this.now());
    return access;
  }

  // Keys are SHA-256 hashes of high-entropy browser keys, so comparing them with !== is fine: there is no secret to recover from timing.
  private writable(cap: string, keyHash: string | null): FolderRecord {
    const { folder, canWrite } = this.open(cap);
    if (!keyHash) throw new RelayError(401, 'Writes need a client key.');
    if (keyHash.length > MAX_KEY_HASH_LENGTH) throw new RelayError(400, 'That client key is not valid.');
    if (!canWrite && folder.owner !== keyHash) throw new RelayError(403, 'This link can only view the session.');
    return folder;
  }

  private file(folder: FolderRecord, fileId: string): FileRecord {
    const f = folder.files.find((x) => x.id === fileId);
    if (!f) throw new RelayError(404, 'No such file.');
    return f;
  }

  /** Only the browser that made a file, or the folder's owner, may change or delete it. */
  private mayChange(folder: FolderRecord, f: FileRecord, keyHash: string) {
    if (f.owner !== keyHash && folder.owner !== keyHash) throw new RelayError(403, 'Only the attendee who made this file can change it.');
  }

  /**
   * `fileBytes` is the size of the file's content (it must be within the single-file limit), `more` what the change
   * adds to the relay and to this folder, content and metadata together; `moreMeta` what it adds to the folder's metadata.
   */
  private room(folder: FolderRecord, fileBytes: number, more: number, moreMeta = 0) {
    if (fileBytes > this.limits.maxFileBytes) throw new RelayError(413, 'That file is larger than this relay accepts.');
    if (more <= 0) return;
    if (this.total + more > this.limits.maxTotalBytes) throw new RelayError(507, 'The relay is out of space.');
    if ((this.sizes.get(folder.id) ?? 0) + more > this.limits.maxBytesPerFolder) throw new RelayError(507, 'This session is out of space.');
    if (moreMeta > 0 && folder.files.reduce((n, f) => n + metaBytes(f), 0) + moreMeta > this.limits.maxMetaBytesPerFolder) {
      throw new RelayError(507, 'This session holds as much file information as the relay allows.');
    }
  }

  private grow(folderId: string, delta: number) {
    this.sizes.set(folderId, (this.sizes.get(folderId) ?? 0) + delta);
    this.total += delta;
  }

  async createFolder(name: string, keyHash: string): Promise<FolderRecord> {
    if (!keyHash || typeof keyHash !== 'string' || keyHash.length > MAX_KEY_HASH_LENGTH) throw new RelayError(400, 'A session needs a client key.');
    if (this.folders.size >= this.limits.maxFolders) throw new RelayError(507, 'This relay holds as many sessions as it allows.');
    const folder: FolderRecord = { id: newToken(), name: cut(name, 200), owner: keyHash, writeCap: newToken(), readCap: newToken(), createdTime: new Date(this.now()).toISOString(), files: [] };
    // The slot is taken before the first await, so concurrent calls cannot all pass the check above. Nobody knows the tokens yet.
    this.index(folder, 0);
    // Saved in the folder's own queue, so a sweep cannot end it half-written and leave its directory behind.
    return this.serial(
      folder,
      async () => {
        try {
          await this.backing.saveFolder(folder);
        } catch (err) {
          this.unindex(folder);
          throw err;
        }
        // Being made is being reached: a slow save must not use up the session's time.
        this.touched.set(folder.id, this.now());
        return folder;
      },
      true,
    );
  }

  async createFile(cap: string, keyHash: string | null, name: string, mimeType: string, properties: Record<string, string>, bytes: Uint8Array): Promise<FileRecord> {
    const folder = this.writable(cap, keyHash);
    const props = cleanProperties(properties);
    if (propsTooBig(props)) throw new RelayError(400, 'Too many properties.');
    // Before queueing: an oversized upload must not hold a queue slot (and its buffer) while earlier changes finish.
    this.room(folder, bytes.byteLength, 0);
    return this.serial(folder, async () => {
      if (folder.files.length >= this.limits.maxFilesPerFolder) throw new RelayError(507, 'This session holds as many files as the relay allows.');
      const f: FileRecord = { id: newToken(), name: cut(name, MAX_NAME_LENGTH), mimeType: cut(mimeType, MAX_MIME_LENGTH), version: 1, size: bytes.byteLength, createdTime: new Date(this.now()).toISOString(), properties: props, owner: keyHash! };
      const meta = metaBytes(f);
      this.room(folder, f.size, f.size + meta, meta);
      // The room is taken now, so other folders' changes cannot also claim it while this one waits on the disk.
      this.grow(folder.id, f.size + meta);
      try {
        await this.backing.writeBlob(folder.id, f.id, bytes);
        folder.files.push(f);
        try {
          await this.backing.saveFolder(folder);
        } catch (err) {
          folder.files.pop();
          await this.backing.deleteBlob(folder.id, f.id).catch(() => {});
          throw err;
        }
      } catch (err) {
        this.grow(folder.id, -(f.size + meta));
        throw err;
      }
      return f;
    });
  }

  async read(cap: string, fileId: string): Promise<{ file: FileRecord; bytes: Uint8Array }> {
    const { folder } = this.open(cap);
    const file = this.file(folder, fileId);
    const bytes = await this.backing.readBlob(folder.id, fileId);
    if (!bytes) throw new RelayError(404, 'No such file.');
    return { file, bytes };
  }

  async replace(cap: string, keyHash: string | null, fileId: string, bytes: Uint8Array): Promise<FileRecord> {
    const folder = this.writable(cap, keyHash);
    this.room(folder, bytes.byteLength, 0);
    return this.serial(folder, async () => {
      const f = this.file(folder, fileId);
      this.mayChange(folder, f, keyHash!);
      const delta = bytes.byteLength - f.size;
      this.room(folder, bytes.byteLength, delta);
      const before = { size: f.size, version: f.version };
      f.size = bytes.byteLength;
      f.version++;
      this.grow(folder.id, delta);
      const undo = () => {
        f.size = before.size;
        f.version = before.version;
        this.grow(folder.id, -delta);
      };
      // The record goes first: if it cannot be saved the old bytes are still there, untouched.
      try {
        await this.backing.saveFolder(folder);
      } catch (err) {
        undo();
        throw err;
      }
      try {
        await this.backing.writeBlob(folder.id, f.id, bytes);
      } catch (err) {
        undo();
        await this.backing.saveFolder(folder).catch(() => {});
        throw err;
      }
      return f;
    });
  }

  async setProperties(cap: string, keyHash: string | null, fileId: string, properties: Record<string, string>): Promise<FileRecord> {
    const folder = this.writable(cap, keyHash);
    const added = cleanProperties(properties);
    return this.serial(folder, async () => {
      const f = this.file(folder, fileId);
      this.mayChange(folder, f, keyHash!);
      const merged = { ...f.properties, ...added };
      // Each change is small, but they add up: the whole set has the same limit.
      if (propsTooBig(merged)) throw new RelayError(400, 'Too many properties.');
      const delta = Buffer.byteLength(JSON.stringify(merged)) - Buffer.byteLength(JSON.stringify(f.properties));
      this.room(folder, f.size, delta, delta);
      const before = { properties: f.properties, version: f.version };
      f.properties = merged;
      f.version++;
      this.grow(folder.id, delta);
      try {
        await this.backing.saveFolder(folder);
      } catch (err) {
        f.properties = before.properties;
        f.version = before.version;
        this.grow(folder.id, -delta);
        throw err;
      }
      return f;
    });
  }

  async deleteFile(cap: string, keyHash: string | null, fileId: string): Promise<void> {
    const folder = this.writable(cap, keyHash);
    await this.serial(folder, async () => {
      const f = this.file(folder, fileId);
      this.mayChange(folder, f, keyHash!);
      const files = folder.files;
      folder.files = files.filter((x) => x !== f);
      try {
        await this.backing.saveFolder(folder);
      } catch (err) {
        folder.files = files;
        throw err;
      }
      this.grow(folder.id, -(f.size + metaBytes(f)));
      // The record is gone; a blob that cannot be removed now is only wasted disk.
      await this.backing.deleteBlob(folder.id, f.id).catch(() => {});
    });
  }

  /** Removes a folder and its files; only its owner may. */
  async deleteFolder(cap: string, keyHash: string | null): Promise<FolderRecord> {
    const { folder } = this.open(cap);
    if (!keyHash || folder.owner !== keyHash) throw new RelayError(403, 'Only the host can end the session.');
    // A second request while the first is running is the same request: it shares its result instead of queueing another change.
    const running = this.ending.get(folder.id);
    if (running) return running;
    const ended = this.serial(folder, () => this.remove(folder), true).finally(() => {
      if (this.ending.get(folder.id) === ended) this.ending.delete(folder.id);
    });
    this.ending.set(folder.id, ended);
    return ended;
  }

  private async remove(folder: FolderRecord): Promise<FolderRecord> {
    this.unindex(folder);
    await this.backing.deleteFolder(folder.id);
    return folder;
  }

  /** Ends the folders nobody has reached for `sessionTtlMs`; returns how many. Run it now and then (the server does, on a timer). */
  async sweep(): Promise<number> {
    const ttl = this.limits.sessionTtlMs;
    if (!(ttl > 0)) return 0;
    let ended = 0;
    for (const [id, at] of [...this.touched]) {
      const folder = this.folders.get(id);
      if (!folder || this.now() - at < ttl) continue;
      const gone = await this.serial(
        folder,
        async () => {
          // Reached while it waited: keep it.
          if (this.now() - (this.touched.get(id) ?? 0) < ttl) return false;
          await this.remove(folder);
          return true;
        },
        true,
      ).catch(() => false);
      if (gone) ended++;
    }
    return ended;
  }

  get folderCount() {
    return this.folders.size;
  }

  get totalBytes() {
    return this.total;
  }

  /** Folders with changes waiting or running (for tests and monitoring: it must fall back to 0). */
  get queueCount() {
    return this.queues.size;
  }
}
