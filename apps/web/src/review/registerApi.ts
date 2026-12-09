import type { OpsState, StatusDef } from '@nb/ops';
import { defaultFetch, getJson, revisionPath, type FetchLike, type RevisionTarget } from './documentsApi.ts';

/** Client-side types and calls for the live project register and revision export snapshots. */

export interface ProjectRegisterReply {
  id: string;
  authorId: string;
  authorName: string;
  text: string;
  createdAt: number;
  parentId: string | null;
  kind: 'reply' | 'formal' | 'note';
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
  revisionId: string;
  revisionLabel: string;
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
  closedById: string | null;
  closedByName: string | null;
  closedAt: number | null;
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

export function getProjectRegister(projectId: string, fetchImpl: FetchLike = defaultFetch): Promise<ProjectRegisterData> {
  return getJson<ProjectRegisterData>(`/api/projects/${encodeURIComponent(projectId)}/register`, fetchImpl);
}

export function getRevisionSnapshot(target: RevisionTarget, fetchImpl: FetchLike = defaultFetch): Promise<RevisionSnapshotInfo> {
  return getJson<RevisionSnapshotInfo>(`${revisionPath(target)}/snapshot`, fetchImpl);
}
