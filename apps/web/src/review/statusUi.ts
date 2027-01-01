/*
 * What the status and tick controls ask the document in front. A file on this device lets anyone
 * who may change it set any status. A server document follows the project's rules, and numbers its
 * comments on the server.
 */

import { msg } from '@nb/i18n';
import type { StatusRules } from '@nb/sync';

/** What a document whose statuses are shared by a server says about them. */
export interface SharedStatuses {
  /** Whether every one of these markups may be given this status. */
  mayChooseStatus(markupIds: readonly string[], statusId: string): boolean;
  /** Why `statusId` is disabled for these markups, or null when it may be chosen (or has no special reason). */
  statusDisabledReason?(markupIds: readonly string[], statusId: string): string | null;
  mayTick(markupIds?: readonly string[]): boolean;
  /** Why a tick is disabled for these markups, when the closing rules are the reason. */
  tickDisabledReason?(markupIds: readonly string[]): string | null;
  /** Whether the tick that clicking on this markup would change is on. */
  isTicked(markupId: string): boolean;
  /** What to show as a markup's ID while the server has not numbered it yet, or null. */
  temporaryId(markupId: string): string | null;
  /** The name of whoever raised a markup's issue, or null while it has none. */
  raisedBy(markupId: string): string | null;
  /** Who last edited a markup's wording/content when different from its original author, with timestamp. */
  editedBy?(markupId: string): { name: string; at: number } | null;
}

/**
 * Why someone may not close a comment, from the project's closing rules. The drawing and the
 * register both say this.
 */
export function closeDisabledReason(rules: Partial<Pick<StatusRules, 'close' | 'closers'>> | undefined): string {
  const who = (rules?.closers ?? [])
    .map((h) => {
      switch (h.kind) {
        case 'role':
          return h.role === 'project_admin' ? msg('project admins') : h.role === 'reviewer' ? msg('reviewers') : h.role;
        case 'author':
          return msg('the comment’s author');
        case 'assignee':
          return msg('the assignee');
        case 'designer':
          return msg('the designer');
        case 'lane':
          return h.name ? msg('anyone on {side}', { side: h.name }) : msg('the closing side');
        case 'user':
          return msg('named people');
        case 'group':
          return msg('named groups');
        case 'party':
          return msg('named firms');
      }
    })
    .filter((v, i, a) => a.indexOf(v) === i);
  if (who.length > 0) {
    return msg('Only {who} can close comments. A project admin can change this in Process settings.', { who: who.join(', ') });
  }
  if (rules?.close === 'own') {
    return msg('You can only close comments you raised. A project admin can change this in Process settings.');
  }
  return msg('You are not allowed to close comments here. A project admin can change this in Process settings.');
}

const shared = (doc: object | null | undefined): SharedStatuses | null =>
  doc && typeof (doc as Partial<SharedStatuses>).mayChooseStatus === 'function' ? (doc as SharedStatuses) : null;

export const mayChooseStatus = (doc: object | null | undefined, markupIds: readonly string[], statusId: string): boolean =>
  shared(doc)?.mayChooseStatus(markupIds, statusId) ?? true;

export const statusDisabledReason = (doc: object | null | undefined, markupIds: readonly string[], statusId: string): string | null =>
  shared(doc)?.statusDisabledReason?.(markupIds, statusId) ?? null;

export const mayTick = (doc: object | null | undefined, markupIds: readonly string[] = []): boolean => shared(doc)?.mayTick(markupIds) ?? true;

export const tickDisabledReason = (doc: object | null | undefined, markupIds: readonly string[]): string | null =>
  shared(doc)?.tickDisabledReason?.(markupIds) ?? null;

/** Whether a tick control for this markup shows as ticked, so that using it can also take the tick off. */
export const isTicked = (doc: object | null | undefined, m: { id: string; checked?: boolean }): boolean =>
  shared(doc)?.isTicked(m.id) ?? !!m.checked;

export const temporaryId = (doc: object | null | undefined, markupId: string): string | null =>
  shared(doc)?.temporaryId(markupId) ?? null;

export const raisedBy = (doc: object | null | undefined, markupId: string): string | null =>
  shared(doc)?.raisedBy(markupId) ?? null;

export const editedBy = (doc: object | null | undefined, markupId: string): { name: string; at: number } | null =>
  shared(doc)?.editedBy?.(markupId) ?? null;
