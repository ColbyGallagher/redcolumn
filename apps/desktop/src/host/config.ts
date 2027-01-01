// What hosting keeps on disk (plan 3.2, 4.4 and 5.1): the folder layout, host.json, the encrypted
// secrets, and the lock that stops two apps using one instance. No Electron imports, so it runs
// under `node --test`; `safeStorage` is passed in as the cipher.
//
// Errors carry a stable code. They never hold a secret, and the page chooses the words to show.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { writeAtomic } from '../atomic';

export type HostErrorCode =
  | 'config_damaged'
  | 'config_unknown_version'
  | 'config_unreadable'
  | 'config_write_failed'
  | 'secrets_missing'
  | 'secrets_damaged'
  | 'secrets_unknown_version'
  | 'secrets_unreadable'
  | 'secrets_undecryptable'
  | 'secrets_write_failed'
  | 'encryption_unavailable'
  | 'instance_unreadable'
  | 'instance_locked'
  | 'lock_failed'
  | 'postgres_missing'
  | 'unsupported_path'
  | 'path_check_failed'
  | 'pgdata_exists'
  | 'pgdata_unknown'
  | 'instance_exists'
  | 'removal_unfinished'
  /** Files that no finished setup accounts for are where the kept data goes. */
  | 'take_up_blocked'
  /** A workspace holds the only copy of the recovery key for its backups. */
  | 'recovery_key_unconfirmed'
  | 'not_initialized'
  | 'version_mismatch'
  | 'initdb_failed'
  | 'port_in_use'
  | 'port_mismatch'
  | 'start_failed'
  | 'status_failed'
  | 'stop_failed'
  | 'server_unproven'
  | 'files_failed'
  | 'password_file_left'
  | 'not_our_database'
  | 'database_unreachable'
  | 'database_failed'
  | 'cancelled';

export class HostError extends Error {
  readonly code: HostErrorCode;

  constructor(code: HostErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'HostError';
    this.code = code;
  }
}

export interface HostPaths {
  root: string;
  instance: string;
  hostJson: string;
  secrets: string;
  /** Present from before setup makes anything until host.json is written. */
  setupJson: string;
  pgdata: string;
  blobs: string;
  logs: string;
  postgresLog: string;
  serverLog: string;
  staging: string;
  /** Where one PostgreSQL build is unpacked, such as `17.12-1`. */
  postgresBuild(build: string): string;
}

/** `localAppData` is %LOCALAPPDATA%: not Electron's `userData`, which roams. */
export function hostPaths(localAppData: string): HostPaths {
  return pathsOf(path.join(localAppData, 'redcolumn-host'));
}

/** `instanceName`: the folder in `root` that holds a workspace. A restore builds one beside the live one. */
export function pathsOf(root: string, instanceName = 'instance'): HostPaths {
  const instance = path.join(root, instanceName);
  const logs = path.join(instance, 'logs');
  return {
    root,
    instance,
    hostJson: path.join(instance, 'host.json'),
    secrets: path.join(instance, 'secrets.bin'),
    setupJson: path.join(instance, 'setup.json'),
    pgdata: path.join(instance, 'pgdata'),
    blobs: path.join(instance, 'blobs'),
    logs,
    postgresLog: path.join(logs, 'postgres.log'),
    serverLog: path.join(logs, 'server.log'),
    staging: path.join(instance, 'staging'),
    postgresBuild: (build) => path.join(root, 'postgres', build),
  };
}

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

// ---- host.json ----

/** Who may create projects on this server: everyone with an account, or server admins only. */
export type ProjectCreation = 'everyone' | 'admins';

export interface HostConfig {
  version: 1;
  hostId: string;
  displayName: string;
  createdAt: string;
  port: number;
  postgres: { build: string; port: number };
  startWithWindows: boolean;
  keepAwake: boolean;
  /** `admins`, the person hosting, unless they let others. */
  projectCreation: ProjectCreation;
  /** Set once the person has been told that closing the window leaves hosting on. */
  saidStillHosting?: true;
  /** The person chose to let others on the network connect (network.ts). */
  allowNetwork?: true;
  /** Another device has signed in at some time. */
  deviceConnected?: true;
  backup: {
    folder: string | null;
    time: string;
    keepDaily: number;
    keepWeekly: number;
    lastSuccess: string | null;
    lastError: string | null;
    recoveryKeyConfirmed: boolean;
  };
}

type Fields = Record<string, unknown>;
type Check<T> = (value: unknown) => value is T;

const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean';
const isProjectCreation = (v: unknown): v is ProjectCreation => v === 'everyone' || v === 'admins';
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1000 && !/[\u0000-\u001f]/.test(v);
const isDate = (v: unknown): v is string => isText(v) && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d\d-\d\dT/.test(v);
const matching = (pattern: RegExp) => (v: unknown): v is string => typeof v === 'string' && pattern.test(v);
const integer = (min: number, max: number) => (v: unknown): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const orNull = <T>(check: Check<T>) => (v: unknown): v is T | null => v === null || check(v);

