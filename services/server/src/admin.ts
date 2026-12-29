import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants, createReadStream, type Dirent } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type pg from 'pg';
import { checkDbConnection } from './db.ts';
import { checkMigrations, DEFAULT_MIGRATIONS_DIR, listMigrationFiles, type MigrationCheckResult } from './migrate.ts';
import { ensureReaderRole } from './syncFeed.ts';

const execFileAsync = promisify(execFile);

export const BACKUP_MANIFEST_VERSION = 1;
/** The manifest version that names files already lost when the backup was made, in `lost`. */
export const LOST_MANIFEST_VERSION = 2;
export const DATABASE_DUMP_FILENAME = 'database.dump';
export const MANIFEST_FILENAME = 'manifest.json';
export const BLOBS_SUBDIR = 'blobs';
/** Written beside an in-place manifest when files are bad and the caller asked for their names. */
export const BAD_FILES_FILENAME = 'bad-files.json';

const SHA256_RE = /^[0-9a-f]{64}$/;

/** A refusal a caller can tell apart without reading the message. */
export class AdminError extends Error {
  readonly code: 'output_not_empty' | 'backup_invalid' | 'backup_newer' | 'backup_not_trusted' | 'verification_failed' | 'files_missing';
  constructor(code: AdminError['code'], message: string) {
    super(message);
    this.name = 'AdminError';
    this.code = code;
  }
}

export interface BackupBlobEntry {
  /** Forward-slash relative path under `blobs/`, e.g. `projects/<id>/<sha256>`. */
  path: string;
  sha256: string;
  sizeBytes: number;
}

export interface BackupManifest {
  version: 1 | typeof LOST_MANIFEST_VERSION;
  createdAt: string;
  schemaVersion: string | null;
  appliedMigrations: string[];
  rowCounts?: Record<string, number>;
  database: {
    file: string;
    sha256: string;
    sizeBytes: number;
  };
  blobs: BackupBlobEntry[];
  /** Version 2: files the database lists that had no good copy anywhere. They are not in the backup. */
  lost?: BackupBlobEntry[];
  /** Version 2: files that could not be read when the backup was made. They are not in it either. */
  unreadable?: BackupBlobEntry[];
}

export interface BackupVerifyResult {
  ok: boolean;
  manifest?: BackupManifest;
  errors: string[];
}

export interface VerifyReport {
  ok: boolean;
  databaseConnected: boolean;
  migrations: MigrationCheckResult;
  assetsChecked: number;
  missingBlobs: string[];
  mismatchedBlobs: string[];
  rowCounts: Record<string, number>;
  streamsChecked: number;
  nonMonotonicStreams: string[];
  errors: string[];
}

export type PgDumpExecutor = (
  databaseUrl: string,
  outFile: string,
  options?: { snapshotId?: string; binDir?: string },
) => Promise<void>;
export type PgRestoreExecutor = (databaseUrl: string, dumpFile: string, options?: { binDir?: string }) => Promise<void>;

export function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || relPath.includes('\\')) return false;
  if (relPath.startsWith('/') || isAbsolute(relPath)) return false;
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

