import { msg } from '@nb/i18n';

/** How long leaving the register waits for what is being saved, before asking. */
export const LEAVE_WAIT_MS = 5_000;

export interface LeaveSaves {
  /** Some text was refused or could not be sent. */
  failed: boolean;
  /** Some saves had not ended when the wait did. */
  waiting: boolean;
}

/** Saves what the editors hold, and waits for it no longer than `waitMs`. */
export async function trySaves(commits: readonly (() => Promise<boolean>)[], waitMs = LEAVE_WAIT_MS): Promise<LeaveSaves> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'waiting'>((resolve) => {
    timer = setTimeout(() => resolve('waiting'), waitMs);
  });
  const ended = await Promise.all(commits.map((commit) => Promise.race([commit().catch(() => false), late])));
  clearTimeout(timer);
  return { failed: ended.includes(false), waiting: ended.includes('waiting') };
}

/**
 * What to say before leaving with text that is not saved. `kept` says that everything still waiting
 * is queued on an open document, which sends it by itself later.
 */
export function leaveQuestion({ failed, waiting }: LeaveSaves, kept: boolean): { text: string; discard: string } | null {
  if (!waiting) return failed ? { text: msg('Text typed in the register could not be saved.'), discard: msg('Discard') } : null;
  if (failed) {
    return {
      text: kept
        ? msg('Some text typed in the register could not be saved. The rest is kept on this device and will be sent when the connection is back.')
        : msg('Some text typed in the register could not be saved, and the server has not answered for the rest.'),
      discard: msg('Discard'),
    };
  }
  return {
    text: kept
      ? msg('The server is not answering. What you typed is kept on this device and will be sent when the connection is back.')
      : msg('The server has not answered, so what you typed in the register may not be saved.'),
    discard: msg('Leave'),
  };
}

/**
 * The same for exporting, which takes nothing away: the choice is to export without what is not
 * saved, or to stay. Asks only when something is not saved.
 */
export async function mayExport(
  commits: readonly (() => Promise<boolean>)[],
  kept: () => boolean,
  ask: (question: { text: string; discard: string }) => Promise<boolean>,
  waitMs = LEAVE_WAIT_MS,
): Promise<'saved' | 'without' | 'stay'> {
  const question = leaveQuestion(await trySaves(commits, waitMs), kept());
  if (!question) return 'saved';
  return (await ask({ text: question.text, discard: msg('Export without it') })) ? 'without' : 'stay';
}
