import { msg } from '@nb/i18n';
import type { StatusDef } from '@nb/ops';
import { registerStatusName } from './projectRegister.ts';
import type { WorkflowGateSummary } from './releaseApi.ts';

/**
 * Pure UI helpers for per-lane status and the "shared state" indicator in the project register
 * and workflow views.
 */

export interface LaneStatusInput {
  statusId: string;
  sharedStatus?: string | null;
  statusDivergesFromShared?: boolean;
  pendingStatusEventId?: string | null;
}

export interface SharedStatusIndicator {
  /** Short pill label shown beneath the local status, e.g. "Shared: Open". */
  label: string;
  /** Tooltip explaining what other sides currently see until this status change is released. */
  hint: string;
  /** Resolved human-readable label for `sharedStatus`. */
  sharedLabel: string;
}

/**
 * Returns the shared-state indicator pill copy when this lane's status diverges from what was
 * last released across a wall, or `null` when synced, unreleased, or in a single-lane scope.
 */
export function sharedStatusIndicator(
  input: LaneStatusInput,
  statuses: readonly StatusDef[],
): SharedStatusIndicator | null {
  if (!input.statusDivergesFromShared || !input.sharedStatus) return null;
  const sharedLabel = registerStatusName(input.sharedStatus, statuses);
  return {
    label: msg('Shared: {status}', { status: sharedLabel }),
    hint: msg('Other sides still see {status} until this status change is released.', {
      status: sharedLabel,
    }),
    sharedLabel,
  };
}

/**
 * Whether a pending status change has a matching status-capable gate (visible even when offline,
 * so the button can be rendered disabled offline consistently with other workflow actions).
 */
export function hasShareablePendingStatus(
  input: Pick<LaneStatusInput, 'statusDivergesFromShared' | 'pendingStatusEventId'>,
  gates: readonly WorkflowGateSummary[],
): boolean {
  if (!input.statusDivergesFromShared || !input.pendingStatusEventId) return false;
  return gates.some((g) => g.itemKinds.includes('status'));
}

/**
 * Whether the user can currently open the release dialog to share a pending status change.
 */
export function canSharePendingStatus(
  input: Pick<LaneStatusInput, 'statusDivergesFromShared' | 'pendingStatusEventId'>,
  gates: readonly WorkflowGateSummary[],
  offline: boolean,
): boolean {
  if (offline) return false;
  return hasShareablePendingStatus(input, gates);
}
