// Whether the process that a postmaster.pid names is the server that wrote the file. A process
// number is used again after a crash, and `pg_ctl status` only checks that it is some PostgreSQL.
//
// Linux and macOS: the postmaster works in its data folder, so that folder has to be the process's
// working folder. A different folder that can be read is `no`; one that cannot be read is `unknown`.
//
// Windows does not tell another process's working folder without a native module. There the process
// must have been created when line 3 of postmaster.pid says the server started: PostgreSQL notes
// that time as its first act. A process that took the number later was created after it, and that is
// `no`. One created too early for it (a slow start, a changed clock), and PowerShell failing or
// giving no usable answer, are `unknown`. Both times are read from the clock once, at the start, and
// never moved afterwards. What stays uncertain: the clock was set back after the server started, and
// the number then went to another PostgreSQL process within a minute before that time, by the new
// clock.
import fs from 'node:fs/promises';
import { windowsPowerShell } from '../osStore';
import type { Run } from './run';

export interface ServerFile {
  pid: number;
  /** Line 3 of postmaster.pid: seconds since 1970. */
  startedAt: number;
  pgdata: string;
}

/** Seconds a process may be created before the server notes its start, and after it (rounding). */
export const BEFORE = 60;
export const AFTER = 2;

/** Seconds from 1601, where Windows counts from, to 1970. */
const EPOCH = 11_644_473_600;

export interface ProbeOptions {
  run: Run;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** Prints when a process was created, as Windows counts it. */
export const processTimeScript = (pid: number) =>
  `$p = try { [Diagnostics.Process]::GetProcessById(${pid}) } catch { Get-Process -Id ${pid} -ErrorAction Stop }; $p.StartTime.ToFileTimeUtc()`;

/** `unknown` when it cannot be told: only our own record of the start may then stand in (postgres.ts). */
export type ServerCheck = 'yes' | 'no' | 'unknown';

export async function isServerProcess({ pid, startedAt, pgdata }: ServerFile, { run, env, platform = process.platform }: ProbeOptions): Promise<ServerCheck> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown';
  const options = { env, timeoutMs: 30_000 };
  try {
    if (platform === 'win32') {
      if (!Number.isSafeInteger(startedAt) || startedAt <= 0) return 'unknown';
      // .NET first: for Get-Process, PowerShell searches every installed module, which can take longer
      // than the limit. A PC that lets scripts use only core types refuses .NET here, but has Get-Process.
      const script = processTimeScript(pid);
      const { code, stdout } = await run(windowsPowerShell(env), ['-NoProfile', '-NonInteractive', '-Command', script], options);
      if (code !== 0 || !/^\d+$/.test(stdout.trim())) return 'unknown';
      const created = Number(stdout.trim()) / 1e7 - EPOCH;
      if (created >= startedAt + AFTER) return 'no';
      return created >= startedAt - BEFORE ? 'yes' : 'unknown';
    }
    let folder = `/proc/${pid}/cwd`;
    if (platform === 'darwin') {
      const { code, stdout } = await run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], options);
      const name = /^n(.+)$/m.exec(stdout)?.[1];
      if (code !== 0 || !name) return 'unknown';
      folder = name;
    }
    const [working, data] = await Promise.all([fs.stat(folder, { bigint: true }), fs.stat(pgdata, { bigint: true })]);
    return working.dev === data.dev && working.ino === data.ino ? 'yes' : 'no';
  } catch {
    return 'unknown';
  }
}
