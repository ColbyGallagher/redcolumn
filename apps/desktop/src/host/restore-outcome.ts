// How the last restore went, kept in the hosting folder until a window has shown it: the window that
// asked may have been closed, or the app ended half way. It holds what the page is told and no more.
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeAtomic } from '../atomic';
import type { HostPaths } from './config';
import type { RestoreResult } from './restore';

export type RestoreOutcome = { at: string } & (
  | { kind: 'result'; result: RestoreResult }
  /** The app ended during the switch, and the next start finished it: what was restored is in place. */
  | { kind: 'resumed' }
  /** The app ended before the switch: nothing was changed. */
  | { kind: 'interrupted' }
);

const fileOf = (paths: HostPaths) => path.join(paths.root, 'restore-outcome.json');

export async function readOutcome(paths: HostPaths): Promise<RestoreOutcome | null> {
  try {
    const data = JSON.parse(await fs.readFile(fileOf(paths), 'utf8')) as RestoreOutcome | null;
    if (typeof data?.at !== 'string') return null;
    if (data.kind === 'resumed' || data.kind === 'interrupted') return data;
    return data.kind === 'result' && typeof data.result?.ok === 'boolean' ? data : null;
  } catch {
    return null;
  }
}

export const writeOutcome = (paths: HostPaths, outcome: RestoreOutcome): Promise<void> => writeAtomic(fileOf(paths), JSON.stringify(outcome));

export const removeOutcome = (paths: HostPaths): Promise<void> => fs.rm(fileOf(paths), { force: true });
