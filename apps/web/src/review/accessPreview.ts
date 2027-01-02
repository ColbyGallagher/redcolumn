import { msg } from '@nb/i18n';
import { getJson, responseError, type FetchLike } from './documentsApi.ts';
import type { ProcessPresetId, ProcessSettings, ProjectRole } from './processApi.ts';

export type AccessGainReason = 'added_to_lane' | 'party_visibility_widened' | 'role_upgraded';
export type AccessLossReason = 'removed_from_lane' | 'party_visibility_narrowed' | 'role_downgraded';

export interface AccessGain {
  userId?: string;
  partyId?: string;
  groupId?: string;
  displayName: string;
  laneId: string;
  laneName: string;
  reason: AccessGainReason;
  existingSharedItemCount: number;
}

export interface AccessLoss {
  userId?: string;
  partyId?: string;
  groupId?: string;
  displayName: string;
  laneId: string;
  laneName: string;
  reason: AccessLossReason;
}

export interface CheckerStep {
  scopeId: string;
  scopeName: string;
  gateId: string;
  name: string;
}

export interface AccessChangePreview {
  hasAccessChanges: boolean;
  gains: AccessGain[];
  losses: AccessLoss[];
  draftVisibilityWidenedLanes?: { laneId: string; laneName: string }[];
  /** For a removal, from a server that reports it: the approval steps that name the person as a checker. */
  checkerSteps?: CheckerStep[];
  /** For a removal: the approval steps that would have nobody to check them. */
  stepsLeftUnchecked?: CheckerStep[];
  confirmationToken: string;
}

export interface LaneJoinNotice {
  id: string;
  scopeId: string;
  laneId: string;
  laneName: string;
  userId: string;
  displayName: string;
  createdAt: string;
  singleSide?: boolean;
}

export type MemberChangeAction =
  | { action: 'update_role'; role: ProjectRole }
  | { action: 'remove' };

async function postJson<T>(path: string, body: unknown, fetchImpl: FetchLike): Promise<T> {
  const res = await fetchImpl(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return (await res.json()) as T;
  throw await responseError(res);
}

export function previewProcessAccess(
  projectId: string,
  input: { settings: ProcessSettings } | { preset: ProcessPresetId },
  scopeId: string | undefined,
  fetchImpl: FetchLike,
): Promise<AccessChangePreview> {
  return postJson<AccessChangePreview>(
    `/api/projects/${encodeURIComponent(projectId)}/process/access-preview`,
    { ...input, ...(scopeId ? { scopeId } : {}) },
    fetchImpl,
  );
}

export function previewMemberAccess(
  projectId: string,
  userId: string,
  action: MemberChangeAction,
  fetchImpl: FetchLike,
): Promise<AccessChangePreview> {
  return postJson<AccessChangePreview>(
    `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}/access-preview`,
    action,
    fetchImpl,
  );
}

export async function listLaneNotices(
  projectId: string,
  fetchImpl: FetchLike,
): Promise<LaneJoinNotice[]> {
  const data = await getJson<{ notices: LaneJoinNotice[] }>(
    `/api/projects/${encodeURIComponent(projectId)}/lane-notices`,
    fetchImpl,
  );
  return Array.isArray(data.notices) ? data.notices : [];
}

/** Whether a preview requires explicit user confirmation before applying the change. */
export function needsAccessConfirmation(preview: AccessChangePreview): boolean {
  return preview.hasAccessChanges;
}

/** `sides` is false for a project that is shown none: no side or firm is named. */
export function formatGainSummary(gain: AccessGain, sides = true): string {
  switch (gain.reason) {
    case 'added_to_lane':
      if (!sides) {
        return gain.existingSharedItemCount > 0
          ? msg(
              '{name} joins the project ({count, plural, one {# existing shared item becomes visible} other {# existing shared items become visible}})',
              { name: gain.displayName, count: gain.existingSharedItemCount },
            )
          : msg('{name} joins the project', { name: gain.displayName });
      }
      if (gain.existingSharedItemCount > 0) {
        return msg(
          '{name} joins {side} ({count, plural, one {# existing shared item becomes visible} other {# existing shared items become visible}})',
          { name: gain.displayName, side: gain.laneName, count: gain.existingSharedItemCount },
        );
      }
      return msg('{name} joins {side}', { name: gain.displayName, side: gain.laneName });
    case 'party_visibility_widened':
      if (!sides) {
        return gain.existingSharedItemCount > 0
          ? msg(
              '{name} sees more comments ({count, plural, one {# existing shared item becomes visible} other {# existing shared items become visible}})',
              { name: gain.displayName, count: gain.existingSharedItemCount },
            )
          : msg('{name} sees more comments', { name: gain.displayName });
      }
      if (gain.existingSharedItemCount > 0) {
        return msg(
          '{name} sees more firms on {side} ({count, plural, one {# existing shared item becomes visible} other {# existing shared items become visible}})',
          { name: gain.displayName, side: gain.laneName, count: gain.existingSharedItemCount },
        );
      }
      return msg('{name} sees more firms on {side}', { name: gain.displayName, side: gain.laneName });
    case 'role_upgraded':
      return msg('{name} gains {capability}', { name: gain.displayName, capability: gain.laneName });
  }
}

export function formatLossSummary(loss: AccessLoss, sides = true): string {
  switch (loss.reason) {
    case 'removed_from_lane':
      if (!sides) return msg('{name} loses access to the project', { name: loss.displayName });
      return msg('{name} loses access to {side}', { name: loss.displayName, side: loss.laneName });
    case 'party_visibility_narrowed':
      if (!sides) return msg('{name} sees fewer comments', { name: loss.displayName });
      return msg('{name} sees fewer firms on {side}', { name: loss.displayName, side: loss.laneName });
    case 'role_downgraded':
      return msg('{name} loses {capability}', { name: loss.displayName, capability: loss.laneName });
  }
}

export function formatDraftVisibilityWidened(laneName: string, sides = true): string {
  if (!sides) return msg('New drafts will be shared with everyone on the project by default');
  return msg('New drafts on {side} will be shared with the whole side by default', { side: laneName });
}

export function formatLaneJoinNotice(notice: Pick<LaneJoinNotice, 'displayName' | 'laneName' | 'singleSide'>): string {
  if (notice.singleSide) {
    return msg('{name} joined the project', { name: notice.displayName });
  }
  return msg('{name} joined your side ({side})', { name: notice.displayName, side: notice.laneName });
}