/** A version this code does not know is a newer one only if it could be: a whole number above 1. */
const isNewer = (version: unknown) => Number.isInteger(version) && (version as number) > 1;

/** An error message kept for showing: on one line and not too long, `null` if nothing is left. */
const oneLine = (value: unknown) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 1000) || null : value;

function field<T>(from: Fields, name: string, check: Check<T>): T {
  const value = from[name];
  if (!check(value)) throw new HostError('config_damaged', `host.json: ${name}`);
  return value;
}

/** Every field is checked, and only known fields are kept. */
export function parseHostConfig(text: string): HostConfig {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HostError('config_damaged', 'host.json is not JSON');
  }
  if (!isObject(data)) throw new HostError('config_damaged', 'host.json: version');
  if (isNewer(data.version)) throw new HostError('config_unknown_version', `host.json version ${data.version}`);
  if (data.version !== 1) throw new HostError('config_damaged', 'host.json: version');
  const postgres = field(data, 'postgres', isObject);
  const backup = field(data, 'backup', isObject);
  const port = integer(1024, 65535);
  return {
    version: 1,
    hostId: field(data, 'hostId', matching(/^[A-Za-z0-9_-]{43}$/)),
    displayName: field(data, 'displayName', isText),
    createdAt: field(data, 'createdAt', isDate),
    port: field(data, 'port', port),
    // `build` names a folder, so nothing that could leave the postgres folder gets through.
    postgres: { build: field(postgres, 'build', matching(/^\d+\.\d+-\d+$/)), port: field(postgres, 'port', port) },
    startWithWindows: field(data, 'startWithWindows', isBoolean),
    keepAwake: field(data, 'keepAwake', isBoolean),
    projectCreation: data.projectCreation === undefined ? 'admins' : field(data, 'projectCreation', isProjectCreation),
    // Absent in a file from before it, and anything else there is as good as absent.
    ...(data.saidStillHosting === true ? { saidStillHosting: true as const } : {}),
    ...(data.allowNetwork === true ? { allowNetwork: true as const } : {}),
    ...(data.deviceConnected === true ? { deviceConnected: true as const } : {}),
    backup: {
      folder: field(backup, 'folder', orNull(isText)),
      time: field(backup, 'time', matching(/^([01]\d|2[0-3]):[0-5]\d$/)),
      keepDaily: field(backup, 'keepDaily', integer(0, 1000)),
      keepWeekly: field(backup, 'keepWeekly', integer(0, 1000)),
      lastSuccess: field(backup, 'lastSuccess', orNull(isDate)),
      // Whatever an error said, it must not make the whole file unusable.
      lastError: field({ lastError: oneLine(backup.lastError) }, 'lastError', orNull(isText)),
      recoveryKeyConfirmed: field(backup, 'recoveryKeyConfirmed', isBoolean),
    },
  };
}

/** `null` when there is no host.json yet. A file that cannot be used throws. */
export async function readHostConfig(paths: HostPaths): Promise<HostConfig | null> {
  let text: string;
  try {
    text = await fs.readFile(paths.hostJson, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw new HostError('config_unreadable', errorCode(err));
  }
  return parseHostConfig(text);
}

export async function writeHostConfig(paths: HostPaths, config: HostConfig): Promise<void> {
  // A damaged or newer file is the only record of this instance: never write over it.
  await readHostConfig(paths);
  const checked = parseHostConfig(JSON.stringify(config));
  try {
    await fs.mkdir(paths.instance, { recursive: true });
    await writeAtomic(paths.hostJson, JSON.stringify(checked, null, 2), { mode: 0o600, flush: true });
  } catch (err) {
    throw new HostError('config_write_failed', errorCode(err));
  }
}

// ---- setup.json ----
//
// "Setup in progress". While it is there the server has never run, so setup may carry on with what
// it finds. A database or stored files without it, and without host.json, is a finished instance
// that lost its host.json: it is never set up again.

/** Only that it is there counts, so a damaged one is as good as a whole one. */
export async function setupPending(paths: HostPaths): Promise<boolean> {
  return isThere(paths.setupJson);
}

async function isThere(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    throw new HostError('instance_unreadable', errorCode(err));
  }
}

/** Flushed, so that no database can outlast it in a power cut. Hold the instance lock. */
export async function writeSetupRecord(paths: HostPaths): Promise<void> {
  try {
    await fs.mkdir(paths.instance, { recursive: true });
    await writeAtomic(paths.setupJson, JSON.stringify({ version: 1 }), { mode: 0o600, flush: true });
  } catch (err) {
    throw new HostError('config_write_failed', errorCode(err));
  }
}

