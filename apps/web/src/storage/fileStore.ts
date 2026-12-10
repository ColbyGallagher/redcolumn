import { msg } from '@nb/i18n';
/**
 * On-device PDF library backed by the Origin Private File System. File contents are stored by the
 * SHA-256 of their bytes, so re-opening the same file finds its existing entry and markups. Each
 * entry also has a stable `id` that survives edits to the file (page operations change its bytes);
 * markups are kept by that id.
 */

import { openLocal, sealLocal } from './localCrypto';
import { isDerivedDraftId } from '../review/derivedDrafts';
import { searchIndex } from '../search/index/client';

export interface StoredFile {
  /** Stable document id: the hash of the file as first added. */
  id: string;
  /** Hash of the current contents. */
  hash: string;
  name: string;
  size: number;
  addedAt: number;
  lastOpenedAt: number;
  /** Earlier versions kept on the device (Slip Sheet, Restore), newest first. */
  revisions?: FileRevision[];
  /** A template: File › New PDF from Template starts new documents from a copy of it. */
  template?: boolean;
  /** Taken off the recent files list (Remove from Recents, Clear Recents) until it is opened again. */
  recentHidden?: boolean;
}

/** A kept earlier version of a document's contents. */
export interface FileRevision {
  hash: string;
  size: number;
  savedAt: number;
  /** What replaced it, e.g. "Before Slip Sheet: A-101, A-102". */
  note: string;
}

const INDEX_FILE = 'index.json';
const FILES_DIR = 'files';

async function root() {
  return navigator.storage.getDirectory();
}

async function filesDir() {
  return (await root()).getDirectoryHandle(FILES_DIR, { create: true });
}

