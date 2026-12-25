/**
 * The bytes of an encrypted backup: keys, object names, sealed files and `repo.json`. No file access.
 * docs/host-backup-format.md describes the format; change the two together, and the version with them.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { BackupError } from './backup-error';
import { RECOVERY_KEY_BYTES } from './recovery-key';

export const FORMAT_VERSION = 1;
export const CHUNK_BYTES = 1024 * 1024;
export const TAG_BYTES = 16;
export const SALT_BYTES = 32;
export const KEY_BYTES = 32;
export const REPO_ID_BYTES = 16;
const MAGIC = Buffer.from('RCBK', 'ascii');
export const HEADER_BYTES = MAGIC.length + 2 + SALT_BYTES;
export const FILE_TYPE = { object: 1, snapshot: 2 } as const;
export type FileType = keyof typeof FILE_TYPE;

/** Random bytes. Passed in so that the test vectors can be reproduced. */
export type Random = (bytes: number) => Buffer;

const derive = (key: Buffer, salt: Buffer, label: string) =>
  Buffer.from(hkdfSync('sha256', key, salt, `redcolumn-backup v1 ${label}`, KEY_BYTES));
const hmac = (key: Buffer, data: Buffer | string) => createHmac('sha256', key).update(data).digest();

export interface BackupKeys {
  repoId: Buffer;
  /** The name of the object holding content with this SHA-256. */
  objectName(sha256: Buffer): string;
  fileKey(salt: Buffer): Buffer;
}

export function backupKeys(backupKey: Buffer, repoId: Buffer): BackupKeys {
  if (backupKey.length !== KEY_BYTES) throw new BackupError('wrong_key');
  const secret = Buffer.from(backupKey);
  const nameKey = derive(secret, repoId, 'name');
  return {
    repoId,
    objectName: (sha256) => hmac(nameKey, sha256).toString('hex'),
    fileKey: (salt) => derive(secret, Buffer.concat([repoId, salt]), 'file'),
  };
}

/** The exact length of a sealed file holding this many bytes. */
export function sealedSize(plainBytes: number): number {
  return HEADER_BYTES + plainBytes + TAG_BYTES * Math.max(1, Math.ceil(plainBytes / CHUNK_BYTES));
}

function u64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

/** The key of one sealed file is used for that file only, so the chunk number is a safe nonce. */
function chunkCipher(header: Buffer, name: string, index: number, last: boolean) {
  const nameBytes = Buffer.from(name, 'ascii');
  const length = Buffer.from([nameBytes.length >> 8, nameBytes.length & 0xff]);
  return {
    nonce: Buffer.concat([Buffer.alloc(4), u64(index)]),
    aad: Buffer.concat([header, length, nameBytes, u64(index), Buffer.from([last ? 1 : 0])]),
  };
}

export function fileHeader(type: FileType, salt: Buffer): Buffer {
  return Buffer.concat([MAGIC, Buffer.from([FORMAT_VERSION, FILE_TYPE[type]]), salt]);
}

/** Seals the chunks of one file. `name` is the object name or the snapshot's file name. */
export function sealer(keys: BackupKeys, type: FileType, name: string, salt: Buffer) {
  const header = fileHeader(type, salt);
  const key = keys.fileKey(salt);
  return {
    header,
    seal(plain: Buffer, index: number, last: boolean): Buffer {
      const { nonce, aad } = chunkCipher(header, name, index, last);
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(aad);
      return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    },
  };
}

/** Opens the chunks of one file. Nothing of a chunk is returned unless all of it is authentic. */
export function opener(keys: BackupKeys, type: FileType, name: string, header: Buffer) {
  if (header.length !== HEADER_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError('damaged');
  const version = header[MAGIC.length]!;
  if (version > FORMAT_VERSION) throw new BackupError('newer_version');
  if (version !== FORMAT_VERSION || header[MAGIC.length + 1] !== FILE_TYPE[type]) throw new BackupError('damaged');
  const key = keys.fileKey(header.subarray(HEADER_BYTES - SALT_BYTES));
  return (sealed: Buffer, index: number, last: boolean): Buffer => {
    if (sealed.length < TAG_BYTES) throw new BackupError('damaged');
    const { nonce, aad } = chunkCipher(header, name, index, last);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    try {
      const plain = decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES));
      return Buffer.concat([plain, decipher.final()]);
    } catch {
      throw new BackupError('damaged');
    }
  };
}

/** Whether these bytes start like a sealed file, whatever its version or key. */
export function hasMagic(start: Buffer): boolean {
  return start.subarray(0, MAGIC.length).equals(MAGIC);
}

