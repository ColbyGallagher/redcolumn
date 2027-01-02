// Restores a workspace from a backup folder and the recovery key, on this computer or another
// (plan 7.3). No Electron imports.
//
// The backup is only read. It is written out, checked byte for byte, into a new workspace beside the
// live one, loaded into a new database there and checked again, and only then switched in
// (restore-switch.ts). Until that switch a failure, a cancel or a crash leaves the live one as it was.
//
// The restored host keeps the old one's key, so it has the same identity and colleagues need no new
// link. Two hosts with one identity would drift apart, so the caller has to say that the old one is
// off, and the result repeats the warning.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { BackupClient } from './backup-client';
import { reasonOf, type ReasonCode } from './backup-reason';
import { isFileUses, isLeftOut, type FileUse, type LeftOutFile } from './backup-state';
import { issueCertificate, spkiPin } from './certificate';
import { HostError, pathsOf, writeHostConfig, writeSecrets, type HostConfig, type HostPaths, type HostSecrets, type SecretCipher } from './config';
import { SERVER_PORT, type Database, type HostParts } from './controller';
import { DATABASE_USER } from './pgClient';
import { DATABASE_NAME } from './postgres';
import {
  discardRestore, liveDatabaseRunning, newRecord, readRecord, switchWorkspaces, undoSwitch, writeRecord, type RestoreRecord, type SwitchOptions,
} from './restore-switch';
import { parseRecoveryKey } from './recovery-key';

export type RestoreStep = 'preparing' | 'reading' | 'database' | 'switching';

export type RestoreFailure =
  | ReasonCode
  | HostError['code']
  | 'recovery_key_typo'
  /** The person has not said that the old host is off. */
  | 'confirm_old_host_off'
  /** This computer is hosting, or another copy of the app is at work here. */
  | 'host_running'
  /** The backup was made by a newer version of redcolumn. */
  | 'newer_version'
  /** Its database holds more than redcolumn makes: nothing of it was run. */
  | 'backup_not_trusted'
  /** What was restored does not match the backup's own list. Nothing was changed. */
  | 'verification_failed'
  | 'restore_failed'
  /** The switch was begun and could not be finished or undone: the next start finishes it. */
  | 'restore_unfinished';

export type RestoreNotice =
  /** Sessions and links from before are ended: sign in again, and send unused invitations again. */
  | 'everyone_signs_in_again'
  /**
   * Accounts, project memberships and passwords are as they were when the backup was made: anyone removed
   * since can sign in again, and a password changed since is the old one. The admins are listed to check.
   */
  | 'access_as_of_backup'
  /** Files that were lost before the backup was made are not in it: `missing` says where they were used. */
  | 'files_missing'
  /**
   * Files that could not be read when the backup was made are not in it: `unreadable` says where they were
   * used. The old computer, or the workspace set aside, may still have them.
   */
  | 'files_unreadable'
  /** Work synced after the backup was made is not in it. */
  | 'later_work_lost'
  /** The old computer must not host this workspace again: it has the same identity. */
  | 'old_host_must_stay_off'
  /** Something else has the port that invite links name: it has to be freed before hosting. */
  | 'server_port_busy'
  /** What was here before has been set aside, not deleted. */
  | 'old_data_kept';

export type RestoreResult =
  /** `kept`: the set-aside workspace that holds what was here, as `setAside` lists it. */
  | {
      ok: true;
      madeAt: string;
      kept: string | null;
      backups: { ok: true } | { ok: false; code: ReasonCode };
      admins: AdminAccount[];
      /** With the notice `files_missing`. */
      missing?: FileUse[];
      /** How many there are in all, more than `missing` holds where that was cut short. */
      missingCount?: number;
      /** With the notice `files_unreadable`, and how many there are in all. */
      unreadable?: FileUse[];
      unreadableCount?: number;
      /** The same for `admins`, and there only when they are cut short. */
      adminCount?: number;
      notices: RestoreNotice[];
    }
  /** `needed`: with `disk_full` from the look before anything is written, the bytes to have free. */
  | { ok: false; code: RestoreFailure; needed?: number };

/** Who can administer the restored host. */
export interface AdminAccount {
  name: string;
  email: string;
}

