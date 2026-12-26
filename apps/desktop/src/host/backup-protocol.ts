/**
 * The messages between the main process and the backup process. Each side checks what it receives.
 * Keys and the database's address travel only here: never in arguments or the environment.
 */
import { isAbsolute } from 'node:path';
import type { AdminProgram } from './backup-dump';
import { KEY_BYTES } from './backup-format';
import { BACKUP_KINDS } from './backup-manifest';
import type { Reason, ReasonCode } from './backup-reason';
import { isLeftOut, isShownFiles, type ShownFile } from './backup-state';
import type { ExtractRequest, NewStoreRequest, Progress, RestoreSource, RunnerPaths, RunRequest, SetUpRequest, Step } from './backup-runner';
import { RECOVERY_KEY_BYTES } from './recovery-key';

/** The first message, once. */
export interface Hello {
  type: 'hello';
  paths: RunnerPaths;
  admin: AdminProgram;
}

/** Only the bytes of a key arrive. */
type Sent<T> = { [K in keyof T]: T[K] extends Buffer ? Uint8Array : T[K] };

/** A call, without its id. */
export type Call =
  | { op: 'status'; backupKey?: Uint8Array; expectedFolder?: string }
  | ({ op: 'setUp' } & Omit<SetUpRequest, 'backupKey' | 'recoveryKey'> & { backupKey: Uint8Array; recoveryKey: Uint8Array })
  | ({ op: 'backUp' } & Omit<RunRequest, 'backupKey'> & { backupKey: Uint8Array })
  | { op: 'list'; backupKey: Uint8Array }
  | { op: 'verify'; backupKey: Uint8Array }
  | { op: 'decide'; backupKey: Uint8Array; names: string[] }
  | { op: 'accept'; files: ShownFile[] }
  | { op: 'remove'; backupKey: Uint8Array; name: string }
  | ({ op: 'restorable' } & Sent<RestoreSource>)
  | ({ op: 'extract' } & Sent<ExtractRequest>)
  | ({ op: 'newStore' } & Sent<NewStoreRequest>)
  | ({ op: 'discardStore' } & Sent<RestoreSource & { store: string }>);

export type Op = Call['op'];

/** `because`: what the run is to save as its reason, when it was not the person who stopped it. */
export interface Cancel {
  op: 'cancel';
  id: number;
  because?: 'folder_unreachable';
}

export type ToWorker = Hello | (Call & { id: number }) | Cancel;

export type FromWorker =
  | { id: number; progress: Progress }
  /** Something was read or written: the call is not stuck. */
  | { id: number; alive: true }
  | { id: number; value: unknown }
  | { id: number; reason: Reason };

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const isRecord = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText: Check = (v) => typeof v === 'string' && v.length > 0 && !v.includes('\0');
const isPath: Check = (v) => isText(v) && isAbsolute(v as string);
const isBytes = (length: number): Check => (v) => v instanceof Uint8Array && v.length === length;
const isCount: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 1000;

const key = isBytes(KEY_BYTES);

const optional = (check: Check): Check => (v) => v === undefined || check(v);

const CALLS: Record<Op, Record<string, Check>> = {
  status: { backupKey: optional(key), expectedFolder: optional(isText) },
  setUp: {
    parent: isPath,
    backupKey: key,
    recoveryKey: isBytes(RECOVERY_KEY_BYTES),
    replaceDamagedState: optional((v) => typeof v === 'boolean'),
    expectedFolder: optional(isText),
  },
  backUp: {
    backupKey: key,
    databaseUrl: isText,
    pgBinDir: isPath,
    // Without these a restored host has lost its identity and its people's second factor.
    settings: (v) => isRecord(v) && Object.values(v).every((s) => typeof s === 'string') && isText(v.tlsPrivateKey) && isText(v.totpEncryptionKey),
    kind: (v) => BACKUP_KINDS.includes(v as never),
    retention: (v) => isRecord(v) && isCount(v.keepDaily) && isCount(v.keepWeekly),
    expectedFolder: optional(isText),
  },
  list: { backupKey: key },
  verify: { backupKey: key },
  decide: { backupKey: key, names: (v) => Array.isArray(v) && v.every(isText) },
  accept: { files: isShownFiles },
  remove: { backupKey: key, name: isText },
  restorable: { folder: isPath, recoveryKey: isBytes(RECOVERY_KEY_BYTES) },
  extract: { folder: isPath, recoveryKey: isBytes(RECOVERY_KEY_BYTES), store: isText, name: isText, outDir: isPath },
  newStore: { folder: isPath, recoveryKey: isBytes(RECOVERY_KEY_BYTES), store: isText, backupKey: key, stateFile: isPath, leftOut: optional(isLeftOut) },
  discardStore: { folder: isPath, recoveryKey: isBytes(RECOVERY_KEY_BYTES), store: isText },
};

export function isHello(message: unknown): message is Hello {
  if (!isRecord(message) || message.type !== 'hello' || !isRecord(message.paths) || !isRecord(message.admin)) return false;
  const { paths, admin } = message;
  return (
    ['dataDir', 'stateFile', 'blobDir', 'staging'].every((name) => isPath(paths[name])) &&
    isPath(admin.node) &&
    Array.isArray(admin.args) &&
    admin.args.every(isText)
  );
}

