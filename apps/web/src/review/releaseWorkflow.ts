import { msg } from '@nb/i18n';
import type {
  CheckingState,
  ReleaseBatchItemResult,
  ReleasePreviewResult,
  WorkflowItemSummary,
} from './releaseApi.ts';

/** Pure UI helpers for checking badges, offline guards, and release preview summaries. */

export function checkingStateLabel(state: CheckingState): string {
  switch (state) {
    case 'draft':
      return msg('Draft');
    case 'submitted':
      return msg('Submitted for check');
    case 'approved':
      return msg('Approved');
    case 'returned':
      return msg('Returned');
    case 'released':
      return msg('Released');
    case 'withdrawn':
      return msg('Withdrawn');
    case 'stopped':
      return msg('Stopped');
  }
}

export function offlineGuardMessage(offline: boolean): string | null {
  return offline ? msg('Releasing requires a connection to the server.') : null;
}

export function canRunWorkflowAction(offline: boolean, count: number): boolean {
  return !offline && count > 0;
}

export function describeReleaseReason(reason?: string, detail?: string): string {
  switch (reason) {
    case 'not_found':
      return msg('Not found or not visible');
    case 'forbidden':
      return detail || msg('You do not have permission to release this item');
    case 'invalid_state':
      return detail || msg('Requires checking approval before release');
    case 'rev_mismatch':
      return msg('Item changed since preview; refresh and try again');
    case 'locked':
      return msg('Locked');
    default:
      return detail || reason || msg('Blocked');
  }
}

export function formatPreviewSummary(preview: Pick<ReleasePreviewResult, 'summary'>): string {
  const { releasableCount, blockedCount } = preview.summary;
  if (blockedCount === 0) {
    return msg('{count, plural, one {# item ready to release} other {# items ready to release}}', {
      count: releasableCount,
    });
  }
  if (releasableCount === 0) {
    return msg('{count, plural, one {# item blocked} other {# items blocked}}', {
      count: blockedCount,
    });
  }
  return msg('{ready} ready, {blocked} blocked', { ready: releasableCount, blocked: blockedCount });
}

export function countBatchOutcomes(results: readonly ReleaseBatchItemResult[]): { succeeded: number; failed: number } {
  let succeeded = 0;
  let failed = 0;
  for (const r of results) {
    if (r.ok) succeeded += 1;
    else failed += 1;
  }
  return { succeeded, failed };
}

export function generateBatchId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `batch_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Groups selected items by which checking/release actions are enabled on at least one of them. */
export function summarizeSelectionActions(items: readonly WorkflowItemSummary[]): {
  submittable: WorkflowItemSummary[];
  approvable: WorkflowItemSummary[];
  returnable: WorkflowItemSummary[];
  releasable: WorkflowItemSummary[];
} {
  return {
    submittable: items.filter((i) => i.actions.canSubmit),
    approvable: items.filter((i) => i.actions.canApprove),
    returnable: items.filter((i) => i.actions.canReturn),
    releasable: items.filter((i) => i.actions.canRelease),
  };
}
