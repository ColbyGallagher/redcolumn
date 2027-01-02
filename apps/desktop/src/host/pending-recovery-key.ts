// The recovery key while the person has not yet shown that they wrote it down: kept, encrypted, so
// that it can be shown again after a restart. Confirming it removes the file, and the host never
// stores it otherwise (plan 4.4 lists what it keeps).
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeAtomic } from '../atomic';
import { HostError, type HostPaths, type SecretCipher } from './config';
import { RECOVERY_KEY_BYTES } from './recovery-key';

const PREFIX = Buffer.from('enc:');
const file = (paths: HostPaths) => path.join(paths.instance, 'recovery.bin');

/** `null` when there is none. */
export async function readPendingKey(paths: HostPaths, cipher: SecretCipher): Promise<Buffer | null> {
  let raw: Buffer;
  try {
    raw = await fs.readFile(file(paths));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new HostError('secrets_unreadable');
  }
  let key: Buffer;
  try {
    if (!raw.subarray(0, PREFIX.length).equals(PREFIX)) throw new Error();
    key = Buffer.from(cipher.decryptString(raw.subarray(PREFIX.length)), 'hex');
  } catch {
    throw new HostError('secrets_undecryptable');
  }
  if (key.length !== RECOVERY_KEY_BYTES) throw new HostError('secrets_damaged');
  return key;
}

/** Flushed before anything is wrapped with the key, so that no backup is locked with one that is lost. */
export async function writePendingKey(paths: HostPaths, cipher: SecretCipher, key: Buffer): Promise<void> {
  if (!cipher.isEncryptionAvailable()) throw new HostError('encryption_unavailable');
  try {
    const data = Buffer.concat([PREFIX, cipher.encryptString(key.toString('hex'))]);
    await fs.mkdir(paths.instance, { recursive: true });
    await writeAtomic(file(paths), data, { mode: 0o600, flush: true });
  } catch {
    throw new HostError('secrets_write_failed');
  }
}

export async function removePendingKey(paths: HostPaths): Promise<void> {
  await Promise.all([file(paths), used(paths)].map((at) => fs.rm(at, { force: true }))).catch(() => {
    throw new HostError('secrets_write_failed');
  });
}

/** Beside the key: backups were made with it, in a folder that may since have been left. */
const used = (paths: HostPaths) => path.join(paths.instance, 'recovery.used');

export async function markPendingKeyUsed(paths: HostPaths): Promise<void> {
  await fs.writeFile(used(paths), '', { flush: true }).catch(() => {
    throw new HostError('secrets_write_failed');
  });
}

/** What cannot be looked at is taken for used. */
export const pendingKeyMarkedUsed = (paths: HostPaths): Promise<boolean> =>
  fs.stat(used(paths)).then(
    () => true,
    (err: NodeJS.ErrnoException) => err.code !== 'ENOENT',
  );
