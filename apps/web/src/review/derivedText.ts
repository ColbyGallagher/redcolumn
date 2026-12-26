import { msg } from '@nb/i18n';
import { ServerClientError } from '../connect/client.ts';

/** What is said about issuing an edited copy of a revision as a new one. */

export const onlyAdminsIssue = (): string => msg('Only a project admin or server admin can issue an edited revision.');

/** A refusal that only such an upload meets, in words; null for any other error. */
export function describeDerivedError(err: unknown): string | null {
  if (!(err instanceof ServerClientError)) return null;
  if (err.code === 'invalid_derived_from') return msg('The server could not tell which revision this draft was made from. Start again from that revision.');
  if (err.code === 'invalid_derived_summary') return msg('The server cannot take this description of the changes. Shorten it and try again.');
  return null;
}
