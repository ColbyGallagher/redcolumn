// Admin tasks for another program to call. One JSON request arrives on stdin, one task runs, and one
// JSON result line goes to stdout. Logs go to stderr.
//
// The request carries the database address and passwords, so nothing here reads them from arguments
// or the environment, and nothing writes them out: a failed result is an error code, and the log
// records error codes only. An error's own message is never passed on, because it can quote the
// request, a connection string or the contents of the database.
//
// The caller must close stdin, since the request is read to its end, and set its own time limit: a
// backup or restore runs for as long as the data takes, and nothing here gives up on it. If a restore
// ends with no result, or with `task: null`, the caller cannot know whether the database was replaced.
import { realpathSync } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import {
  AdminError,
  defaultExecPgDump,
  runBackup,
  runRestore,
  runVerify,
  usesOfFiles,
  type FileUse,
  type PgDumpExecutor,
  type PgRestoreExecutor,
  type VerifyReport,
} from './admin.ts';
import { createLocalUser, hashPassword, OIDC_NO_PASSWORD_SENTINEL, resetLocalUserPassword } from './auth.ts';
import { createDb, type DbHandle } from './db.ts';
import type { Database } from './schema.ts';
import { createLogger } from './logger.ts';
import { checkMigrations, MigrationRefusal, runMigrations } from './migrate.ts';
import { scramClient, SIGN_IN_REFUSED } from './scramClient.ts';
import { endSignIns, restoreUntrusted } from './untrustedRestore.ts';

export const MAX_REQUEST_BYTES = 64 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;
// The database is the app's own, so nothing but SCRAM is answered, by this program or by the tools it
// runs: whatever else is on that port is never sent the password.
const SignInClient = scramClient();
const TOOL_AUTH = 'scram-sha-256';

const execPgDump: PgDumpExecutor = (databaseUrl, outFile, options) =>
  defaultExecPgDump(databaseUrl, outFile, { ...options, requireAuth: TOOL_AUTH });

export type HostAdminRequest =
  | {
      task: 'createAdmin';
      databaseUrl: string;
      email: string;
      name: string;
      password: string;
      /**
       * Only from a setup that has not finished, so the server has never run: the account an earlier
       * try made takes this address, name and password.
       */
      setupUnfinished?: boolean;
    }
  | { task: 'backup'; databaseUrl: string; blobDir: string; outDir: string; pgBinDir: string }
  /** `backup` without copying the stored files: the manifest lists them where they are. */
  | { task: 'backupInPlace'; databaseUrl: string; blobDir: string; outDir: string; pgBinDir: string; badFiles?: 'list' }
  | { task: 'restore'; databaseUrl: string; blobDir: string; fromDir: string; pgBinDir: string }
  | { task: 'verify'; databaseUrl: string; blobDir: string }
  | { task: 'migrationStatus'; databaseUrl: string }
  // For whoever sits at the hosting computer, who can read all it holds anyway. Safe beside a running server.
  | { task: 'listAccounts'; databaseUrl: string }
  /** Signs that account out everywhere and ends a lockout. Two-factor stays. */
  | { task: 'resetPassword'; databaseUrl: string; email: string; password: string }
  /** A further server admin. It joins no project by itself. */
  | { task: 'addAdmin'; databaseUrl: string; email: string; name: string; password: string };

export type HostAdminTask = HostAdminRequest['task'];

export type MigrationState = 'current' | 'pending' | 'newer' | 'mismatched';

export interface HostAccount {
  name: string;
  email: string;
  admin: boolean;
  disabled: boolean;
  /** Too many wrong passwords, for now. */
  locked: boolean;
  twoFactor: boolean;
  /** Signs in through an identity provider only, and has no password here. */
  provider: boolean;
}

const LEFT_OUT_FILENAME = 'left-out.json';

/** Two files of one document are said once. */
const once = (uses: FileUse[]) => [...new Map(uses.map((use) => [JSON.stringify([use.project, use.document]), use])).values()];

