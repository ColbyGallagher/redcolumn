import type { OpsState, StatusDef } from '@nb/ops';
import { defaultFetch, getJson, responseError, revisionPath, type FetchLike, type RevisionTarget } from './documentsApi.ts';

/** Client-side types and calls for the live project register, export previews, and revision export snapshots. */

export interface ProjectRegisterReply {
  id: string;
  authorId: string;
  authorName: string;
  text: string;
  createdAt: number;
  parentId: string | null;
  kind: 'reply' | 'formal' | 'note';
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
  fetchImpl: FetchLike = defaultFetch,
  options: AudienceQueryOptions = {},
): Promise<ProjectRegisterData> {
  const qs = options.audienceLaneId ? `?audienceLaneId=${encodeURIComponent(options.audienceLaneId)}` : '';
  return getJson<ProjectRegisterData>(`/api/projects/${encodeURIComponent(projectId)}/register${qs}`, fetchImpl);
}

export async function previewProjectExport(
  projectId: string,
  body: { audienceLaneId?: string | null; revisionId?: string | null },
  fetchImpl: FetchLike = defaultFetch,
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
  fetchImpl: FetchLike = defaultFetch,
  options: AudienceQueryOptions = {},
): Promise<RevisionSnapshotInfo> {
  const qs = options.audienceLaneId ? `?audienceLaneId=${encodeURIComponent(options.audienceLaneId)}` : '';
  return getJson<RevisionSnapshotInfo>(`${revisionPath(target)}/snapshot${qs}`, fetchImpl);
}
