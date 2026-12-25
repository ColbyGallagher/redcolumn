// Runs one of the hosted programs. The runner is passed to what uses it, so that tests can stand in.
import { spawn, type ChildProcess } from 'node:child_process';
import { HostError } from './config';

export interface RunResult {
  /** `null` when the process was ended, for example at the time limit. */
  code: number | null;
  stderr: string;
  stdout: string;
}

export type Run = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; ignoreOutput?: boolean; timeoutMs: number },
) => Promise<RunResult>;

/**
 * `postgres_missing` also covers a program that antivirus or policy will not let run, and too many
 * open files. So the caller checks the installed files before downloading them again, and repairs
 * at most once.
 */
export const runProcess: Run = (file, args, { env, cwd, ignoreOutput, timeoutMs }) =>
  new Promise((resolve, reject) => {
    // Node's own message names the program's folder, so only its code is kept.
    const failed = (err: unknown) => reject(new HostError('postgres_missing', (err as NodeJS.ErrnoException).code));
    let child: ChildProcess;
    try {
      // A program that leaves a server behind must get no pipes: it keeps them open and the command never ends.
      child = spawn(file, args, { env, cwd, windowsHide: true, timeout: timeoutMs, stdio: ignoreOutput ? 'ignore' : ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      // Some failures, such as a damaged program, are thrown here and never reach 'error'.
      return failed(err);
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => (stdout = (stdout + chunk).slice(-4000)));
    child.stderr?.on('data', (chunk) => (stderr = (stderr + chunk).slice(-4000)));
    child.on('error', failed);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