/** As much of a list as a result takes: the app keeps only the end of a very long line, which is then no result. */
function upTo<T>(list: T[]): T[] {
  let size = 0;
  let count = 0;
  while (count < list.length && count < 500 && (size += JSON.stringify(list[count]).length) < 400_000) count++;
  return list.slice(0, count);
}

export type HostAdminSuccess =
  | { ok: true; task: 'createAdmin'; userId: string; email: string }
  | { ok: true; task: 'backup' | 'backupInPlace'; schemaVersion: string | null; blobCount: number }
  /**
   * `admins`: who can administer the restored host, as the backup had them. `missing`: where the files the
   * backup already lacked are used, and `unreadable` the same for those it could not read. Each list may be cut short (`upTo`): `adminCount`, there only then, and
   * `missingCount` say how long it is. The whole of `missing`, by file, is written to `left-out.json` in `fromDir`.
   */
  | { ok: true; task: 'restore'; schemaVersion: string | null; blobCount: number; pendingMigrations: string[]; admins: { name: string; email: string }[]; adminCount?: number; missing?: FileUse[]; missingCount?: number; unreadable?: FileUse[]; unreadableCount?: number }
  | { ok: true; task: 'verify' }
  /** Admins first. `count` says how long the list is, which may be cut short (`upTo`). */
  | { ok: true; task: 'listAccounts'; accounts: HostAccount[]; count: number }
  | { ok: true; task: 'resetPassword' | 'addAdmin' }
  | {
      ok: true;
      task: 'migrationStatus';
      /** `newer`: a newer version of the app migrated this database. */
      state: MigrationState;
      applied: string[];
      pending: string[];
      mismatched: string[];
      unknown: string[];
    };

export type HostAdminErrorCode =
  | 'invalid_request'
  | 'database_auth_failed'
  /** It did not ask for SCRAM-SHA-256, or did not prove that it knows the password. */
  | 'database_sign_in_refused'
  | 'database_unavailable'
  | 'database_newer'
  | 'migration_mismatch'
  | 'user_exists'
  /** `resetPassword`: nobody has that address. */
  | 'no_account'
  /** `resetPassword`: a disabled account is left as it is. */
  | 'account_disabled'
  /** `resetPassword`: the account signs in through its provider only, and is given no password. */
  | 'account_provider'
  /** `createAdmin` with `setupUnfinished`: more is there than one account nobody has tried to sign in to. */
  | 'account_in_use'
  | 'folder_unusable'
  | 'disk_full'
  | 'output_not_empty'
  | 'backup_invalid'
  | 'backup_newer'
  /** `restore`: the dump holds more than the migrations make, or asks for more than loading rows. */
  | 'backup_not_trusted'
  | 'pg_tools_unavailable'
  | 'backup_failed'
  /** A file the database lists is missing from the blob folder, or is damaged. */
  | 'files_missing'
  | 'restore_failed'
  | 'verification_failed'
  | 'internal_error';

/** A damaged install can have a problem per file, so a list is cut to its first entries. */
const MAX_LISTED_PROBLEMS = 100;

export interface ProblemList {
  count: number;
  first: string[];
}

export interface VerificationProblems {
  pendingMigrations: ProblemList;
  mismatchedMigrations: ProblemList;
  unknownMigrations: ProblemList;
  missingBlobs: ProblemList;
  mismatchedBlobs: ProblemList;
  nonMonotonicStreams: ProblemList;
}

export interface HostAdminError {
  code: HostAdminErrorCode;
  /** `invalid_request`: the field at fault, when it is one this program knows. */
  field?: string;
  /** `verify`, `verification_failed`: what was found. */
  problems?: VerificationProblems;
  /** `restore`: true if the database had already been replaced when the task failed. */
  databaseChanged?: boolean;
}

export type HostAdminFailure = { ok: false; task: HostAdminTask | null; error: HostAdminError };
export type HostAdminResult = HostAdminSuccess | HostAdminFailure;