export function safeResolveUnder(baseDir: string, relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) {
    throw new Error(`Unsafe relative path: "${relativePath}"`);
  }
  const resolvedBase = resolve(baseDir);
  const target = resolve(resolvedBase, ...relativePath.split('/'));
  const rel = relative(resolvedBase, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes base directory: "${relativePath}"`);
  }
  return target;
}

export async function hashFileSha256(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sizeBytes += buf.length;
      hash.update(buf);
    });
    stream.on('end', () => resolvePromise());
    stream.on('error', reject);
  });
  return { sha256: hash.digest('hex'), sizeBytes };
}

export async function collectBlobFiles(
  blobDir: string,
  options: {
    /** Goes on without what is in a folder that cannot be listed, for a caller that looks for each file itself. */
    skipUnlistable?: boolean;
    /** How a folder is listed, so that a test can make one fail. */
    listFolder?: (dir: string) => Promise<Dirent[]>;
  } = {},
): Promise<string[]> {
  const listFolder = options.listFolder ?? ((dir: string) => readdir(dir, { withFileTypes: true }));
  try {
    const info = await stat(blobDir);
    if (!info.isDirectory()) return [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }

  const results: string[] = [];
  const walk = async (currentDir: string, prefix: string): Promise<void> => {
    // The folder of them all must list: without it nothing is known.
    const entries = await listFolder(currentDir).catch((err) => {
      if (options.skipUnlistable && prefix) return [];
      throw err;
    });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (entry.isFile() && !relPath.startsWith('.pdf-attempts.json')) {
        // The PDF attempt file (`recovery.ts`) is about this server, not its data.
        results.push(relPath);
      }
    }
  };
  await walk(blobDir, '');
  return results;
}

export function validateBackupManifest(raw: unknown): BackupManifest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Manifest must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== BACKUP_MANIFEST_VERSION && obj.version !== LOST_MANIFEST_VERSION) {
    throw new Error(`Unsupported backup manifest version: ${String(obj.version)}`);
  }
  if (typeof obj.createdAt !== 'string' || Number.isNaN(Date.parse(obj.createdAt))) {
    throw new Error('Manifest createdAt must be a valid ISO timestamp');
  }
  if (obj.schemaVersion !== null && typeof obj.schemaVersion !== 'string') {
    throw new Error('Manifest schemaVersion must be a string or null');
  }
  if (!Array.isArray(obj.appliedMigrations) || !obj.appliedMigrations.every((m) => typeof m === 'string')) {
    throw new Error('Manifest appliedMigrations must be an array of strings');
  }

  let rowCounts: Record<string, number> | undefined;
  if (obj.rowCounts !== undefined) {
    if (typeof obj.rowCounts !== 'object' || obj.rowCounts === null || Array.isArray(obj.rowCounts)) {
      throw new Error('Manifest rowCounts must be an object');
    }
    rowCounts = {};
    for (const [table, count] of Object.entries(obj.rowCounts as Record<string, unknown>)) {
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
        throw new Error(`Manifest rowCounts.${table} must be a non-negative integer`);
      }
      rowCounts[table] = count;
    }
  }

  if (typeof obj.database !== 'object' || obj.database === null || Array.isArray(obj.database)) {
    throw new Error('Manifest database entry must be an object');
  }
  const db = obj.database as Record<string, unknown>;
  if (typeof db.file !== 'string' || !isSafeRelativePath(db.file) || db.file.includes('/')) {
    throw new Error(`Invalid manifest database.file: "${String(db.file)}"`);
  }
  if (typeof db.sha256 !== 'string' || !SHA256_RE.test(db.sha256)) {
    throw new Error('Manifest database.sha256 must be a 64-character lowercase hex string');
  }
  if (typeof db.sizeBytes !== 'number' || !Number.isSafeInteger(db.sizeBytes) || db.sizeBytes < 0) {
    throw new Error('Manifest database.sizeBytes must be a non-negative integer');
  }

  if (!Array.isArray(obj.blobs)) {
    throw new Error('Manifest blobs must be an array');
  }
  const seenPaths = new Set<string>();
  const listed = (items: unknown[]) => items.map((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error('Each manifest blob entry must be an object');
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.path !== 'string' || !isSafeRelativePath(entry.path)) {
      throw new Error(`Invalid manifest blob path: "${String(entry.path)}"`);
    }
    if (seenPaths.has(entry.path)) {
      throw new Error(`Duplicate manifest blob path: "${entry.path}"`);
    }
    seenPaths.add(entry.path);
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      throw new Error(`Invalid SHA-256 for blob "${entry.path}"`);
    }
    if (typeof entry.sizeBytes !== 'number' || !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
      throw new Error(`Invalid sizeBytes for blob "${entry.path}"`);
    }
    return { path: entry.path, sha256: entry.sha256, sizeBytes: entry.sizeBytes };
  });
  const blobs = listed(obj.blobs);
  let lost: BackupBlobEntry[] | undefined;
  let unreadable: BackupBlobEntry[] | undefined;
  if (obj.version === LOST_MANIFEST_VERSION) {
    const leftOut = (name: 'lost' | 'unreadable') => {
      const items = obj[name];
      if (items === undefined) return undefined;
      if (!Array.isArray(items) || items.length === 0) throw new Error(`Manifest ${name} must be a non-empty array`);
      return listed(items);
    };
    lost = leftOut('lost');
    unreadable = leftOut('unreadable');
    if (!lost && !unreadable) throw new Error('Manifest names no file as lost or unreadable');
  }

  return {
    version: obj.version,
    createdAt: obj.createdAt,
    schemaVersion: obj.schemaVersion,
    appliedMigrations: obj.appliedMigrations as string[],
    ...(rowCounts !== undefined ? { rowCounts } : {}),
    database: {
      file: db.file,
      sha256: db.sha256,
      sizeBytes: db.sizeBytes,
    },
    blobs,
    ...(lost !== undefined ? { lost } : {}),
    ...(unreadable !== undefined ? { unreadable } : {}),
  };
}

export async function verifyBackupDirectory(dir: string): Promise<BackupVerifyResult> {
  const errors: string[] = [];
  const manifestPath = join(dir, MANIFEST_FILENAME);
  let rawText: string;
  try {
    rawText = await readFile(manifestPath, 'utf8');
  } catch (err) {
    return {
      ok: false,
      errors: [`Cannot read ${MANIFEST_FILENAME}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  let manifest: BackupManifest;
  try {
    manifest = validateBackupManifest(JSON.parse(rawText));
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid ${MANIFEST_FILENAME}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const dumpPath = safeResolveUnder(dir, manifest.database.file);
  try {
    const actual = await hashFileSha256(dumpPath);
    if (actual.sizeBytes !== manifest.database.sizeBytes) {
      errors.push(
        `Database dump size mismatch: expected ${manifest.database.sizeBytes}, got ${actual.sizeBytes}`,
      );
    }
    if (actual.sha256 !== manifest.database.sha256) {
      errors.push(
        `Database dump SHA-256 mismatch: expected ${manifest.database.sha256}, got ${actual.sha256}`,
      );
    }
  } catch (err) {
    errors.push(`Database dump missing or unreadable (${manifest.database.file}): ${err instanceof Error ? err.message : String(err)}`);
  }

  const blobsRoot = join(dir, BLOBS_SUBDIR);
  for (const entry of manifest.blobs) {
    const blobPath = safeResolveUnder(blobsRoot, entry.path);
    try {
      const actual = await hashFileSha256(blobPath);
      if (actual.sizeBytes !== entry.sizeBytes) {
        errors.push(`Blob size mismatch for ${entry.path}: expected ${entry.sizeBytes}, got ${actual.sizeBytes}`);
      }
      if (actual.sha256 !== entry.sha256) {
        errors.push(`Blob SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actual.sha256}`);
      }
    } catch (err) {
      errors.push(`Blob missing or unreadable (${entry.path}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { ok: errors.length === 0, manifest, errors };
}

/** What the address given to a tool decides. The last two would send it somewhere else entirely. */
const CONNECTION_VARIABLES = new Set([
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGPASSWORD',
  'PGDATABASE',
  'PGSSLMODE',
  'PGHOSTADDR',
  'PGSERVICE',
]);

export function buildPgToolEnv(databaseUrl: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('Invalid DATABASE_URL: could not parse connection URL');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Invalid DATABASE_URL protocol: ${parsed.protocol}`);
  }

  // In any letter case: Windows does not tell them apart, but this copy does.
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(baseEnv).filter(([name]) => !CONNECTION_VARIABLES.has(name.toUpperCase())),
  );

  if (parsed.hostname) {
    const rawHost = decodeURIComponent(parsed.hostname);
    env.PGHOST = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  } else {
    const hostParam = parsed.searchParams.get('host');
    if (hostParam) env.PGHOST = hostParam;
  }
  if (parsed.port) {
    env.PGPORT = parsed.port;
  }
  if (parsed.username) {
    env.PGUSER = decodeURIComponent(parsed.username);
  }
  if (parsed.password) {
    env.PGPASSWORD = decodeURIComponent(parsed.password);
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (dbName) {
    env.PGDATABASE = dbName;
  }
  const sslmode = parsed.searchParams.get('sslmode');
  if (sslmode) {
    env.PGSSLMODE = sslmode;
  }

  return env;
}

/**
 * The program to run for a PostgreSQL tool. Without a folder it is the bare name, which is looked up
 * on `PATH`; with one it is the absolute path of the executable in that folder.
 */
export function pgToolPath(
  tool: 'pg_dump' | 'pg_restore',
  binDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (binDir === undefined) return tool;
  if (!isAbsolute(binDir)) throw new Error('The PostgreSQL tools folder must be an absolute path');
  return join(binDir, platform === 'win32' ? `${tool}.exe` : tool);
}

/**
 * The environment a tool is run with. `requireAuth` names the only way it may sign in (libpq 16 or
 * later; an older one does not know the variable). Without it the tool takes what the database asks.
 */
function pgToolRunEnv(databaseUrl: string, requireAuth?: string): NodeJS.ProcessEnv {
  const env = buildPgToolEnv(databaseUrl);
  return requireAuth ? { ...env, PGREQUIREAUTH: requireAuth } : env;
}

export async function defaultExecPgDump(
  databaseUrl: string,
  outFile: string,
  options?: { snapshotId?: string; binDir?: string; requireAuth?: string },
): Promise<void> {
  const env = pgToolRunEnv(databaseUrl, options?.requireAuth);
  const args = ['-Fc', '--no-owner', '--no-acl'];
  if (options?.snapshotId) {
    args.push(`--snapshot=${options.snapshotId}`);
  }
  args.push('-f', outFile);
  await execFileAsync(pgToolPath('pg_dump', options?.binDir), args, {
    env,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
}

export async function defaultExecPgRestore(
  databaseUrl: string,
  dumpFile: string,
  options?: { binDir?: string; requireAuth?: string },
): Promise<void> {
  const env = pgToolRunEnv(databaseUrl, options?.requireAuth);
  if (!env.PGDATABASE) {
    throw new Error('DATABASE_URL must specify a database name for pg_restore');
  }
  await execFileAsync(
    pgToolPath('pg_restore', options?.binDir),
    [
      '--clean',
      '--if-exists',
      '--no-owner',
      '--no-acl',
      '--single-transaction',
      '--exit-on-error',
      '-d',
      env.PGDATABASE,
      dumpFile,
    ],
    { env, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
  );
}

const ROW_COUNT_TABLES = [
  'users',
  'sessions',
  'workspaces',
  'projects',
  'documents',
  'revisions',
  'streams',
  'markups',
  'placements',
  'issues',
  'responses',
  'events',
  'assets',
] as const;

type Queryable = Pick<pg.Pool, 'query'>;

async function collectRowCounts(db: Queryable): Promise<Record<string, number>> {
  const rowCounts: Record<string, number> = {};
  for (const table of ROW_COUNT_TABLES) {
    const exists = await db.query<{ exists: boolean }>(
      'SELECT to_regclass($1) IS NOT NULL AS exists',
      [`public.${table}`],
    );
    if (exists.rows[0]?.exists) {
      const countRes = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${table}`);
      rowCounts[table] = Number(countRes.rows[0]?.count ?? '0');
    }
  }
  return rowCounts;
}

interface AssetRow {
  project_id: string;
  sha256: string;
  size_bytes: string;
  storage_key: string;
}
const ASSETS_SQL = 'SELECT project_id, sha256, size_bytes::text, storage_key FROM assets ORDER BY project_id, sha256';
/** Where an asset's file is, relative to the blob folder. */
const assetKey = (row: Pick<AssetRow, 'project_id' | 'sha256' | 'storage_key'>) => row.storage_key?.trim() || `projects/${row.project_id}/${row.sha256}`;

/** Where a stored file is used, in the words a person knows. */
export interface FileUse {
  project: string;
  /** Absent for a file that is not a document's, such as a picture on a markup. */
  document?: string;
}

const USE_NAME_CHARS = 200;

/** The projects and documents that use the files at these places in the blob folder. */
export async function usesOfFiles(pool: pg.Pool, keys: ReadonlySet<string>): Promise<Map<string, FileUse[]>> {
  const { rows } = await pool.query<Pick<AssetRow, 'project_id' | 'sha256' | 'storage_key'> & { project: string; number: string | null; title: string | null }>(
    `SELECT DISTINCT a.project_id, a.sha256, a.storage_key, p.name AS project, d.number, d.title
     FROM assets a
     JOIN projects p ON p.id = a.project_id
     LEFT JOIN (revisions r JOIN documents d ON d.id = r.document_id) ON r.file_sha256 = a.sha256 AND d.project_id = a.project_id
     ORDER BY p.name, d.number`,
  );
  const uses = new Map<string, FileUse[]>();
  for (const row of rows) {
    const key = assetKey(row);
    if (!keys.has(key)) continue;
    // Cut short: these are for reading, and travel in results of a limited size.
    const document = [row.number, row.title].filter(Boolean).join(' ').slice(0, USE_NAME_CHARS);
    const list = uses.get(key) ?? [];
    list.push({ project: row.project.slice(0, USE_NAME_CHARS), ...(document && { document }) });
    uses.set(key, list);
  }
  return uses;
}

export async function runBackup(options: {
  databaseUrl: string;
  pool: pg.Pool;
  blobDir: string;
  outDir: string;
  /** Folder holding pg_dump and pg_restore. Without it they are found on `PATH`. */
  pgBinDir?: string;
  execPgDump?: PgDumpExecutor;
  /**
   * `false` lists and hashes the stored files where they are, for a caller that reads them from
   * `blobDir` itself: they never change once written. Files still being uploaded are left out, and
   * the backup is refused if a file the database lists is missing or is not what it lists.
   */
  copyBlobs?: boolean;
  /** How a file listed in place is read, so that a test can make one fail. */
  readStored?: typeof hashFileSha256;
  /** How a folder of stored files is listed, so that a test can make one fail. */
  listFolder?: (dir: string) => Promise<Dirent[]>;
  /**
   * In place only: a listed file that is missing or damaged does not fail the backup. The manifest lists it
   * as the database does, and `bad-files.json` names it, for a caller that has another copy of its content.
   * One whose content is stored, good, at another path is marked `goodCopy`: the manifest says where.
   */
  listBadFiles?: boolean;
}): Promise<BackupManifest> {
  const { databaseUrl, pool, blobDir, outDir, copyBlobs = true, readStored = hashFileSha256 } = options;
  const execPgDump = options.execPgDump ?? defaultExecPgDump;

  await mkdir(outDir, { recursive: true, mode: 0o700 });
  const existing = await readdir(outDir);
  if (existing.length > 0) {
    throw new AdminError('output_not_empty', `Backup output directory is not empty: ${outDir}`);
  }

  // Export a single REPEATABLE READ snapshot so appliedMigrations, rowCounts, and pg_dump -Fc
  // all observe the exact same point-in-time database state even under concurrent writes.
  const appliedMigrations: string[] = [];
  let rowCounts: Record<string, number> = {};
  let listed: AssetRow[] = [];
  const dumpPath = join(outDir, DATABASE_DUMP_FILENAME);
  const client = await pool.connect();
  // A connection lost while pg_dump runs would otherwise be an uncaught error; the next query fails.
  const ignoreLostConnection = () => {};
  client.on('error', ignoreLostConnection);
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapRes = await client.query<{ snapshot_id: string }>('SELECT pg_export_snapshot() AS snapshot_id');
    const snapshotId = snapRes.rows[0]!.snapshot_id;

    const existsRes = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`,
    );
    if (existsRes.rows[0]?.exists) {
      const rows = await client.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version ASC',
      );
      for (const row of rows.rows) appliedMigrations.push(row.version);
    }
    rowCounts = await collectRowCounts(client);
    if (!copyBlobs && rowCounts.assets !== undefined) listed = (await client.query<AssetRow>(ASSETS_SQL)).rows;

    // Keep the snapshot transaction open until pg_dump completes.
    await execPgDump(databaseUrl, dumpPath, { snapshotId, binDir: options.pgBinDir });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.off('error', ignoreLostConnection);
    client.release();
  }
  const dumpHash = await hashFileSha256(dumpPath);

  // In place, a file in a folder that cannot be listed is a bad file like one that cannot be read.
  const stored = await collectBlobFiles(blobDir, { skipUnlistable: !copyBlobs, listFolder: options.listFolder });
  // `uploads/` holds files that are still arriving.
  const blobRelPaths = copyBlobs ? stored : stored.filter((path) => !path.startsWith('uploads/'));
  const blobsRoot = join(outDir, BLOBS_SUBDIR);
  const blobs: BackupBlobEntry[] = [];
  for (const relPath of blobRelPaths) {
    const src = safeResolveUnder(blobDir, relPath);
    let read = src;
    if (copyBlobs) {
      read = safeResolveUnder(blobsRoot, relPath);
      await mkdir(dirname(read), { recursive: true, mode: 0o700 });
      await copyFile(src, read, fsConstants.COPYFILE_EXCL);
    }
    let digest;
    try {
      digest = await (copyBlobs ? hashFileSha256 : readStored)(read);
    } catch (err) {
      // In place, a file that cannot be read is a bad file: one the database lists counts as damaged
      // below. A copy of everything cannot be made without it.
      if (copyBlobs) throw err;
      continue;
    }
    blobs.push({ path: relPath, sha256: digest.sha256, sizeBytes: digest.sizeBytes });
  }

  // A backup that `runRestore` would refuse must not be taken for one.
  const found = new Map(blobs.map((blob) => [blob.path, blob]));
  const missing = listed.filter((row) => {
    const blob = found.get(assetKey(row));
    return blob?.sha256 !== row.sha256 || blob.sizeBytes !== Number(row.size_bytes);
  });
  if (missing.length > 0) {
    const bad = new Map(missing.map((row) => [assetKey(row), row]));
    // A path that is not one inside the folder could not be restored, whatever its content.
    if (copyBlobs || !options.listBadFiles || ![...bad.keys()].every(isSafeRelativePath)) {
      throw new AdminError('files_missing', `${missing.length} file(s) the database lists are missing or damaged`);
    }
    for (const [path, row] of bad) found.set(path, { path, sha256: row.sha256, sizeBytes: Number(row.size_bytes) });
    // One project's copy of a file can go bad while another's is good: the caller reads that one.
    const good = new Set(blobs.filter((blob) => !bad.has(blob.path)).map((blob) => `${blob.sha256} ${blob.sizeBytes}`));
    const uses = await usesOfFiles(pool, new Set(bad.keys()));
    const listedBad = [...bad].map(([path, row]) => ({
      path,
      sha256: row.sha256,
      // Said only for one the caller has to look for elsewhere.
      ...(uses.has(path) && !good.has(`${row.sha256} ${Number(row.size_bytes)}`) && { uses: uses.get(path) }),
      ...(good.has(`${row.sha256} ${Number(row.size_bytes)}`) && { goodCopy: true }),
    }));
    await writeFile(join(outDir, BAD_FILES_FILENAME), JSON.stringify(listedBad), { flag: 'wx', mode: 0o600 });
  }

  const manifest: BackupManifest = {
    version: BACKUP_MANIFEST_VERSION,
    createdAt: new Date().toISOString(),
    schemaVersion: appliedMigrations.length > 0 ? appliedMigrations[appliedMigrations.length - 1]! : null,
    appliedMigrations,
    rowCounts,
    database: {
      file: DATABASE_DUMP_FILENAME,
      sha256: dumpHash.sha256,
      sizeBytes: dumpHash.sizeBytes,
    },
    blobs: missing.length > 0 ? [...found.values()].sort((a, b) => a.path.localeCompare(b.path)) : blobs,
  };

  const manifestPath = join(outDir, MANIFEST_FILENAME);
  const fh = await open(manifestPath, 'wx', 0o600);
  try {
    await fh.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } finally {
    await fh.close();
  }
  return manifest;
}

/** How an antivirus or indexer that is reading a new file makes moving it fail, for a moment or longer. */
const HELD_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

async function whileHeld(action: () => Promise<void>): Promise<void> {
  for (let wait = 50; ; wait *= 2) {
    try {
      return await action();
    } catch (err) {
      if (wait > 1600 || !HELD_CODES.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/**
 * Moves a restored file into its place. One that cannot be moved is copied there, and the copy checked.
 * `seen` is shared by the files of one restore: once one had to be copied, the others are tried once, as a
 * wait of seconds for each of thousands of files would be hours.
 */
export async function moveFile(from: string, to: string, sha256: string, move: typeof rename = rename, seen = { copied: false }): Promise<void> {
  try {
    await (seen.copied ? move(from, to) : whileHeld(() => move(from, to)));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    // EXDEV: another disk, where there is no moving.
    if (code !== 'EXDEV' && !HELD_CODES.has(code)) throw err;
    await whileHeld(() => copyFile(from, to));
    if ((await hashFileSha256(to)).sha256 !== sha256) throw new Error('The copy of a restored file is not the file');
    seen.copied = true;
  }
}

export async function runRestore(options: {
  databaseUrl: string;
  pool: pg.Pool;
  blobDir: string;
  fromDir: string;
  migrationsDir?: string;
  /** Folder holding pg_dump and pg_restore. Without it they are found on `PATH`. */
  pgBinDir?: string;
  execPgRestore?: PgRestoreExecutor;
  /** Takes the files out of `fromDir` in place of copying them, where the disk is the same. */
  moveBlobs?: boolean;
  /** Restores a backup that names files left out, for a caller that tells the person which are missing. */
  allowLost?: boolean;
}): Promise<{ manifest: BackupManifest; verification: VerifyReport }> {
  const { databaseUrl, pool, blobDir, fromDir } = options;
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const execPgRestore = options.execPgRestore ?? defaultExecPgRestore;

  const check = await verifyBackupDirectory(fromDir);
  if (!check.ok || !check.manifest) {
    throw new AdminError('backup_invalid', `Backup verification failed:\n${check.errors.map((e) => `  - ${e}`).join('\n')}`);
  }
  const { manifest } = check;
  const leftOut = [...(manifest.lost ?? []), ...(manifest.unreadable ?? [])];
  if (leftOut.length > 0 && !options.allowLost) {
    throw new AdminError(
      'backup_invalid',
      `This backup is missing ${leftOut.length} file(s) that were already lost, or could not be read, when it was made. Restore it with the redcolumn app, which lists them. Nothing was changed.`,
    );
  }

  // Refuse downgrades before touching the database or blob directory.
  const knownMigrations = listMigrationFiles(migrationsDir);
  const knownVersions = new Set(knownMigrations.map((m) => m.version));
  const latestKnown = knownMigrations.length > 0 ? knownMigrations[knownMigrations.length - 1]!.version : null;
  const unknownApplied = manifest.appliedMigrations.filter((v) => !knownVersions.has(v));
  const schemaTooNew =
    manifest.schemaVersion !== null &&
    (!knownVersions.has(manifest.schemaVersion) || (latestKnown !== null && manifest.schemaVersion > latestKnown));
  if (unknownApplied.length > 0 || schemaTooNew) {
    const unknownList = unknownApplied.length > 0 ? unknownApplied : [manifest.schemaVersion!];
    throw new AdminError(
      'backup_newer',
      `Refusing to restore backup: backup schema version "${manifest.schemaVersion ?? unknownList[unknownList.length - 1]}" is newer than this server build (latest supported: "${latestKnown ?? 'none'}"). Unknown migration(s): ${unknownList.join(', ')}. Downgrading is not supported; upgrade the server before restoring.`,
    );
  }

  const dumpPath = safeResolveUnder(fromDir, manifest.database.file);
  await execPgRestore(databaseUrl, dumpPath, { binDir: options.pgBinDir });

  // Restore reader-role privileges stripped by `pg_dump --no-acl` / `pg_restore --no-acl`.
  const hasGrantFn = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'app_grant_reader') AS exists`,
  );
  if (hasGrantFn.rows[0]?.exists) {
    await ensureReaderRole(pool);
  }

  await mkdir(blobDir, { recursive: true });
  const blobsRoot = join(fromDir, BLOBS_SUBDIR);
  const seen = { copied: false };
  for (const entry of manifest.blobs) {
    const src = safeResolveUnder(blobsRoot, entry.path);
    const dst = safeResolveUnder(blobDir, entry.path);
    await mkdir(dirname(dst), { recursive: true });
    if (options.moveBlobs) await moveFile(src, dst, entry.sha256, rename, seen);
    else await copyFile(src, dst);
  }

  const verification = await runVerify({
    pool,
    blobDir,
    migrationsDir,
    allowPendingMigrations: true,
    lost: new Map(leftOut.map((entry) => [entry.path, entry.sha256])),
  });

  if (manifest.rowCounts) {
    for (const [table, expectedCount] of Object.entries(manifest.rowCounts)) {
      const actualCount = verification.rowCounts[table];
      if (actualCount !== expectedCount) {
        verification.errors.push(
          `Row count mismatch after restore for ${table}: expected ${expectedCount}, got ${actualCount ?? 'missing'}`,
        );
        verification.ok = false;
      }
    }
  }

  if (!verification.ok) {
    throw new AdminError(
      'verification_failed',
      `Post-restore verification failed:\n${verification.errors.map((e) => `  - ${e}`).join('\n')}`,
    );
  }

  return { manifest, verification };
}

export async function runVerify(options: {
  pool: pg.Pool;
  blobDir: string;
  migrationsDir?: string;
  allowPendingMigrations?: boolean;
  eventStreamSampleLimit?: number;
  /** Files known to be lost, by place and SHA-256: that one of them is not there is no error. */
  lost?: ReadonlyMap<string, string>;
}): Promise<VerifyReport> {
  const { pool, blobDir } = options;
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const allowPendingMigrations = options.allowPendingMigrations ?? false;
  const sampleLimit = options.eventStreamSampleLimit ?? 50;
  const errors: string[] = [];
  const missingBlobs: string[] = [];
  const mismatchedBlobs: string[] = [];
  const nonMonotonicStreams: string[] = [];
  let rowCounts: Record<string, number> = {};

  const databaseConnected = await checkDbConnection(pool);
  if (!databaseConnected) {
    return {
      ok: false,
      databaseConnected: false,
      migrations: { applied: [], pending: [], mismatched: [], unknown: [] },
      assetsChecked: 0,
      missingBlobs,
      mismatchedBlobs,
      rowCounts,
      streamsChecked: 0,
      nonMonotonicStreams,
      errors: ['Database connection failed'],
    };
  }

  const migrations = await checkMigrations(pool, migrationsDir);
  if (migrations.unknown.length > 0) {
    errors.push(`Unknown migrations in database: ${migrations.unknown.join(', ')}`);
  }
  if (migrations.mismatched.length > 0) {
    errors.push(`Migration checksum mismatch: ${migrations.mismatched.join(', ')}`);
  }
  if (!allowPendingMigrations && migrations.pending.length > 0) {
    errors.push(`Pending migrations (${migrations.pending.length}): ${migrations.pending.join(', ')}`);
  }

  rowCounts = await collectRowCounts(pool);

  let assetsChecked = 0;
  if (rowCounts.assets !== undefined) {
    const assetRows = await pool.query<AssetRow>(ASSETS_SQL);

    for (const row of assetRows.rows) {
      assetsChecked += 1;
      const relKey = assetKey(row);
      let fullPath: string;
      try {
        fullPath = safeResolveUnder(blobDir, relKey);
      } catch {
        mismatchedBlobs.push(relKey);
        errors.push(`Asset has unsafe storage_key: ${relKey}`);
        continue;
      }

      try {
        const actual = await hashFileSha256(fullPath);
        const expectedSize = Number(row.size_bytes);
        if (actual.sha256 !== row.sha256 || actual.sizeBytes !== expectedSize) {
          mismatchedBlobs.push(relKey);
          errors.push(
            `Blob integrity mismatch for ${relKey}: expected sha256=${row.sha256} (${expectedSize} bytes), got sha256=${actual.sha256} (${actual.sizeBytes} bytes)`,
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          if (options.lost?.get(relKey) === row.sha256) continue;
          missingBlobs.push(relKey);
          errors.push(`Missing blob for asset ${relKey}`);
        } else {
          mismatchedBlobs.push(relKey);
          errors.push(`Unreadable blob ${relKey}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  let streamsChecked = 0;
  if (rowCounts.events !== undefined) {
    const streamRows = await pool.query<{ stream_id: string; stream_seq: string | null }>(
      `SELECT e.stream_id, s.seq::text AS stream_seq
       FROM (SELECT DISTINCT stream_id FROM events ORDER BY stream_id ASC LIMIT $1) e
       LEFT JOIN streams s ON s.id = e.stream_id`,
      [sampleLimit],
    );

    for (const s of streamRows.rows) {
      streamsChecked += 1;
      const seqRows = await pool.query<{ seq: string }>(
        'SELECT seq::text FROM events WHERE stream_id = $1 ORDER BY seq ASC',
        [s.stream_id],
      );
      let prev = 0n;
      let ok = true;
      for (const r of seqRows.rows) {
        const current = BigInt(r.seq);
        if (current !== prev + 1n) {
          ok = false;
          break;
        }
        prev = current;
      }
      if (ok && (s.stream_seq === null || prev !== BigInt(s.stream_seq))) {
        ok = false;
      }
      if (!ok) {
        nonMonotonicStreams.push(s.stream_id);
        errors.push(
          s.stream_seq === null
            ? `Event stream ${s.stream_id} has events but no matching row in streams`
            : `Event stream ${s.stream_id} failed sequence continuity check`,
        );
      }
    }

    if (rowCounts.streams !== undefined) {
      const emptyStreams = await pool.query<{ id: string; seq: string }>(
        `SELECT s.id, s.seq::text
         FROM streams s
         WHERE s.seq > 0
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.stream_id = s.id)
         ORDER BY s.id ASC
         LIMIT $1`,
        [sampleLimit],
      );
      for (const s of emptyStreams.rows) {
        streamsChecked += 1;
        nonMonotonicStreams.push(s.id);
        errors.push(`Event stream ${s.id} has streams.seq=${s.seq} but zero events`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    databaseConnected,
    migrations,
    assetsChecked,
    missingBlobs,
    mismatchedBlobs,
    rowCounts,
    streamsChecked,
    nonMonotonicStreams,
    errors,
  };
}
