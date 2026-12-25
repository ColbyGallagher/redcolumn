/**
 * The database dump and the list of stored files, made by the server's own admin task
 * (`backupInPlace` in services/server/src/hostAdmin.ts): pg_dump and the list come from one view of the
 * database. What it writes is not encrypted, so the caller removes the folder, whatever happens.
 */
import { spawn } from 'node:child_process';
import { delimiter } from 'node:path';
import { RunnerError, type ReasonCode } from './backup-reason';
import { openSession } from './pgClient';
import { childEnv } from './postgres';
import { toolPath } from './toolPath';

export interface DumpRequest {
  /** postgres://user:password@127.0.0.1:port/database */
  databaseUrl: string;
  blobDir: string;
  /** Must be empty or not exist. */
  outDir: string;
  /** The `bin` folder of the unpacked PostgreSQL. */
  pgBinDir: string;
  /**
   * Name the files that are missing or damaged in `bad-files.json`, in place of failing: the caller
   * may have their content from an earlier backup.
   */
  listBadFiles?: boolean;
}

export type Dump = (request: DumpRequest, signal?: AbortSignal) => Promise<void>;

/** How many bytes the database takes, which its dump is no larger than. */
export async function databaseSize(databaseUrl: string): Promise<number> {
  const url = new URL(databaseUrl);
  const session = await openSession(Number(url.port), decodeURIComponent(url.password), decodeURIComponent(url.pathname.slice(1)));
  try {
    const [row] = await session.query('SELECT pg_database_size(current_database())');
    const size = Number(row?.[0]);
    if (!Number.isSafeInteger(size)) throw new RunnerError('database_unavailable', 'data');
    return size;
  } finally {
    session.close();
  }
}

export interface AdminProgram {
  /** The bundled Node. */
  node: string;
  /** Its arguments: the path of host-admin.mjs. */
  args: string[];
}

const REASONS: Record<string, [ReasonCode, 'data']> = {
  database_auth_failed: ['database_unavailable', 'data'],
  database_sign_in_refused: ['database_unavailable', 'data'],
  database_unavailable: ['database_unavailable', 'data'],
  disk_full: ['disk_full', 'data'],
  pg_tools_unavailable: ['tools_unavailable', 'data'],
  files_missing: ['files_missing', 'data'],
};

/** Longer than any dump of a workspace should take: only something stuck reaches it. */
const DUMP_LIMIT_MS = 6 * 60 * 60_000;

export function adminDump(program: AdminProgram, { env = process.env, spell = toolPath, timeoutMs = DUMP_LIMIT_MS } = {}): Dump {
  return async ({ databaseUrl, blobDir, outDir, pgBinDir, listBadFiles }, signal) => {
    // pg_dump gets these two, so they are spelled as PostgreSQL's programs can read them.
    const [bin, out] = await Promise.all([spell(pgBinDir), spell(outDir)]).catch(() => {
      throw new RunnerError('tools_unavailable', 'data');
    });
    if (signal?.aborted) throw new RunnerError('cancelled', 'data');
    const clean = childEnv(env);
    // The server's password hashing needs DLLs that are beside pg_dump (plan 8, H3.1).
    const run = { cwd: bin, env: { ...clean, PATH: `${bin}${delimiter}${clean.PATH ?? ''}` } };
    const output = await new Promise<string>((resolve, reject) => {
      const failed = () => reject(new RunnerError('tools_unavailable', 'data'));
      try {
        const child = spawn(program.node, program.args, { ...run, windowsHide: true, timeout: timeoutMs, signal, stdio: ['pipe', 'pipe', 'ignore'] });
        let stdout = '';
        child.stdout.on('data', (chunk) => (stdout = (stdout + chunk).slice(-100_000)));
        child.on('error', (err) => {
          if (err.name !== 'AbortError') failed();
        });
        // Only once it has ended is the folder no longer being written to.
        child.on('close', () => resolve(stdout));
        child.stdin.on('error', () => {});
        const badFiles = listBadFiles ? 'list' : undefined;
        child.stdin.end(JSON.stringify({ task: 'backupInPlace', databaseUrl, blobDir, outDir: out, pgBinDir: bin, badFiles }));
      } catch {
        failed();
      }
    });
    if (signal?.aborted) throw new RunnerError('cancelled', 'data');
    let result: { ok?: unknown; error?: { code?: unknown } };
    try {
      result = JSON.parse(output.trim().split('\n').at(-1) ?? '') ?? {};
    } catch {
      throw new RunnerError('dump_failed', 'data');
    }
    if (result.ok === true) return;
    const code = typeof result.error?.code === 'string' ? result.error.code : '';
    const [reason, at] = Object.hasOwn(REASONS, code) ? REASONS[code]! : (['dump_failed', 'data'] as const);
    throw new RunnerError(reason, at);
  };
}