/** Throws unless it is gone: the server must not run while it is there. */
export async function removeSetupRecord(paths: HostPaths): Promise<void> {
  try {
    await fs.rm(paths.setupJson, { force: true });
  } catch (err) {
    throw new HostError('config_write_failed', errorCode(err));
  }
}

// ---- secrets.bin ----

/** Electron's `safeStorage`. */
export interface SecretCipher {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface HostSecrets {
  postgresPassword: string;
  /** PKCS#8 PEM, ECDSA P-256 (plan 4.1). */
  tlsPrivateKey: string;
  /** The server's TOTP_ENCRYPTION_KEY: any text of 16 characters or more. */
  totpEncryptionKey: string;
  /** 32 bytes, base64url. */
  backupKey: string;
}

const ENC_PREFIX = Buffer.from('enc:');
const SECRET_NAMES = ['postgresPassword', 'tlsPrivateKey', 'totpEncryptionKey', 'backupKey'] as const;

export async function readSecrets(paths: HostPaths, cipher: SecretCipher): Promise<HostSecrets> {
  let raw: Buffer;
  try {
    raw = await fs.readFile(paths.secrets);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') throw new HostError('secrets_missing');
    throw new HostError('secrets_unreadable', errorCode(err));
  }
  if (!cipher.isEncryptionAvailable()) throw new HostError('encryption_unavailable');
  if (!raw.subarray(0, ENC_PREFIX.length).equals(ENC_PREFIX)) throw new HostError('secrets_damaged');
  let plain: string;
  try {
    plain = cipher.decryptString(raw.subarray(ENC_PREFIX.length));
  } catch {
    throw new HostError('secrets_undecryptable');
  }
  let data: unknown;
  try {
    data = JSON.parse(plain);
  } catch {
    // The parser's own message quotes the text, so it is dropped.
    throw new HostError('secrets_damaged');
  }
  if (!isObject(data)) throw new HostError('secrets_damaged');
  if (isNewer(data.version)) throw new HostError('secrets_unknown_version');
  if (data.version !== 1) throw new HostError('secrets_damaged');
  if (!SECRET_NAMES.every((name) => isSecret(data[name]))) throw new HostError('secrets_damaged');
  return Object.fromEntries(SECRET_NAMES.map((name) => [name, data[name]])) as unknown as HostSecrets;
}

const isSecret = (v: unknown) => typeof v === 'string' && v.length >= 16;

function newSecrets(): HostSecrets {
  const random = () => randomBytes(32).toString('base64url');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    postgresPassword: random(),
    tlsPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    totpEncryptionKey: random(),
    backupKey: random(),
  };
}

/**
 * Whether this is a folder that may hold data. Only no folder at all, or an empty real one, does
 * not: a link, which may lead to a drive that is not there, and anything else count as used.
 */
async function holdsData(dir: string): Promise<boolean> {
  try {
    return !(await fs.lstat(dir)).isDirectory() || (await fs.readdir(dir)).length > 0;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    throw new HostError('instance_unreadable', errorCode(err));
  }
}

/**
 * Whether setup finished here, or there is data that only the old secrets can open: host.json, which
 * setup writes last, a database or stored files.
 */
export async function instanceExists(paths: HostPaths): Promise<boolean> {
  return (await isThere(paths.hostJson)) || (await holdsData(paths.pgdata)) || (await holdsData(paths.blobs));
}

/** New secrets may take the place of a file with one of these. */
const REPLACEABLE: ReadonlySet<HostErrorCode> = new Set(['secrets_missing', 'secrets_undecryptable', 'secrets_damaged']);

/**
 * Whether setup stopped after it made the database, and the secrets that open it have since gone or
 * cannot be read: setup.json there, no host.json, nothing stored. The server has never run, so there
 * is nothing of anyone's in that database.
 */
export async function databaseUnopenable(paths: HostPaths, cipher: SecretCipher): Promise<boolean> {
  if (!(await setupPending(paths)) || (await isThere(paths.hostJson))) return false;
  if ((await holdsData(paths.blobs)) || !(await holdsData(paths.pgdata))) return false;
  try {
    await readSecrets(paths, cipher);
    return false;
  } catch (err) {
    if (err instanceof HostError && REPLACEABLE.has(err.code)) return true;
    throw err;
  }
}

/**
 * Renames such a database aside, so that setup can make another. It is never deleted, and nothing
 * happens to any other. Hold the instance lock, with its PostgreSQL stopped.
 */
export async function setAsideDatabase(paths: HostPaths, cipher: SecretCipher): Promise<void> {
  if (!(await databaseUnopenable(paths, cipher))) return;
  try {
    await fs.rename(paths.pgdata, `${paths.pgdata}.unopenable-${randomBytes(8).toString('hex')}`);
  } catch (err) {
    throw new HostError('files_failed', errorCode(err));
  }
}

