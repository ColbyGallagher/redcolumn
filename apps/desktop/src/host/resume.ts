// "Restart and update" stops hosting, and the app the installer starts again is not told to host. A
// note on disk carries that over. No Electron imports, so it runs under node --test.
import fs from 'node:fs/promises';
import { writeAtomic } from '../atomic';

/** An installer that took longer than this is not the restart the note was left for. */
export const RESUME_LIMIT_MS = 30 * 60_000;

export function createResumeMarker(file: string, now: () => number = Date.now) {
  const clear = () => fs.rm(file, { force: true });
  return {
    set: () => writeAtomic(file, String(now())),
    clear,
    /** Whether hosting is to be started. The note is good for one look. */
    async take(): Promise<boolean> {
      const text = await fs.readFile(file, 'utf8').catch(() => null);
      if (text === null) return false;
      await clear();
      const age = now() - Number(text);
      return age >= 0 && age < RESUME_LIMIT_MS;
    },
  };
}
export type ResumeMarker = ReturnType<typeof createResumeMarker>;