function failure(
  task: HostAdminTask | null,
  code: HostAdminErrorCode,
  extra: Omit<HostAdminError, 'code'> = {},
): HostAdminFailure {
  return { ok: false, task, error: { code, ...extra } };
}

function problemsIn(report: VerifyReport): VerificationProblems {
  const list = (entries: string[]) => ({ count: entries.length, first: entries.slice(0, MAX_LISTED_PROBLEMS) });
  return {
    pendingMigrations: list(report.migrations.pending),
    mismatchedMigrations: list(report.migrations.mismatched),
    unknownMigrations: list(report.migrations.unknown),
    missingBlobs: list(report.missingBlobs),
    mismatchedBlobs: list(report.mismatchedBlobs),
    nonMonotonicStreams: list(report.nonMonotonicStreams),
  };
}

type FieldCheck = (value: string) => boolean;

const isPath: FieldCheck = (value) => isAbsolute(value);

/** A full `postgres://user:password@host:port/database` address, so nothing is filled in from the environment. */
const isDatabaseUrl: FieldCheck = (value) => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return false;
    if (!url.hostname || !url.port || !url.username || !url.password || url.hash) return false;
    if (!/^\/[^/]+$/.test(url.pathname)) return false;
    for (const part of [url.username, url.password, url.pathname]) decodeURIComponent(part);
    // A parameter can override the address above, for one reader of it and not another.
    return url.search === '';
  } catch {
    return false;
  }
};

// The same rules as createLocalUser, so a bad value is reported as one.
const isEmail: FieldCheck = (value) => value.trim().includes('@');
const isName: FieldCheck = (value) => value.trim().length > 0;
const isPassword: FieldCheck = (value) => value.length >= 8;

// Every field is required, `setupUnfinished` of createAdmin aside. The tools come from the named folder only, never from a search for them.
const FIELDS: Record<HostAdminTask, Record<string, FieldCheck>> = {
  createAdmin: { databaseUrl: isDatabaseUrl, email: isEmail, name: isName, password: isPassword },
  backup: { databaseUrl: isDatabaseUrl, blobDir: isPath, outDir: isPath, pgBinDir: isPath },
  backupInPlace: { databaseUrl: isDatabaseUrl, blobDir: isPath, outDir: isPath, pgBinDir: isPath },
  restore: { databaseUrl: isDatabaseUrl, blobDir: isPath, fromDir: isPath, pgBinDir: isPath },
  verify: { databaseUrl: isDatabaseUrl, blobDir: isPath },
  migrationStatus: { databaseUrl: isDatabaseUrl },
  listAccounts: { databaseUrl: isDatabaseUrl },
  resetPassword: { databaseUrl: isDatabaseUrl, email: isEmail, password: isPassword },
  addAdmin: { databaseUrl: isDatabaseUrl, email: isEmail, name: isName, password: isPassword },
};

/** Fields that may be left out. */
const OPTIONAL: Partial<Record<HostAdminTask, Record<string, FieldCheck>>> = {
  backupInPlace: { badFiles: (value) => value === 'list' },
};

export function parseHostAdminRequest(
  text: string,
): { ok: true; request: HostAdminRequest } | { ok: false; result: HostAdminFailure } {
  const refuse = (task: HostAdminTask | null, field?: string) => ({
    ok: false as const,
    result: failure(task, 'invalid_request', field === undefined ? {} : { field }),
  });

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refuse(null);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return refuse(null);
  const body = raw as Record<string, unknown>;
  if (typeof body.task !== 'string' || !Object.hasOwn(FIELDS, body.task)) return refuse(null, 'task');
  const task = body.task as HostAdminTask;
  const fields = FIELDS[task];
  const optional = OPTIONAL[task] ?? {};

  for (const key of Object.keys(body)) {
    // The unknown name is not repeated: a mistaken request may have a secret there.
    if (key === 'setupUnfinished' && task === 'createAdmin') {
      if (typeof body[key] !== 'boolean') return refuse(task, key);
    } else if (key !== 'task' && !Object.hasOwn(fields, key) && !Object.hasOwn(optional, key)) return refuse(task);
  }
  const given = Object.entries(optional).filter(([field]) => Object.hasOwn(body, field));
  for (const [field, check] of [...Object.entries(fields), ...given]) {
    const value = body[field];
    if (typeof value !== 'string' || value.includes('\0') || !check(value)) return refuse(task, field);
  }
  return { ok: true, request: body as HostAdminRequest };
}