/** `null` for anything that is not a message the worker takes. */
export function parseCall(message: unknown): (Call & { id: number }) | Cancel | null {
  if (!isRecord(message) || !Number.isSafeInteger(message.id)) return null;
  if (message.op === 'cancel') {
    const because = message.because === 'folder_unreachable' ? message.because : undefined;
    return { op: 'cancel', id: message.id as number, because };
  }
  if (typeof message.op !== 'string' || !Object.hasOwn(CALLS, message.op)) return null;
  const fields = Object.entries(CALLS[message.op as Op]);
  return fields.every(([name, check]) => check(message[name])) ? (message as unknown as Call & { id: number }) : null;
}

const STEPS: Step[] = ['preparing', 'dumping', 'encrypting', 'cleaning', 'checking'];

// A record, so that a new code cannot be left out.
const REASONS: Record<ReasonCode, true> = {
  folder_unreachable: true,
  folder_not_writable: true,
  folder_not_ours: true,
  disk_full: true,
  file_too_large: true,
  file_locked: true,
  io_error: true,
  busy: true,
  cancelled: true,
  wrong_key: true,
  wrong_recovery_key: true,
  damaged: true,
  repo_damaged: true,
  repo_mixed: true,
  missing: true,
  newer_version: true,
  source_invalid: true,
  destination_not_empty: true,
  destination_in_backup: true,
  too_large: true,
  share_sign_in: true,
  not_set_up: true,
  database_unavailable: true,
  dump_failed: true,
  files_missing: true,
  files_lost: true,
  files_unreadable: true,
  files_changed: true,
  tools_unavailable: true,
  state_unreadable: true,
  state_write_failed: true,
  state_lost: true,
  folder_mismatch: true,
  folder_in_data: true,
  process_crashed: true,
  invalid_request: true,
};

const isString: Check = (v) => typeof v === 'string';
const isTextOrNull: Check = (v) => v === null || isString(v);
const isNumber: Check = (v) => typeof v === 'number' && Number.isFinite(v);
const isReason: Check = (v) => isRecord(v) && typeof v.code === 'string' && Object.hasOwn(REASONS, v.code) && (v.at === 'backup' || v.at === 'data') && (v.needed === undefined || Number.isSafeInteger(v.needed)) && (v.entries === undefined || (Array.isArray(v.entries) && v.entries.every((e) => typeof e === 'string')));
const isReasonOrNull: Check = (v) => v === null || isReason(v);
const listOf = (check: Check): Check => (v) => Array.isArray(v) && v.every(check);
const shape = (fields: Record<string, Check>): Check => (v) => isRecord(v) && Object.entries(fields).every(([name, check]) => check(v[name]));

const isStatus = shape({
  folder: isTextOrNull,
  since: isTextOrNull,
  lastAttempt: isTextOrNull,
  failures: isNumber,
  lastSuccess: isTextOrNull,
  lastError: isReasonOrNull,
  cleanupError: isReasonOrNull,
  cleanupFailures: isNumber,
  checkFailures: isNumber,
  damaged: isNumber,
  badFiles: isNumber,
  lostFiles: isNumber,
  leftOut: isLeftOut,
  unreadableFiles: isNumber,
  folderProblem: isReasonOrNull,
  unknown: listOf(isString),
  missing: listOf(isString),
  incomplete: listOf(isString),
  unreadable: listOf(isString),
  limitUsed: isNumber,
  nearLimit: (v) => typeof v === 'boolean',
});

const isInfo = shape({ name: isString, createdAt: isTextOrNull, kind: isTextOrNull, status: isString });

const RESULTS: Record<Op, Check> = {
  status: isStatus,
  setUp: (v) => isStatus(v) && listOf(isString)((v as Fields).otherStores),
  backUp: shape({ name: isString, status: isStatus }),
  list: listOf(isInfo),
  verify: shape({ backups: listOf(shape({ name: isString, problem: isTextOrNull })), damaged: listOf(isString), missing: listOf(isString) }),
  decide: isStatus,
  accept: isStatus,
  remove: isStatus,
  restorable: shape({ stores: listOf(shape({ id: isString, backups: listOf(isInfo) })) }),
  extract: shape({ createdAt: isString, settings: (v) => typeof v === 'object' && v !== null && Object.values(v).every(isString) }),
  newStore: shape({ folder: isString }),
  discardStore: shape({ removed: (v) => typeof v === 'boolean' }),
};

/** Whether a value is what this call returns. */
export const isResult = (op: Op, value: unknown) => RESULTS[op](value);

export function parseReply(message: unknown): FromWorker | null {
  if (!isRecord(message) || !Number.isSafeInteger(message.id)) return null;
  const { progress, reason } = message;
  if (progress !== undefined) {
    return isRecord(progress) && STEPS.includes(progress.step as Step) ? (message as unknown as FromWorker) : null;
  }
  if (reason !== undefined) return isReason(reason) ? (message as unknown as FromWorker) : null;
  if (message.alive !== undefined) return message.alive === true ? (message as unknown as FromWorker) : null;
  return 'value' in message ? (message as unknown as FromWorker) : null;
}