/**
 * The secrets of this instance, made only when there is no instance yet. A lost or unreadable
 * secrets.bin beside existing data is an error: new secrets would not open that data. A setup that
 * stopped half way finds the file it wrote and carries on with it. Hold the instance lock.
 *
 * Where there is no instance, a file that cannot be decrypted, or is damaged, would block setup for
 * good. It is renamed aside, never deleted, and new secrets are made. A database that setup did not
 * finish, but did put in place, counts as an instance: see setAsideDatabase.
 */
export async function loadOrCreateSecrets(paths: HostPaths, cipher: SecretCipher): Promise<HostSecrets> {
  let unusable = false;
  try {
    return await readSecrets(paths, cipher);
  } catch (err) {
    if (!(err instanceof HostError) || !REPLACEABLE.has(err.code)) throw err;
    unusable = err.code !== 'secrets_missing';
    if (await instanceExists(paths)) throw err;
  }
  if (!cipher.isEncryptionAvailable()) throw new HostError('encryption_unavailable');
  const secrets = newSecrets();
  let encrypted: Buffer;
  try {
    encrypted = Buffer.concat([ENC_PREFIX, cipher.encryptString(JSON.stringify({ version: 1, ...secrets }))]);
  } catch {
    throw new HostError('encryption_unavailable');
  }
  try {
    await fs.mkdir(paths.instance, { recursive: true });
    // Only once the new secrets are ready. A random name never takes the place of an earlier one.
    if (unusable) await fs.rename(paths.secrets, `${paths.secrets}.unreadable-${randomBytes(8).toString('hex')}`);
    await writeAtomic(paths.secrets, encrypted, { mode: 0o600, flush: true });
  } catch (err) {
    throw new HostError('secrets_write_failed', errorCode(err));
  }
  return secrets;
}

/** The secrets of a workspace being restored: into a folder that has none. */
export async function writeSecrets(paths: HostPaths, cipher: SecretCipher, secrets: HostSecrets): Promise<void> {
  if (!cipher.isEncryptionAvailable()) throw new HostError('encryption_unavailable');
  let encrypted: Buffer;
  try {
    encrypted = Buffer.concat([ENC_PREFIX, cipher.encryptString(JSON.stringify({ version: 1, ...secrets }))]);
  } catch {
    throw new HostError('encryption_unavailable');
  }
  try {
    await fs.mkdir(paths.instance, { recursive: true });
    await writeAtomic(paths.secrets, encrypted, { mode: 0o600, flush: true });
  } catch (err) {
    throw new HostError('secrets_write_failed', errorCode(err));
  }
}

// ---- The instance lock (plan 3.3, step 1) ----

export interface InstanceLock {
  release(): Promise<void>;
}

/** `O_EXLOCK` on macOS; Node does not name it. */
const DARWIN_O_EXLOCK = 0x20;

/**
 * Takes the instance for this process, or throws `instance_locked`.
 *
 * The lock is something the operating system holds for the process and drops when the process ends,
 * however it ends: a named pipe on Windows, an abstract socket on Linux, a `flock` on macOS. Only
 * one process can create each. Nothing is left on disk to go stale and no process ID is recorded,
 * so after a crash the next start simply takes it, and a new process that happens to get the old
 * ID changes nothing. The name comes from the real path of the instance folder, so two spellings of
 * one folder give one lock.
 */
export async function acquireInstanceLock(paths: HostPaths): Promise<InstanceLock> {
  let folder: string;
  try {
    await fs.mkdir(paths.instance, { recursive: true });
    folder = await fs.realpath(paths.instance);
  } catch (err) {
    throw new HostError('lock_failed', errorCode(err));
  }

  if (process.platform === 'darwin') {
    try {
      const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NONBLOCK | DARWIN_O_EXLOCK;
      const handle = await fs.open(path.join(folder, 'lock'), flags, 0o600);
      return { release: () => handle.close() };
    } catch (err) {
      throw new HostError(errorCode(err) === 'EAGAIN' ? 'instance_locked' : 'lock_failed', errorCode(err));
    }
  }

  const windows = process.platform === 'win32';
  const id = createHash('sha256').update(windows ? folder.toLowerCase() : folder).digest('hex');
  const name = windows ? `\\\\.\\pipe\\redcolumn-host-${id}` : `\0redcolumn-host-${id}`;
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', (err) => {
      // A name that is in use is EADDRINUSE, also on Windows when the pipe belongs to an elevated
      // copy of the app or another account: libuv turns that "access denied" into this code.
      const taken = errorCode(err) === 'EADDRINUSE';
      reject(new HostError(taken ? 'instance_locked' : 'lock_failed', errorCode(err)));
    });
    server.listen(name, resolve);
  });
  server.unref();
  return { release: () => new Promise<void>((resolve) => void server.close(() => resolve())) };
}