export interface RestoreInput {
  /** From a dialog of the main process, never from the page. */
  folder: string;
  /** As `restorable` listed them. */
  store: string;
  name: string;
  recoveryKey: string;
  confirmOldHostOff: boolean;
}

export interface RestoreDeps {
  parts: HostParts;
  client: Pick<BackupClient, 'extract' | 'newStore' | 'discardStore'>;
  cipher: SecretCipher;
  log?: (event: string, code?: string) => void;
  /** For tests of a crash: told as each step begins. */
  at?: (point: string) => Promise<void> | void;
  rename?: SwitchOptions['rename'];
}

/** A dump and its loading take this long at most: only something stuck reaches it. */
const ADMIN_LIMIT_MS = 6 * 60 * 60_000;

class Refused extends Error {
  readonly code: RestoreFailure;
  constructor(code: RestoreFailure) {
    super(code);
    this.code = code;
  }
}

const ADMIN_CODES: Record<string, RestoreFailure> = {
  backup_newer: 'newer_version',
  backup_invalid: 'damaged',
  backup_not_trusted: 'backup_not_trusted',
  verification_failed: 'verification_failed',
  disk_full: 'disk_full',
  cancelled: 'cancelled',
};

function codeOf(err: unknown): RestoreFailure {
  if (err instanceof Refused) return err.code;
  if (err instanceof HostError) return err.code === 'instance_locked' ? 'host_running' : err.code;
  if ((err as NodeJS.ErrnoException | null)?.code === 'ENOSPC') return 'disk_full';
  if ((err as Error | null)?.name === 'ComponentError') return (err as { code: HostError['code'] }).code;
  return (err as Error | null)?.name === 'RunnerError' ? reasonOf(err).code : 'restore_failed';
}

