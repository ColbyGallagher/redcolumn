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
  load(): Promise<{ folder: FolderRecord; bytes: number }[]>;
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
    await fs.writeFile(tmp, bytes);
    await fs.rename(tmp, file);
  };
  return {
    async load() {
      await fs.mkdir(dir, { recursive: true });
      const out: { folder: FolderRecord; bytes: number }[] = [];
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !TOKEN.test(entry.name)) continue;
        try {
          const folder = JSON.parse(await fs.readFile(path.join(dir, entry.name, 'folder.json'), 'utf8')) as FolderRecord;
          out.push({ folder, bytes: folder.files.reduce((n, f) => n + f.size, 0) });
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
  /** All files of all folders together. */
  maxTotalBytes: number;
  maxFolders: number;
  maxFilesPerFolder: number;
}

export const DEFAULT_LIMITS: StoreLimits = {
  maxFileBytes: 200 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024 * 1024,
  maxFolders: 10_000,
  maxFilesPerFolder: 20_000,
};

/** The most a file's properties may hold, as JSON. */
export const MAX_PROPS_BYTES = 8 * 1024;

/** A folder as one caller reaches it: through its write or read token. */
export interface Access {
  folder: FolderRecord;
  canWrite: boolean;
}

export class RelayStore {
  private folders = new Map<string, FolderRecord>();
  private byCap = new Map<string, Access>();
  private sizes = new Map<string, number>();
  private total = 0;
  /** Each folder's changes run one after another, so its record is never written from two states. */
  private queues = new Map<string, Promise<unknown>>();
  private readonly backing: Backing;
  readonly limits: StoreLimits;

  constructor(backing: Backing, limits: Partial<StoreLimits> = {}) {
    this.backing = backing;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  async load() {
    for (const { folder, bytes } of await this.backing.load()) this.index(folder, bytes);
  }

  private index(folder: FolderRecord, bytes: number) {
    this.folders.set(folder.id, folder);
    this.byCap.set(folder.writeCap, { folder, canWrite: true });
    this.byCap.set(folder.readCap, { folder, canWrite: false });
    this.sizes.set(folder.id, bytes);
    this.total += bytes;
  }

  /** Runs after the folder's earlier changes; refused if one of them ended the session (a write then would bring it back on disk). */
  private serial<T>(folder: FolderRecord, job: () => Promise<T>): Promise<T> {
    const live = () => {
      if (this.folders.get(folder.id) !== folder) throw new RelayError(404, 'No such session on this relay.');
      return job();
    };
    const run = (this.queues.get(folder.id) ?? Promise.resolve()).then(live, live);
    this.queues.set(folder.id, run.catch(() => {}));
    return run;
  }

  /** The folder a token opens, or a 404 (the same for a wrong token and a deleted folder). */
  open(cap: string): Access {
    const access = TOKEN.test(cap) ? this.byCap.get(cap) : undefined;
    if (!access) throw new RelayError(404, 'No such session on this relay.');
    return access;
  }

  private writable(cap: string, keyHash: string | null): FolderRecord {
    const { folder, canWrite } = this.open(cap);
    if (!keyHash) throw new RelayError(401, 'Writes need a client key.');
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

  /** `size` is the whole file, `more` what it adds to the relay (a replacement adds only the growth). */
  private room(size: number, more: number) {
    if (size > this.limits.maxFileBytes) throw new RelayError(413, 'That file is larger than this relay accepts.');
    if (this.total + more > this.limits.maxTotalBytes) throw new RelayError(507, 'The relay is out of space.');
  }

  private grow(folderId: string, delta: number) {
    this.sizes.set(folderId, (this.sizes.get(folderId) ?? 0) + delta);
    this.total += delta;
  }

  async createFolder(name: string, keyHash: string): Promise<FolderRecord> {
    if (this.folders.size >= this.limits.maxFolders) throw new RelayError(507, 'This relay holds as many sessions as it allows.');
    const folder: FolderRecord = { id: newToken(), name: name.slice(0, 200), owner: keyHash, writeCap: newToken(), readCap: newToken(), createdTime: new Date().toISOString(), files: [] };
    await this.backing.saveFolder(folder);
    this.index(folder, 0);
    return folder;
  }

  async createFile(cap: string, keyHash: string | null, name: string, mimeType: string, properties: Record<string, string>, bytes: Uint8Array): Promise<FileRecord> {
    const folder = this.writable(cap, keyHash);
    return this.serial(folder, async () => {
      if (folder.files.length >= this.limits.maxFilesPerFolder) throw new RelayError(507, 'This session holds as many files as the relay allows.');
      this.room(bytes.byteLength, bytes.byteLength);
      const f: FileRecord = { id: newToken(), name: name.slice(0, 255), mimeType, version: 1, size: bytes.byteLength, createdTime: new Date().toISOString(), properties, owner: keyHash! };
      await this.backing.writeBlob(folder.id, f.id, bytes);
      folder.files.push(f);
      this.grow(folder.id, f.size);
      await this.backing.saveFolder(folder);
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
    return this.serial(folder, async () => {
      const f = this.file(folder, fileId);
      this.mayChange(folder, f, keyHash!);
      this.room(bytes.byteLength, Math.max(0, bytes.byteLength - f.size));
      await this.backing.writeBlob(folder.id, f.id, bytes);
      this.grow(folder.id, bytes.byteLength - f.size);
      f.size = bytes.byteLength;
      f.version++;
      await this.backing.saveFolder(folder);
      return f;
    });
  }

  async setProperties(cap: string, keyHash: string | null, fileId: string, properties: Record<string, string>): Promise<FileRecord> {
    const folder = this.writable(cap, keyHash);
    return this.serial(folder, async () => {
      const f = this.file(folder, fileId);
      this.mayChange(folder, f, keyHash!);
      const merged = { ...f.properties, ...properties };
      // Each change is small, but they add up: the whole set has the same limit.
      if (JSON.stringify(merged).length > MAX_PROPS_BYTES) throw new RelayError(400, 'Too many properties.');
      f.properties = merged;
      f.version++;
      await this.backing.saveFolder(folder);
      return f;
    });
  }

  async deleteFile(cap: string, keyHash: string | null, fileId: string): Promise<void> {
    const folder = this.writable(cap, keyHash);
    await this.serial(folder, async () => {
      const f = this.file(folder, fileId);
      this.mayChange(folder, f, keyHash!);
      folder.files = folder.files.filter((x) => x !== f);
      await this.backing.saveFolder(folder);
      await this.backing.deleteBlob(folder.id, f.id);
      this.grow(folder.id, -f.size);
    });
  }

  /** Removes a folder and its files; only its owner may. */
  async deleteFolder(cap: string, keyHash: string | null): Promise<FolderRecord> {
    const { folder } = this.open(cap);
    if (!keyHash || folder.owner !== keyHash) throw new RelayError(403, 'Only the host can end the session.');
    return this.serial(folder, async () => {
      this.byCap.delete(folder.writeCap);
      this.byCap.delete(folder.readCap);
      this.folders.delete(folder.id);
      this.total -= this.sizes.get(folder.id) ?? 0;
      this.sizes.delete(folder.id);
      await this.backing.deleteFolder(folder.id);
      return folder;
    });
  }

  get folderCount() {
    return this.folders.size;
  }

  get totalBytes() {
    return this.total;
  }
}