async function readIndex(): Promise<StoredFile[]> {
  try {
    const handle = await (await root()).getFileHandle(INDEX_FILE);
    const raw = await openLocal(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
    const entries = JSON.parse(new TextDecoder().decode(raw)) as (Omit<StoredFile, 'id'> & { id?: string })[];
    // Entries from before ids existed keep their hash as their id, so their markups stay attached.
    return entries.map((e) => ({ ...e, id: e.id ?? e.hash }));
  } catch {
    return [];
  }
}

async function writeIndex(entries: StoredFile[]) {
  const handle = await (await root()).getFileHandle(INDEX_FILE, { create: true });
  const w = await handle.createWritable();
  await w.write((await sealLocal(new TextEncoder().encode(JSON.stringify(entries)))) as Uint8Array<ArrayBuffer>);
  await w.close();
}

/** Serializes index read-modify-write cycles so concurrent calls do not drop entries. */
let indexLock: Promise<unknown> = Promise.resolve();
function updateIndex<T>(fn: (entries: StoredFile[]) => { entries: StoredFile[]; result: T }): Promise<T> {
  const run = indexLock.then(async () => {
    const { entries, result } = fn(await readIndex());
    await writeIndex(entries);
    return result;
  });
  indexLock = run.catch(() => undefined);
  return run;
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Most recently opened first. */
export async function listFiles(): Promise<StoredFile[]> {
  return (await readIndex()).sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
}

async function writeBlob(hash: string, bytes: ArrayBuffer) {
  const dir = await filesDir();
  try {
    await dir.getFileHandle(`${hash}.pdf`);
    return;
  } catch {
    // Not stored yet.
  }
  const handle = await dir.getFileHandle(`${hash}.pdf`, { create: true });
  const w = await handle.createWritable();
  await w.write((await sealLocal(new Uint8Array(bytes))) as Uint8Array<ArrayBuffer>);
  await w.close();
}

/** The hash a file's entry has for `bytes`. */
export const contentHash = sha256;

/**
 * Stores `bytes` (no-op if already stored) and marks it as just opened. With `id` (assigned by an
 * embedding host) the entry is the one with that id, made if there is none; an entry that has other
 * contents keeps them, since its markups and any open tab go with those: compare the result's hash
 * with {@link contentHash} and bring the new contents in as a change to the document.
 */
export async function saveFile(name: string, bytes: ArrayBuffer, id?: string): Promise<StoredFile> {
  const hash = await sha256(bytes);
  await writeBlob(hash, bytes);
  const now = Date.now();
  const entry = await updateIndex((entries) => {
    // A draft of a server revision stays its own: opening the same PDF from disk is not opening the draft.
    const existing = entries.find((e) => (id ? e.id === id : e.hash === hash && !isDerivedDraftId(e.id)));
    const entry: StoredFile = existing
      ? { ...existing, name, lastOpenedAt: now, recentHidden: undefined }
      : { id: id ?? hash, hash, name, size: bytes.byteLength, addedAt: now, lastOpenedAt: now };
    return { entries: [...entries.filter((e) => e.id !== entry.id), entry], result: entry };
  });
  if (entry.hash !== hash) await dropIfUnused(hash);
  return entry;
}

/**
 * Replaces a document's contents (after page operations), keeping its id and markups. The old
 * contents are deleted unless another entry still uses them.
 */
export async function replaceFileContent(id: string, bytes: ArrayBuffer): Promise<StoredFile> {
  const hash = await sha256(bytes);
  await writeBlob(hash, bytes);
  let oldHash: string | null = null;
  const entry = await updateIndex((entries) => {
    const current = entries.find((e) => e.id === id);
    if (!current) throw new Error(msg('Document not found in the library'));
    oldHash = current.hash;
    const next: StoredFile = { ...current, hash, size: bytes.byteLength, lastOpenedAt: Date.now() };
    return { entries: entries.map((e) => (e.id === id ? next : e)), result: next };
  });
  if (oldHash && oldHash !== hash) await dropIfUnused(oldHash);
  return entry;
}

/** Contents held while an open document's undo history can bring them back, with how many hold each. */
const held = new Map<string, number>();

/** Keeps contents stored while something (undo history) may need them, even once no entry uses them. */
export function holdContents(hashes: Iterable<string>) {
  for (const h of hashes) held.set(h, (held.get(h) ?? 0) + 1);
}

/** Lets go of contents held by {@link holdContents}; any no longer used are deleted. */
export async function releaseContents(hashes: Iterable<string>): Promise<void> {
  for (const h of hashes) {
    const n = (held.get(h) ?? 0) - 1;
    if (n > 0) held.set(h, n);
    else {
      held.delete(h);
      await dropIfUnused(h);
    }
  }
}

/** Deletes stored contents that no entry or kept revision uses any more. */
async function dropIfUnused(hash: string) {
  if (held.has(hash)) return;
  const used = (await readIndex()).some((e) => e.hash === hash || e.revisions?.some((r) => r.hash === hash));
  if (used) return;
  try {
    await (await filesDir()).removeEntry(`${hash}.pdf`);
  } catch {
    // Already gone.
  }
  void searchIndex.drop(hash);
}

/**
 * Keeps the document's current contents as a revision (before they are replaced), so they can be
 * opened, compared or restored later.
 */
export async function keepRevision(id: string, note: string): Promise<void> {
  await updateIndex((entries) => ({
    entries: entries.map((e) => (e.id === id ? { ...e, revisions: [{ hash: e.hash, size: e.size, savedAt: Date.now(), note }, ...(e.revisions ?? []).filter((r) => r.hash !== e.hash)] } : e)),
    result: undefined,
  }));
}

/**
 * Keeps other contents as a revision of the document: the document as it is with its markups written
 * in, say, where `keepRevision` keeps the stored file only.
 */
export async function keepRevisionOf(id: string, bytes: ArrayBuffer, note: string): Promise<void> {
  const hash = await cacheFile(bytes);
  await updateIndex((entries) => ({
    entries: entries.map((e) => (e.id === id ? { ...e, revisions: [{ hash, size: bytes.byteLength, savedAt: Date.now(), note }, ...(e.revisions ?? []).filter((r) => r.hash !== hash)] } : e)),
    result: undefined,
  }));
}

/** Renames a document (its contents and markups are unchanged). */
export async function renameFile(id: string, name: string): Promise<StoredFile | null> {
  return updateIndex((entries) => {
    const entry = entries.find((e) => e.id === id);
    if (!entry) return { entries, result: null };
    const next = { ...entry, name };
    return { entries: entries.map((e) => (e.id === id ? next : e)), result: next };
  });
}

/** Marks a document as a template (or not). */
export async function setTemplate(id: string, on: boolean): Promise<void> {
  await updateIndex((entries) => ({ entries: entries.map((e) => (e.id === id ? { ...e, template: on || undefined } : e)), result: undefined }));
}

/** Forgets a kept revision (and deletes its contents unless something else uses them). */
export async function removeRevision(id: string, hash: string): Promise<void> {
  await updateIndex((entries) => ({
    entries: entries.map((e) => (e.id === id ? { ...e, revisions: (e.revisions ?? []).filter((r) => r.hash !== hash) } : e)),
    result: undefined,
  }));
  await dropIfUnused(hash);
}

/**
 * Stores bytes without adding them to the library (a Live Session's documents live in the
 * session, not the library) and returns their hash for `readFile`.
 */
export async function cacheFile(bytes: ArrayBuffer): Promise<string> {
  const hash = await sha256(bytes);
  await writeBlob(hash, bytes);
  return hash;
}

/** Contents kept only in memory, for files that must not be written to this device's storage. */
const inMemory = new Map<string, { bytes: ArrayBuffer; holders: number }>();

/** Makes `readFile(hash)` answer from memory until the returned function is called. */
export function holdInMemory(hash: string, bytes: ArrayBuffer): () => void {
  const entry = inMemory.get(hash) ?? { bytes, holders: 0 };
  entry.holders += 1;
  inMemory.set(hash, entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.holders -= 1;
    if (!entry.holders) inMemory.delete(hash);
  };
}

export async function readFile(hash: string): Promise<ArrayBuffer> {
  const held = inMemory.get(hash);
  if (held) return held.bytes.slice(0);
  const handle = await (await filesDir()).getFileHandle(`${hash}.pdf`);
  return (await openLocal(new Uint8Array(await (await handle.getFile()).arrayBuffer()))).slice().buffer;
}

/**
 * Writes every stored document and the index again, sealed or not as local encryption now says
 * (after it is turned on or off).
 */
export async function rewriteLibrary(): Promise<void> {
  const dir = await filesDir();
  for await (const [name, entry] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
    if (entry.kind !== 'file' || !name.endsWith('.pdf')) continue;
    const handle = entry as FileSystemFileHandle;
    const plain = await openLocal(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
    const w = await handle.createWritable();
    await w.write((await sealLocal(plain)) as Uint8Array<ArrayBuffer>);
    await w.close();
  }
  await updateIndex((entries) => ({ entries, result: undefined }));
}

export async function touchFile(id: string): Promise<void> {
  await updateIndex((entries) => ({
    entries: entries.map((e) => (e.id === id ? { ...e, lastOpenedAt: Date.now(), recentHidden: undefined } : e)),
    result: undefined,
  }));
}

/**
 * Takes documents off the recent files list. They stay on the device (with their markups), in
 * File Access groups and in a filter of File Access, and come back to the list when opened again.
 */
export async function hideFromRecents(ids: Iterable<string>): Promise<void> {
  const hide = new Set(ids);
  await updateIndex((entries) => ({ entries: entries.map((e) => (hide.has(e.id) ? { ...e, recentHidden: true } : e)), result: undefined }));
}

/** Removes the file from the library. Its markups stay in IndexedDB and return if it is re-added. */
export async function removeFile(file: StoredFile): Promise<void> {
  const current = (await readIndex()).find((e) => e.id === file.id);
  await updateIndex((entries) => ({ entries: entries.filter((e) => e.id !== file.id), result: undefined }));
  for (const hash of new Set([file.hash, ...(current?.revisions ?? []).map((r) => r.hash)])) await dropIfUnused(hash);
}
