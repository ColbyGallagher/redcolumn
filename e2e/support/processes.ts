// Which processes an app has, and whether they are still running (Windows). A number alone says
// neither: Windows gives a number out again, and keeps a child's note of its parent's number after the
// parent has ended. A process is its number, start time and program together.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type Proc = { pid: number; parent: number; started: string; path: string };

/** `root`, the processes it started, and theirs. One started before the process now holding its
 *  parent's number is not that process's: the number has been used again. */
export function tree(rows: readonly Proc[], root: number): Proc[] {
  const found = rows.filter((r) => r.pid === root);
  for (let i = 0; i < found.length; i++) for (const r of rows) if (r.parent === found[i]!.pid && r.started >= found[i]!.started && !found.includes(r)) found.push(r);
  return found;
}

/** Those of `counted` that are in `rows`. */
export function stillThere(counted: readonly Proc[], rows: readonly Proc[]): Proc[] {
  return counted.filter((c) => rows.some((r) => r.pid === c.pid && r.started === c.started && r.path === c.path));
}

async function table(): Promise<Proc[]> {
  // Start times in UTC and at full length, so that they compare as text.
  const script =
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString(\'o\') })`t$($_.ExecutablePath)" }';
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', script], { maxBuffer: 4 * 1024 * 1024 });
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [pid, parent, started = '', path = ''] = line.split('\t');
      return { pid: Number(pid), parent: Number(parent), started, path };
    });
}

export const descendants = async (pid: number): Promise<Proc[]> => tree(await table(), pid);

const numberInUse = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Those of `counted` still running, each as its number and program. */
export async function running(counted: readonly Proc[]): Promise<string[]> {
  const maybe = counted.filter((c) => numberInUse(c.pid));
  if (!maybe.length) return [];
  return stillThere(maybe, await table()).map((c) => `${c.pid} ${c.path}`);
}
