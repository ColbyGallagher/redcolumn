/**
 * The messages between the main process and the backup process. Each side checks what it receives.
 * Keys and the database's address travel only here: never in arguments or the environment.
 */
import { isAbsolute } from 'node:path';
import type { AdminProgram } from './backup-dump';
import { KEY_BYTES } from './backup-format';
import { BACKUP_KINDS } from './backup-manifest';
import type { Reason, ReasonCode } from './backup-reason';
import type { Progress, RunnerPaths, RunRequest, Step } from './backup-runner';
import { RECOVERY_KEY_BYTES } from './recovery-key';

/** The first message, once. */
export interface Hello {
  type: 'hello';
  paths: RunnerPaths;
  admin: AdminProgram;
}

/** A call, without its id. */
export type Call =
  | { op: 'status'; backupKey?: Uint8Array }
  | { op: 'setUp'; parent: string; backupKey: Uint8Array; recoveryKey: Uint8Array }
  | ({ op: 'backUp' } & Omit<RunRequest, 'backupKey'> & { backupKey: Uint8Array })
  | { op: 'list'; backupKey: Uint8Array }
  | { op: 'verify'; backupKey: Uint8Array }
  | { op: 'decide'; backupKey: Uint8Array; names: string[] }
  | { op: 'remove'; backupKey: Uint8Array; name: string };

export type Op = Call['op'];

export type ToWorker = Hello | (Call & { id: number }) | { op: 'cancel'; id: number };

export type FromWorker = { id: number; progress: Progress } | { id: number; value: unknown } | { id: number; reason: Reason };

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const isRecord = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText: Check = (v) => typeof v === 'string' && v.length > 0 && !v.includes('\0');
const isPath: Check = (v) => isText(v) && isAbsolute(v as string);
const isBytes = (length: number): Check => (v) => v instanceof Uint8Array && v.length === length;
const isCount: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 1000;

const key = isBytes(KEY_BYTES);

const CALLS: Record<Op, Record<string, Check>> = {
  status: { backupKey: (v) => v === undefined || key(v) },
  setUp: { parent: isPath, backupKey: key, recoveryKey: isBytes(RECOVERY_KEY_BYTES) },
  backUp: {
    backupKey: key,
    databaseUrl: isText,
    pgBinDir: isPath,
    // Without these a restored host has lost its identity and its people's second factor.
    settings: (v) => isRecord(v) && Object.values(v).every((s) => typeof s === 'string') && isText(v.tlsPrivateKey) && isText(v.totpEncryptionKey),
    kind: (v) => BACKUP_KINDS.includes(v as never),
    retention: (v) => isRecord(v) && isCount(v.keepDaily) && isCount(v.keepWeekly),
  },
  list: { backupKey: key },
  verify: { backupKey: key },
  decide: { backupKey: key, names: (v) => Array.isArray(v) && v.every(isText) },
  remove: { backupKey: key, name: isText },
};

export function isHello(message: unknown): message is Hello {
  if (!isRecord(message) || message.type !== 'hello' || !isRecord(message.paths) || !isRecord(message.admin)) return false;
  const { paths, admin } = message;
  return (
    ['stateFile', 'blobDir', 'staging'].every((name) => isPath(paths[name])) &&
    isPath(admin.node) &&
    Array.isArray(admin.args) &&
    admin.args.every(isText)
  );
}

/** `null` for anything that is not a message the worker takes. */
export function parseCall(message: unknown): (Call & { id: number }) | { op: 'cancel'; id: number } | null {
  if (!isRecord(message) || !Number.isSafeInteger(message.id)) return null;
  if (message.op === 'cancel') return { op: 'cancel', id: message.id as number };
  if (typeof message.op !== 'string' || !Object.hasOwn(CALLS, message.op)) return null;
  const fields = Object.entries(CALLS[message.op as Op]);
  return fields.every(([name, check]) => check(message[name])) ? (message as unknown as Call & { id: number }) : null;
}

const STEPS: Step[] = ['preparing', 'dumping', 'encrypting', 'cleaning', 'checking'];

export function parseReply(message: unknown): FromWorker | null {
  if (!isRecord(message) || !Number.isSafeInteger(message.id)) return null;
  const { progress, reason } = message;
  if (progress !== undefined) {
    return isRecord(progress) && STEPS.includes(progress.step as Step) ? (message as unknown as FromWorker) : null;
  }
  if (reason !== undefined) {
    const good = isRecord(reason) && typeof (reason.code as ReasonCode) === 'string' && (reason.at === 'backup' || reason.at === 'data');
    return good ? (message as unknown as FromWorker) : null;
  }
  return 'value' in message ? (message as unknown as FromWorker) : null;
}