/** What a test puts in place of the PostgreSQL tools, on a machine without them. */
export interface HostAdminTools {
  execPgDump?: PgDumpExecutor;
  execPgRestore?: PgRestoreExecutor;
}

const FOLDER_ERRORS = new Set([
  'EACCES',
  'EEXIST',
  'EISDIR',
  'ENAMETOOLONG',
  'ENOENT',
  'ENOTDIR',
  'EPERM',
  'EROFS',
]);

interface Cause {
  name?: string;
  code?: string | number;
  syscall?: string;
  /** What a PostgreSQL tool wrote before it failed. */
  stderr?: unknown;
}

function classify(task: HostAdminTask, err: unknown): HostAdminErrorCode {
  if (err instanceof AdminError || err instanceof MigrationRefusal) return err.code;
  const { code, syscall, stderr } = (err ?? {}) as Cause;
  // On a later connection than the one that signed in first.
  if (code === SIGN_IN_REFUSED) return 'database_sign_in_refused';
  if (syscall?.startsWith('spawn')) return 'pg_tools_unavailable';
  // A tool that fills the disk only says so in its output, and exits like after any other error.
  if (code === 'ENOSPC' || (typeof stderr === 'string' && stderr.includes('No space left on device'))) return 'disk_full';
  if (typeof code === 'string' && FOLDER_ERRORS.has(code)) return 'folder_unusable';
  if ((task === 'createAdmin' || task === 'addAdmin') && code === '23505') return 'user_exists';
  if (task === 'backup' || task === 'backupInPlace') return 'backup_failed';
  if (task === 'restore') return 'restore_failed';
  return 'internal_error';
}

/** Only fields that cannot quote the request or the database. */
function describeCause(err: unknown): { errorName?: string; errorCode?: string | number } {
  const { name, code } = (err ?? {}) as Cause;
  return { errorName: name, errorCode: code };
}

