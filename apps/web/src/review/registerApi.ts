import type { Operation, OpsState, Rejection, StatusDef } from '@nb/ops';
import type { StatusRules } from '@nb/sync';
import type { ProjectRole } from '../connect/client.ts';
import { getJson, responseError, revisionPath, type FetchLike, type RevisionTarget } from './documentsApi.ts';

/** Client-side types and calls for the live project register, export previews, and revision export snapshots. */

export type RegisterDenyCode =
  | 'viewer'
  | 'session_locked'
  | 'session_closed'
  | 'stage_closed'
  | 'stage_upcoming'
  | 'record_locked'
  | 'not_author'
  | 'only_author'
  | 'other_lane'
  | 'released'
  | 'released_no_delete'
  | 'cannot_close'
  | 'cannot_change_status'
  | 'cannot_tick'
  | 'cannot_reply'
  | 'forbidden';

export interface RegisterEntryPermissions {
  editMarkup: boolean;
  editMarkupReason?: RegisterDenyCode;
  changeStatus: boolean;
  changeStatusReason?: RegisterDenyCode;
  allowedStatuses: string[];
  closeReason?: RegisterDenyCode;
  tick: boolean;
  tickReason?: RegisterDenyCode;
  reply: boolean;
  replyReason?: RegisterDenyCode;
}

export interface RegisterEntryVersions {
  comment: number;
  text: number;
  subject: number;
  checked: number;
}

export interface ProjectRegisterReply {
  id: string;
  authorId: string;
  authorName: string;
  text: string;
  createdAt: number;
  parentId: string | null;
  kind: 'reply' | 'formal' | 'note';
  bodyVersion?: number;
  canEdit?: boolean;
  canDelete?: boolean;
  editReason?: RegisterDenyCode;
  /** Why it cannot be deleted, when that is not why it cannot be edited. */
  deleteReason?: RegisterDenyCode;
}

export interface ProjectRegisterStatusEvent {
  id: string;
  from: string | null;
  to: string;
  actorId: string;
  actorName: string;
  at: number;
  note: string | null;
}

export interface ProjectRegisterEntry {
  markupId: string;
  issueId: string | null;
  issueNumber: number | null;
  statusId: string;
  sharedStatus?: string | null;
  statusDivergesFromShared?: boolean;
  pendingStatusEventId?: string | null;
  checked: boolean;
  documentId: string;
  documentNumber: string;
  documentTitle: string;
  discipline: string | null;
  /** The newest revision the markup is placed on. */
  revisionId: string;
  revisionLabel: string;
  /** The revision of the markup's original placement (absent from an older server). */
  revisionRaisedOnId?: string;
  revisionRaisedOnLabel?: string;
  pageIndex: number;
  sheetNumber: string;
  markupType: string;
  subject: string;
  label: string;
  comment: string;
  text: string;
  color: string;
  authorId: string;
  authorName: string;
  /** Name and timestamp of whoever last edited the wording when different from the original author (same side only). */
  modifiedByName?: string | null;
  wordingModifiedAt?: number | null;
  createdAt: number;
  modifiedAt: number;
  replies: ProjectRegisterReply[];
  statusHistory?: ProjectRegisterStatusEvent[];
  closedById: string | null;
  closedByName: string | null;
  closedAt: number | null;
  /** The revision the closing status change says was checked; null when open or not recorded. */
  revisionCheckedId?: string | null;
  revisionCheckedLabel?: string | null;
  groupId?: string | null;
  versions?: RegisterEntryVersions;
  permissions?: RegisterEntryPermissions;
}

export interface ProjectRegisterDocument {
  id: string;
  number: string;
  title: string;
  discipline: string | null;
  latestRevisionId: string | null;
  latestRevisionLabel: string | null;
}