// ---- repo.json ----

const KDF = 'hkdf-sha256';
const GCM_NONCE_BYTES = 12;
export const REPO_FILE_MAX_BYTES = 4096;

export interface RepoFile {
  version: 1;
  repoId: string;
  kdf: typeof KDF;
  wrapSalt: string;
  wrappedKey: string;
  mac: string;
  /** Of the fields above, so that a damaged copy is told from one that is merely for another key. */
  sha256: string;
}

const wrapAad = (repoId: string) => Buffer.from(`redcolumn-backup:${FORMAT_VERSION}:${repoId}:${KDF}`, 'ascii');

type Signed = Omit<RepoFile, 'mac' | 'sha256'>;
const signedText = (file: Signed) => `${file.version}:${file.repoId}:${file.kdf}:${file.wrapSalt}:${file.wrappedKey}`;
const checksum = (file: Signed) => createHash('sha256').update(signedText(file)).digest('hex');

/** Tells a change to repo.json without the recovery key, which the person is not asked for daily. */
function repoMac(backupKey: Buffer, file: Signed): Buffer {
  return hmac(derive(backupKey, Buffer.from(file.repoId, 'hex'), 'repo'), signedText(file));
}

export function buildRepoFile(backupKey: Buffer, recoveryKey: Buffer, repoId: Buffer, random: Random): string {
  if (backupKey.length !== KEY_BYTES) throw new BackupError('wrong_key');
  // Anything shorter could be guessed, and the folder is for anyone to take.
  if (recoveryKey.length !== RECOVERY_KEY_BYTES) throw new BackupError('wrong_recovery_key');
  const wrapSalt = random(SALT_BYTES);
  const nonce = random(GCM_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', derive(recoveryKey, wrapSalt, 'wrap'), nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(wrapAad(repoId.toString('hex')));
  const wrapped = Buffer.concat([nonce, cipher.update(backupKey), cipher.final(), cipher.getAuthTag()]);
  const file = {
    version: FORMAT_VERSION,
    repoId: repoId.toString('hex'),
    kdf: KDF,
    wrapSalt: wrapSalt.toString('hex'),
    wrappedKey: wrapped.toString('hex'),
  } as const;
  const signed = { ...file, mac: repoMac(backupKey, file).toString('hex'), sha256: checksum(file) };
  return `${JSON.stringify(signed, null, 2)}\n`;
}

const isHex = (value: unknown, bytes: number): value is string =>
  typeof value === 'string' && value.length === bytes * 2 && /^[0-9a-f]*$/.test(value);

export function parseRepoFile(text: string): RepoFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BackupError('damaged');
  }
  const file = (raw ?? {}) as Partial<RepoFile> & { version?: unknown };
  if (typeof file.version === 'number' && file.version > FORMAT_VERSION) throw new BackupError('newer_version');
  if (
    file.version !== FORMAT_VERSION ||
    file.kdf !== KDF ||
    !isHex(file.repoId, REPO_ID_BYTES) ||
    !isHex(file.wrapSalt, SALT_BYTES) ||
    !isHex(file.wrappedKey, GCM_NONCE_BYTES + KEY_BYTES + TAG_BYTES) ||
    !isHex(file.mac, 32) ||
    file.sha256 !== checksum(file as Signed)
  ) {
    throw new BackupError('damaged');
  }
  return file as RepoFile;
}

/** Whether repo.json was written for this backup key and is as it was written. */
export function repoFileMatches(file: RepoFile, backupKey: Buffer): boolean {
  return backupKey.length === KEY_BYTES && timingSafeEqual(repoMac(backupKey, file), Buffer.from(file.mac, 'hex'));
}

/** The backup key, from the recovery key. */
export function unwrapBackupKey(file: RepoFile, recoveryKey: Buffer): Buffer {
  const wrapped = Buffer.from(file.wrappedKey, 'hex');
  const key = derive(recoveryKey, Buffer.from(file.wrapSalt, 'hex'), 'wrap');
  const decipher = createDecipheriv('aes-256-gcm', key, wrapped.subarray(0, GCM_NONCE_BYTES), { authTagLength: TAG_BYTES });
  decipher.setAAD(wrapAad(file.repoId));
  decipher.setAuthTag(wrapped.subarray(wrapped.length - TAG_BYTES));
  let backupKey: Buffer;
  try {
    backupKey = Buffer.concat([decipher.update(wrapped.subarray(GCM_NONCE_BYTES, wrapped.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new BackupError('wrong_recovery_key');
  }
  if (!repoFileMatches(file, backupKey)) throw new BackupError('damaged');
  return backupKey;
}
