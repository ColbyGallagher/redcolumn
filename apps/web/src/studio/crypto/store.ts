import { newIdentity, type Identity, type SessionSecret } from './keys';

/**
 * Where encryption keys are kept in this browser:
 *
 * - this person's identity, in IndexedDB as non-extractable keys: page scripts can use them while
 *   the app is open but cannot copy them out;
 * - each encrypted session's link secret and the later keys unwrapped for this person, in IndexedDB
 *   (migrated out of localStorage from older builds);
 * - a host's own keys for a session, in the host's app folder (not the shared session folder), so
 *   the host can manage the session from another browser too, with an IndexedDB fallback.
 */

const DB = 'nb-keys';
const DB_VERSION = 2;
const STORE = 'identity';
const SECRETS_STORE = 'secrets';
const HOST_KEYS_STORE = 'hostKeys';

let mine: Promise<Identity> | null = null;
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      if (!db.objectStoreNames.contains(SECRETS_STORE)) db.createObjectStore(SECRETS_STORE);
      if (!db.objectStoreNames.contains(HOST_KEYS_STORE)) db.createObjectStore(HOST_KEYS_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

async function idbGet<T>(store: string, key: string): Promise<T | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const db = await openDb();
    return await new Promise<T | null>((resolve, reject) => {
      const req = db.transaction(store).objectStore(store).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function idbPut(store: string, key: string, value: unknown): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Kept in memory for this visit only.
  }
}

async function idbDelete(store: string, key: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore storage errors.
  }
}

/** One-time migration of legacy localStorage entries into IndexedDB, then removing them from localStorage. */
function takeLegacyLocal<T>(storageKey: string): Record<string, T> | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    localStorage.removeItem(storageKey);
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, T>) : null;
  } catch {
    return null;
  }
}

/** This browser's identity, made on first use. Kept in memory where IndexedDB is not available. */
export function myIdentity(): Promise<Identity> {
  mine ??= (async () => {
    if (typeof indexedDB === 'undefined') return newIdentity();
    try {
      const db = await openDb();
      const saved = await new Promise<Identity | undefined>((resolve, reject) => {
        const req = db.transaction(STORE).objectStore(STORE).get('me');
        req.onsuccess = () => resolve(req.result as Identity | undefined);
        req.onerror = () => reject(req.error);
      });
      if (saved?.sign && saved.dh && saved.pub && saved.fp) return saved;
      const id = await newIdentity();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(id, 'me');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return id;
    } catch {
      return newIdentity();
    }
  })();
  return mine;
}

const LEGACY_SECRETS_KEY = 'nb.drive.secrets';

/** An encrypted session's keys as this browser knows them. */
export interface KnownKeys extends SessionSecret {
  /** Later session keys, by epoch, as base64url. */
  epochs?: Record<string, string>;
}

const memSecrets = new Map<string, KnownKeys>();

async function migrateLegacySecrets(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const legacy = takeLegacyLocal<KnownKeys>(LEGACY_SECRETS_KEY);
  if (!legacy) return;
  for (const [id, keys] of Object.entries(legacy)) {
    if (!memSecrets.has(id)) memSecrets.set(id, keys);
    await idbPut(SECRETS_STORE, id, keys);
  }
}

export async function sessionKeys(sessionId: string): Promise<KnownKeys | null> {
  if (typeof indexedDB === 'undefined') return null;
  await migrateLegacySecrets();
  const cached = memSecrets.get(sessionId);
  if (cached) return cached;
  const stored = await idbGet<KnownKeys>(SECRETS_STORE, sessionId);
  if (stored) memSecrets.set(sessionId, stored);
  return stored;
}

export function rememberSessionKeys(sessionId: string, keys: KnownKeys): Promise<void> {
  if (typeof indexedDB === 'undefined') return Promise.resolve();
  const before = memSecrets.get(sessionId);
  // A different link secret for the same folder replaces what was known, epochs included.
  const epochs = before && before.key === keys.key && before.host === keys.host ? { ...before.epochs, ...keys.epochs } : keys.epochs;
  const next: KnownKeys = { key: keys.key, host: keys.host, ...(epochs ? { epochs } : {}) };
  memSecrets.set(sessionId, next);
  return idbPut(SECRETS_STORE, sessionId, next);
}

export function forgetSessionKeys(sessionId: string): Promise<void> {
  memSecrets.delete(sessionId);
  return idbDelete(SECRETS_STORE, sessionId);
}

/** A host's keys for one session: its identity (private keys) and every session key it made. */
export interface HostKeys {
  sign: JsonWebKey;
  dh: JsonWebKey;
  epochs: Record<string, string>;
}

/** Where a host's keys are kept; the default is the host's app folder, then this browser. */
export interface HostKeyStore {
  load(sessionId: string): Promise<HostKeys | null>;
  save(sessionId: string, keys: HostKeys): Promise<void>;
}

const HOST_FILE = 'session-host-keys.json';
const LEGACY_HOST_LOCAL = 'nb.drive.hostKeys';
const memHostKeys = new Map<string, HostKeys>();

async function migrateLegacyHostKeys(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const legacy = takeLegacyLocal<HostKeys>(LEGACY_HOST_LOCAL);
  if (!legacy) return;
  for (const [id, keys] of Object.entries(legacy)) {
    if (!memHostKeys.has(id)) memHostKeys.set(id, keys);
    await idbPut(HOST_KEYS_STORE, id, keys);
  }
}

/** Keeps host keys in a file in the host's own app folder (and in this browser, for when that cannot be read). */
export function appFolderHostKeys(api: { readAppFile?(name: string): Promise<string | null>; writeAppFile?(name: string, text: string): Promise<void> }): HostKeyStore {
  return {
    async load(sessionId) {
      if (typeof indexedDB !== 'undefined') {
        await migrateLegacyHostKeys();
        const here = memHostKeys.get(sessionId) ?? (await idbGet<HostKeys>(HOST_KEYS_STORE, sessionId));
        if (here) {
          memHostKeys.set(sessionId, here);
          return here;
        }
      }
      if (!api.readAppFile) return null;
      const text = await api.readAppFile(HOST_FILE).catch(() => null);
      const all = text ? (JSON.parse(text) as Record<string, HostKeys>) : {};
      return all[sessionId] ?? null;
    },
    async save(sessionId, keys) {
      if (typeof indexedDB !== 'undefined') {
        memHostKeys.set(sessionId, keys);
        await idbPut(HOST_KEYS_STORE, sessionId, keys);
      }
      if (!api.readAppFile || !api.writeAppFile) return;
      const text = await api.readAppFile(HOST_FILE).catch(() => null);
      const all = text ? (JSON.parse(text) as Record<string, HostKeys>) : {};
      await api.writeAppFile(HOST_FILE, JSON.stringify({ ...all, [sessionId]: keys }));
    },
  };
}