export interface ProjectRegisterData {
  project: {
    id: string;
    name: string;
    number: string | null;
    description: string | null;
  };
  statuses: StatusDef[];
  documents: ProjectRegisterDocument[];
  entries: ProjectRegisterEntry[];
  generatedAt: string;
  scopeId?: string;
  laneId?: string;
  actorId?: string;
  role?: ProjectRole;
  sessionState?: 'open' | 'locked' | 'closed' | null;
  rules?: StatusRules;
}

export interface RevisionSnapshotInfo {
  project: { id: string; name: string };
  document: { id: string; number: string; title: string };
  revision: { id: string; label: string; pageCount: number };
  pages: string[];
  pageLabels: (string | null)[];
  laneId: string;
  statuses: StatusDef[];
  members: { userId: string; name: string }[];
  state: OpsState;
}

export interface ExportPreviewCounts {
  issues: number;
  markups: number;
  replies: number;
  statusEvents: number;
}

export interface ExportPreviewSampleIssue {
  issueId: string;
  issueNumber: number | null;
  tempLabel: string | null;
  title: string;
  statusId: string;
}

export interface AudienceExportPreview {
  audienceLane: { id: string; name: string } | null;
  included: ExportPreviewCounts;
  excluded: ExportPreviewCounts;
  sampleIssues: ExportPreviewSampleIssue[];
  /** With a revision: the open comments left out because their position on it is not confirmed. */
  unconfirmedOpen: number;
}

export interface AudienceQueryOptions {
  audienceLaneId?: string | null;
}

export function getProjectRegister(
  projectId: string,
  fetchImpl: FetchLike,
  options: AudienceQueryOptions = {},
): Promise<ProjectRegisterData> {
  const qs = options.audienceLaneId ? `?audienceLaneId=${encodeURIComponent(options.audienceLaneId)}` : '';
  return getJson<ProjectRegisterData>(`/api/projects/${encodeURIComponent(projectId)}/register${qs}`, fetchImpl);
}

export async function previewProjectExport(
  projectId: string,
  body: { audienceLaneId?: string | null; revisionId?: string | null },
  fetchImpl: FetchLike,
): Promise<AudienceExportPreview> {
  const res = await fetchImpl(`/api/projects/${encodeURIComponent(projectId)}/exports/preview`, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await responseError(res);
  return (await res.json()) as AudienceExportPreview;
}

export function getRevisionSnapshot(
  target: RevisionTarget,
  fetchImpl: FetchLike,
  options: AudienceQueryOptions = {},
): Promise<RevisionSnapshotInfo> {
  const qs = options.audienceLaneId ? `?audienceLaneId=${encodeURIComponent(options.audienceLaneId)}` : '';
  return getJson<RevisionSnapshotInfo>(`${revisionPath(target)}/snapshot${qs}`, fetchImpl);
}

export type StreamOpsResult =
  | { ok: true; streamId: string }
  | {
      ok: false;
      status: number;
      code: string;
      rejection?: Rejection | { code: string; message?: string };
    };

/**
 * Submits one operation or an atomic batch to a document or project stream using the server's
 * standard `/api/projects/:projectId/streams/:streamId/ops` pipeline.
 */
export async function submitStreamOps(
  projectId: string,
  streamId: string,
  ops: readonly Operation[],
  fetchImpl: FetchLike,
): Promise<StreamOpsResult> {
  const res = await fetchImpl(
    `/api/projects/${encodeURIComponent(projectId)}/streams/${encodeURIComponent(streamId)}/ops`,
    {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ ops }),
    },
  );
  if (res.ok) {
    return { ok: true, streamId };
  }
  let body: { error?: unknown; rejection?: unknown } = {};
  try {
    body = (await res.json()) as { error?: unknown; rejection?: unknown };
  } catch {
    // Non-JSON error body; fall through with HTTP status.
  }
  const code = typeof body.error === 'string' ? body.error : `http_${res.status}`;
  const rejection =
    body.rejection && typeof body.rejection === 'object'
      ? (body.rejection as Rejection | { code: string; message?: string })
      : undefined;
  return { ok: false, status: res.status, code, ...(rejection ? { rejection } : {}) };
}