/** Puts the restored files on disk, as a power cut after the switch must not find them short. */
async function flushFiles(dir: string): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true }).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  });
  for (const entry of entries.filter((e) => e.isFile())) {
    const handle = await fs.open(path.join(entry.parentPath, entry.name), 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

/** What the admin program listed, as far as it is a list of accounts. */
function adminAccounts(listed: unknown): AdminAccount[] {
  return (Array.isArray(listed) ? listed : []).flatMap((account) => {
    const { name, email } = (account ?? {}) as Partial<AdminAccount>;
    return typeof name === 'string' && typeof email === 'string' ? [{ name, email }] : [];
  });
}

/** What the admin program listed, as far as it is a list of uses; none if it listed nothing. */
function fileUses(listed: unknown): FileUse[] | undefined {
  return Array.isArray(listed) ? listed.filter((use): use is FileUse => isFileUses([use])) : undefined;
}

/**
 * The files the backup lacked, as the admin program wrote them beside what it restored: too long a list for
 * its one line of result. None where it wrote none, or what cannot be read.
 */
async function leftOutFiles(dir: string): Promise<LeftOutFile[]> {
  const listed: unknown = await fs.readFile(path.join(dir, 'left-out.json'), 'utf8').then(JSON.parse).catch(() => []);
  return (Array.isArray(listed) ? listed : []).flatMap((entry) => {
    const { sha256, reason, uses } = (entry ?? {}) as Partial<LeftOutFile>;
    const file = { sha256, reason, uses, accepted: false };
    return isLeftOut([file]) && /^[0-9a-f]{64}$/.test(file.sha256!) ? [file as LeftOutFile] : [];
  });
}

const count = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : undefined);

/** The identity in a backup's settings. Without a usable one it is not a backup of a host. */
function identity(settings: Record<string, string>, now: Date) {
  const { tlsPrivateKey, totpEncryptionKey } = settings;
  if (!tlsPrivateKey || !totpEncryptionKey || totpEncryptionKey.length < 16) throw new Refused('damaged');
  try {
    const certificate = issueCertificate({ privateKey: tlsPrivateKey, names: [], addresses: ['127.0.0.1'], now });
    return { tlsPrivateKey, totpEncryptionKey, hostId: spkiPin(certificate) };
  } catch {
    throw new Refused('damaged');
  }
}

export async function restoreWorkspace(
  deps: RestoreDeps,
  input: RestoreInput,
  { signal = new AbortController().signal, onProgress }: { signal?: AbortSignal; onProgress?: (step: RestoreStep) => void } = {},
): Promise<RestoreResult> {
  const { parts, client, cipher, log } = deps;
  const { paths, clock } = parts;
  const parsed = parseRecoveryKey(input.recoveryKey);
  if (!parsed.ok) return { ok: false, code: 'recovery_key_typo' };
  if (!input.confirmOldHostOff) return { ok: false, code: 'confirm_old_host_off' };
  const recoveryKey = parsed.key;

  const step = async <T>(point: string, work: () => Promise<T>): Promise<T> => {
    if (signal.aborted) throw new Refused('cancelled');
    await deps.at?.(point);
    const result = await work();
    if (signal.aborted) throw new Refused('cancelled');
    return result;
  };
  const switching: SwitchOptions = {
    rename: deps.rename,
    // The one started here is stopped before this is asked.
    stopStaging: async () => {},
  };

  let lock: Awaited<ReturnType<HostParts['lock']>> | undefined;
  let record: RestoreRecord | undefined;
  let database: Database | undefined;
  let committed = false;
  /** Undoes the making of the new store. */
  let discardStore: (() => Promise<unknown>) | undefined;
  try {
    lock = await step('lock', () => parts.lock());
    if (await liveDatabaseRunning(parts)) throw new Refused('host_running');
    // Still there after the lock dealt with it: something of an earlier restore cannot be cleared away.
    if (await readRecord(paths)) throw new Refused('files_failed');
    onProgress?.('preparing');
    await step('folders', () => parts.checkFolders());
    const binDir = await step('install', () => parts.install({ full: false, signal, onProgress: () => {} }));

    record = newRecord(new Date(clock.now()));
    const staging: HostPaths = pathsOf(paths.root, record.staging);
    const extracted = path.join(staging.staging, 'extract');
    await step('record.building', () => writeRecord(paths, record!));
    await step('staging', () => fs.mkdir(staging.staging, { recursive: true }));

    onProgress?.('reading');
    const source = { folder: input.folder, store: input.store, recoveryKey };
    const { createdAt, settings } = await step('extract', () => client.extract({ ...source, name: input.name, outDir: extracted }, { signal }));
    record = { ...record, madeAt: createdAt };
    const { tlsPrivateKey, totpEncryptionKey, hostId } = identity(settings, new Date(clock.now()));

    onProgress?.('database');
    const random = () => randomBytes(32).toString('base64url');
    // A new database and a new backup store have new secrets: only who the host is comes from the backup.
    const secrets: HostSecrets = { postgresPassword: random(), tlsPrivateKey, totpEncryptionKey, backupKey: random() };
    await step('secrets', () => writeSecrets(staging, cipher, secrets));
    const databasePort = await step('database.port', () => parts.chooseDatabasePort());
    database = parts.database(binDir, secrets.postgresPassword, databasePort, staging);
    await step('database.init', () => database!.init());
    await step('database.start', () => database!.start({ signal }));
    const databaseUrl = `postgres://${DATABASE_USER}:${secrets.postgresPassword}@127.0.0.1:${databasePort}/${DATABASE_NAME}`;
    const restored = await step('database.restore', () =>
      parts.runAdmin(binDir, { task: 'restore', databaseUrl, blobDir: staging.blobs, fromDir: extracted, pgBinDir: binDir }, { signal, timeoutMs: ADMIN_LIMIT_MS }),
    );
    if (!restored.ok) throw new Refused(ADMIN_CODES[restored.error.code] ?? 'restore_failed');
    const leftOut = await leftOutFiles(extracted);
    await step('database.stop', () => database!.stop());
    database = undefined;
    // The dump is not encrypted.
    await step('extract.remove', () => fs.rm(extracted, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

    // A new store, locked with the key just typed. That it cannot be made does not keep the data back.
    const newStore = await step('store', () =>
      // Not cancelled part way: what it has made must be known, to be removed again.
      client.newStore({ ...source, backupKey: Buffer.from(secrets.backupKey, 'base64url'), stateFile: path.join(staging.instance, 'backup-state.json'), leftOut })
        .then((made) => {
          discardStore = () => client.discardStore({ folder: input.folder, recoveryKey, store: path.basename(made.folder) });
          return { ok: true as const, folder: made.folder };
        }, (err) => ({ ok: false as const, code: reasonOf(err).code })),
    );

    const recorded = Number(settings.serverPort);
    let port = Number.isInteger(recorded) && recorded >= 1024 && recorded <= 65535 ? recorded : SERVER_PORT;
    const busy = !(await parts.serverPortFree(port));
    // Who may connect is a choice about this computer: it stays where this computer is that host already.
    // Waiting for a first device starts again.
    const live = await parts.readConfig().catch(() => null);
    const config: HostConfig = {
      version: 1,
      hostId,
      displayName: settings.displayName?.trim() || 'redcolumn',
      createdAt: Number.isNaN(Date.parse(settings.createdAt ?? '')) ? createdAt : settings.createdAt!,
      port,
      postgres: { build: parts.build, port: databasePort },
      startWithWindows: live?.hostId === hostId ? live.startWithWindows : false,
      keepAwake: live?.hostId === hostId ? live.keepAwake : true,
      // A backup does not carry the choice.
      projectCreation: 'admins',
      ...(live?.hostId === hostId && live.allowNetwork && { allowNetwork: true as const }),
      backup: {
        folder: newStore.ok ? newStore.folder : null,
        time: '12:30',
        keepDaily: 7,
        keepWeekly: 4,
        lastSuccess: null,
        lastError: null,
        recoveryKeyConfirmed: true,
      },
    };
    await step('config', () => writeHostConfig(staging, config));
    await step('flush', () => flushFiles(staging.blobs));

    // The point of no return: from here a crash is finished forwards.
    record = { ...record, phase: 'switching' };
    onProgress?.('switching');
    if (signal.aborted) throw new Refused('cancelled');
    // Not through `step`: once this is on disk there is no calling it off.
    await deps.at?.('record.switching');
    await writeRecord(paths, record);
    committed = true;
    await deps.at?.('switch');
    const setAside = await switchWorkspaces(paths, record, switching);
    // Only a workspace counts: a folder of logs set aside is not anyone's data.
    const aside = pathsOf(paths.root, record.aside);
    const kept = await Promise.all([aside.hostJson, aside.pgdata, aside.blobs].map((p) => fs.stat(p).then(() => true, () => false)));
    const missing = fileUses(restored.missing);
    const missingCount = count(restored.missingCount);
    const unreadable = fileUses(restored.unreadable);
    const unreadableCount = count(restored.unreadableCount);
    const adminCount = count(restored.adminCount);
    return {
      ok: true,
      madeAt: createdAt,
      kept: kept.includes(true) ? setAside : null,
      backups: newStore.ok ? { ok: true } : { ok: false, code: newStore.code },
      admins: adminAccounts(restored.admins),
      ...(missing && { missing }),
      ...(missingCount !== undefined && { missingCount }),
      ...(unreadable && { unreadable }),
      ...(unreadableCount !== undefined && { unreadableCount }),
      ...(adminCount !== undefined && { adminCount }),
      notices: [...(missing ? ['files_missing' as const] : []), ...(unreadable ? ['files_unreadable' as const] : []), 'later_work_lost', 'access_as_of_backup', 'old_host_must_stay_off', 'everyone_signs_in_again', ...(busy ? ['server_port_busy' as const] : []), ...(kept.includes(true) ? ['old_data_kept' as const] : [])],
    };
  } catch (err) {
    let code = codeOf(err);
    log?.('restore_failed', code);
    if (committed && record) code = (await undoSwitch(paths, record, switching)) ? 'files_failed' : 'restore_unfinished';
    else if (record) {
      const stopped = await database?.stop().then(() => true, (stopping) => (log?.('stop_failed', codeOf(stopping)), false));
      // Files a server may still be using are left, and whoever takes the lock next tries again.
      if (stopped !== false) await discardRestore(paths, { ...record, phase: 'building' }, switching).catch((left) => log?.('restore_left', codeOf(left)));
    }
    // Not while a switch may still move the new workspace in, which writes there.
    if (code !== 'restore_unfinished') await discardStore?.().catch((left) => log?.('store_left', codeOf(left)));
    const needed = (err as Error | null)?.name === 'RunnerError' ? reasonOf(err).needed : undefined;
    return needed === undefined ? { ok: false, code } : { ok: false, code, needed };
  } finally {
    await lock?.release();
  }
}
