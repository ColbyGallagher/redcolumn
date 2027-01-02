// What a Reconnect, Refresh or Try again that did not work says, by what happened.
import { formattingLocale, msg } from '@nb/i18n';
import type { Outcome } from './attempt.ts';

export type Failed = Exclude<Outcome, 'connected'>;

/** `standing`: what the page says of why the server is not reached, said after when it was tried. */
export function failureText(why: Failed, server: string, at: number, standing?: string): string {
  if (why === 'signed-out') return msg('You are signed out of {server}. Sign in again.', { server });
  const time = new Intl.DateTimeFormat(formattingLocale(), { timeStyle: 'medium' }).format(new Date(at));
  if (why === 'error') return msg('{server} answered, but with an error. Last tried {time}. Try again in a moment, or ask whoever hosts it.', { server, time });
  if (standing) return `${msg('Still can’t connect to {server}. Last tried {time}.', { server, time })} ${standing}`;
  return msg('Still can’t connect to {server}. Last tried {time}. Check that this computer is on the network, then try again.', { server, time });
}