/** Signs in once with a time limit, to tell a refused password from a server that is not there. */
async function probeDatabase(databaseUrl: string): Promise<void> {
  const client = new SignInClient({ connectionString: databaseUrl, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  client.on('error', () => {});
  try {
    await client.connect();
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** A blob folder that is not there yet is empty; a file in its place is a mistake worth reporting. */
async function isFileInPlaceOfFolder(dir: string): Promise<boolean> {
  try {
    return !(await stat(dir)).isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Whether there is more than an unfinished setup's own account, untouched: a second account, anyone
 * who has signed in or tried to, a second factor or a project. It runs before the migrations too, so
 * a table or a column may not be there yet.
 */
async function isInUse(db: Kysely<Database>): Promise<boolean> {
  const rows = async (table: string) => {
    const { rows: found } = await sql<{ there: boolean }>`SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS there`.execute(db);
    if (!found[0]!.there) return [];
    // As JSON, so that a column a later migration adds can be asked about without naming it in SQL.
    const result = await sql<{ row: Record<string, unknown> }>`SELECT to_jsonb(t) AS row FROM ${sql.table(table)} AS t LIMIT 2`.execute(db);
    return result.rows.map((r) => r.row);
  };
  const users = await rows('users');
  if (users.length > 1 || users.some((u) => Number(u.failed_login_attempts ?? 0) > 0 || (u.locked_until ?? null) !== null)) return true;
  for (const table of ['sessions', 'desktop_refresh_tokens', 'user_totp', 'projects']) {
    if ((await rows(table)).length > 0) return true;
  }
  return false;
}

/**
 * The first account of a setup that has not finished: made if there is none, and otherwise the one
 * an earlier try made takes the new address, name and password, so that a mistyped address does not
 * stay as a second admin. `null`, with nothing changed, if the database is in use.
 */
async function createSetupAccount(
  db: Kysely<Database>,
  input: { email: string; name: string; password: string },
): Promise<{ id: string; email: string } | null> {
  const email = input.email.trim();
  const passwordHash = await hashPassword(input.password);
  return db.transaction().execute(async (trx) => {
    // No account can be added, and nobody can sign in, between the look and the change.
    await sql`LOCK TABLE users IN EXCLUSIVE MODE`.execute(trx);
    if (await isInUse(trx)) return null;
    const user = await trx.selectFrom('users').select('id').executeTakeFirst();
    if (!user) return createLocalUser(trx, { ...input, role: 'admin' });
    await trx
      .updateTable('users')
      .set({
        email,
        email_lower: email.toLowerCase(),
        name: input.name.trim(),
        password_hash: passwordHash,
        role: 'admin',
        is_admin: true,
        disabled_at: null,
        updated_at: sql<Date>`NOW()`,
      })
      .where('id', '=', user.id)
      .execute();
    return { id: user.id, email };
  });
}

async function listAccounts(db: Kysely<Database>): Promise<HostAccount[]> {
  const { rows } = await sql<HostAccount>`
    SELECT u.name, u.email, u.is_admin AS admin, u.disabled_at IS NOT NULL AS disabled,
      COALESCE(u.locked_until > now(), false) AS locked,
      EXISTS (SELECT 1 FROM user_totp t WHERE t.user_id = u.id AND t.enabled_at IS NOT NULL) AS "twoFactor",
      u.password_hash = ${OIDC_NO_PASSWORD_SENTINEL} AS provider
    FROM users u ORDER BY u.is_admin DESC, u.email_lower`.execute(db);
  return rows;
}

async function runTask(
  request: HostAdminRequest,
  { db, pool }: DbHandle,
  tools: HostAdminTools,
  onDatabaseReplaced: () => void,
): Promise<HostAdminResult> {
  if ('blobDir' in request) {
    if (await isFileInPlaceOfFolder(request.blobDir)) return failure(request.task, 'folder_unusable');
  }

  switch (request.task) {
    case 'createAdmin': {
      // Looked at before migrating as well: a database in use is not changed at all.
      if (request.setupUnfinished && (await isInUse(db))) return failure(request.task, 'account_in_use');
      await runMigrations(pool);
      const { email, name, password } = request;
      const user = request.setupUnfinished
        ? await createSetupAccount(db, { email, name, password })
        : await createLocalUser(db, { email, name, password, role: 'admin' });
      if (!user) return failure(request.task, 'account_in_use');
      return { ok: true, task: request.task, userId: user.id, email: user.email };
    }
    case 'backup':
    case 'backupInPlace': {
      const { databaseUrl, blobDir, outDir, pgBinDir } = request;
      const manifest = await runBackup({
        databaseUrl,
        pool,
        blobDir,
        outDir,
        pgBinDir,
        execPgDump: tools.execPgDump ?? execPgDump,
        copyBlobs: request.task === 'backup',
        listBadFiles: request.task === 'backupInPlace' && request.badFiles === 'list',
      });
      return {
        ok: true,
        task: request.task,
        schemaVersion: manifest.schemaVersion,
        blobCount: manifest.blobs.length,
      };
    }
    case 'restore': {
      const { databaseUrl, blobDir, fromDir, pgBinDir } = request;
      // The dump is not trusted: only its rows are taken (untrustedRestore.ts).
      const restore: PgRestoreExecutor =
        tools.execPgRestore ??
        ((url, dumpFile, options) => restoreUntrusted(url, dumpFile, { ...options, pool, requireAuth: TOOL_AUTH }));
      const { manifest, verification } = await runRestore({
        databaseUrl,
        pool,
        blobDir,
        fromDir,
        pgBinDir,
        // The written-out backup is thrown away after this: moving needs room for the files only once.
        moveBlobs: true,
        allowLost: true,
        execPgRestore: async (...args) => {
          // One transaction: it replaces the database only if it succeeds.
          await restore(...args);
          onDatabaseReplaced();
        },
      });
      // After the rows have been counted against the backup's, and before anything is served from them.
      await endSignIns(pool);
      const { rows: admins } = await pool.query<{ name: string; email: string }>(
        'SELECT name, email FROM users WHERE is_admin AND disabled_at IS NULL ORDER BY email_lower',
      );
      let missing: FileUse[] | undefined;
      let unreadable: FileUse[] | undefined;
      const { lost = [], unreadable: unread = [] } = manifest;
      if (lost.length + unread.length > 0) {
        const uses = await usesOfFiles(pool, new Set([...lost, ...unread].map((file) => file.path)));
        const usedBy = (files: typeof lost) => once(files.flatMap((file) => uses.get(file.path) ?? []));
        const byContent = new Map<string, { reason: 'missing' | 'unreadable'; uses: FileUse[] }>();
        for (const [files, reason] of [[lost, 'missing'], [unread, 'unreadable']] as const) {
          for (const file of files) {
            const known = byContent.get(file.sha256)?.uses ?? [];
            byContent.set(file.sha256, { reason, uses: once([...known, ...(uses.get(file.path) ?? [])]) });
          }
        }
        // For the record of backups of the restored host. It does not fit the result's one line.
        const whole = [...byContent].map(([sha256, file]) => ({ sha256, ...file }));
        await writeFile(join(fromDir, LEFT_OUT_FILENAME), JSON.stringify(whole), { flag: 'wx', mode: 0o600 });
        if (lost.length > 0) missing = usedBy(lost);
        if (unread.length > 0) unreadable = usedBy(unread);
      }
      const shownAdmins = upTo(admins);
      return {
        ok: true,
        task: request.task,
        schemaVersion: manifest.schemaVersion,
        blobCount: manifest.blobs.length,
        pendingMigrations: verification.migrations.pending,
        admins: shownAdmins,
        ...(shownAdmins.length < admins.length && { adminCount: admins.length }),
        ...(missing && { missing: upTo(missing), missingCount: missing.length }),
        ...(unreadable && { unreadable: upTo(unreadable), unreadableCount: unreadable.length }),
      };
    }
    case 'verify': {
      const report = await runVerify({ pool, blobDir: request.blobDir });
      if (!report.ok) return failure(request.task, 'verification_failed', { problems: problemsIn(report) });
      return { ok: true, task: request.task };
    }
    case 'listAccounts': {
      const accounts = await listAccounts(db);
      return { ok: true, task: request.task, accounts: upTo(accounts), count: accounts.length };
    }
    case 'resetPassword': {
      const account = await db
        .selectFrom('users')
        .select(['disabled_at', 'password_hash'])
        .where('email_lower', '=', request.email.trim().toLowerCase())
        .executeTakeFirst();
      if (!account) return failure(request.task, 'no_account');
      if (account.disabled_at !== null) return failure(request.task, 'account_disabled');
      if (account.password_hash === OIDC_NO_PASSWORD_SENTINEL) return failure(request.task, 'account_provider');
      await resetLocalUserPassword(db, request.email, request.password);
      return { ok: true, task: request.task };
    }
    case 'addAdmin': {
      const { email, name, password } = request;
      await createLocalUser(db, { email, name, password, role: 'admin' });
      return { ok: true, task: request.task };
    }
    case 'migrationStatus': {
      const status = await checkMigrations(pool);
      let state: MigrationState = 'current';
      if (status.unknown.length > 0) state = 'newer';
      else if (status.mismatched.length > 0) state = 'mismatched';
      else if (status.pending.length > 0) state = 'pending';
      return { ok: true, task: request.task, state, ...status };
    }
  }
}

export async function runHostAdminTask(
  request: HostAdminRequest,
  log: Logger,
  tools: HostAdminTools = {},
): Promise<HostAdminResult> {
  const { task } = request;
  try {
    await probeDatabase(request.databaseUrl);
  } catch (err) {
    log.error({ task, ...describeCause(err) }, 'cannot connect to the database');
    const { code } = (err ?? {}) as Cause;
    if (code === SIGN_IN_REFUSED) return failure(task, 'database_sign_in_refused');
    return failure(task, code === '28P01' || code === '28000' ? 'database_auth_failed' : 'database_unavailable');
  }

  let databaseChanged = false;
  let handle: DbHandle | undefined;
  try {
    handle = createDb(request.databaseUrl, SignInClient);
    const result = await runTask(request, handle, tools, () => {
      databaseChanged = true;
    });
    if (!result.ok && task === 'restore') result.error.databaseChanged = databaseChanged;
    return result;
  } catch (err) {
    const code = classify(task, err);
    log.error({ task, code, ...describeCause(err) }, 'task failed');
    return failure(task, code, task === 'restore' ? { databaseChanged } : {});
  } finally {
    await handle?.close().catch((err: unknown) => log.warn(describeCause(err), 'could not close the database'));
  }
}

/** The request's text, or null if it is larger than the limit or not UTF-8. */
async function readRequest(input: AsyncIterable<Buffer | string>): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_REQUEST_BYTES) return null;
    chunks.push(bytes);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

export interface HostAdminIo {
  stdin: AsyncIterable<Buffer | string>;
  stdout: (line: string) => void;
  log: Logger;
  tools?: HostAdminTools;
}

/** Reads one request, runs it, writes one result line and returns the exit code. */
export async function runHostAdmin(io: HostAdminIo): Promise<number> {
  let result: HostAdminResult;
  try {
    const text = await readRequest(io.stdin);
    const parsed = text === null ? null : parseHostAdminRequest(text);
    if (parsed === null) result = failure(null, 'invalid_request');
    else if (!parsed.ok) result = parsed.result;
    else {
      io.log.info({ task: parsed.request.task }, 'task started');
      result = await runHostAdminTask(parsed.request, io.log, io.tools);
    }
  } catch (err) {
    io.log.error(describeCause(err), 'task failed');
    result = failure(null, 'internal_error');
  }
  if (!result.ok) io.log.info({ task: result.task, code: result.error.code }, 'task refused or failed');
  io.stdout(JSON.stringify(result));
  return result.ok ? 0 : 1;
}

/** True if Node was started on this file, by its own path or through a link or junction to it. */
function isScript(): boolean {
  try {
    // Node names this module by its real path, but leaves `argv[1]` as it was typed.
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1]!)).href;
  } catch {
    return false;
  }
}

if (isScript()) {
  // First: the request names the connection, and inherited PG* variables would change it.
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase().startsWith('PG')) delete process.env[key];
  }
  // A caller that stops reading the log must not turn a good request into a failure.
  process.stderr.on('error', () => {});
  const log = createLogger('info', process.stderr);
  let answered = false;
  const stdout = (line: string, written?: () => void) => {
    if (answered) return;
    answered = true;
    process.stdout.write(`${line}
`, written);
  };
  // Node would otherwise print the error and its properties, which may quote the request.
  process.on('uncaughtException', (err) => {
    log.error(describeCause(err), 'task failed');
    process.exitCode = 1;
    stdout(JSON.stringify(failure(null, 'internal_error')), () => process.exit(1));
  });
  process.exitCode = await runHostAdmin({ stdin: process.stdin, stdout, log });
}
