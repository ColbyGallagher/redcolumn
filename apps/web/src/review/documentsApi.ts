import type { StatusDef } from '@nb/ops';
import type { StatusRules } from '@nb/sync';
import { ServerClientError, type ProjectRole } from '../connect/client.ts';

/** Same-origin calls about a project's documents. The session cookie goes with them. */

export interface RevisionSummary {
  id: string;
  label: string;
  /** The name of the file as it was added. Null or absent where the server does not know it. */
  fileName?: string | null;
  fileSize: number;
  pageCount: number;
  processingStatus: 'pending' | 'processing' | 'ready' | 'failed';
  processingError: string | null;
  createdAt: string | null;
  /**
   * Whether a person has confirmed which sheets this revision's pages continue. Null for a
   * document's first revision, whose pages took their sheets as they were read.
   */
  sheetMatch?: 'proposed' | 'confirmed' | null;
  /** Where a derived revision came from; null for one uploaded as it is. */
  derivedFrom?: { revisionId: string; label: string; by: string | null; summary: string | null } | null;
}

export interface DocumentSummary {
  id: string;
  number: string;
  title: string;
  revisions: RevisionSummary[];
  /**
   * The comments on the document that the signed-in person may see, open and in all. Null or absent
   * when it is not known.
   */
  comments?: { open: number; total: number } | null;
}

export interface RevisionTarget {
  projectId: string;
  documentId: string;
  revisionId: string;
  /** Optional 0-based page index to jump to after opening. */
  pageIndex?: number;
  /** Optional markup id to select after opening. */
  markupId?: string;
}

/** A server revision's tab id: never a library file's. */
/** A revision to open, with what to call it if it cannot be. */
export interface NamedRevision {
  target: RevisionTarget;
  name: string;
}

export const serverFileId = (target: Pick<RevisionTarget, 'documentId' | 'revisionId'>) =>
  `server:${target.documentId}:${target.revisionId}`;

/** What the viewer needs to open a revision. */
export interface RevisionOpenInfo {
  project: { id: string; name: string };
  document: { id: string; number: string; title: string };
  revision: { id: string; label: string; fileSha256: string; fileSize: number; pageCount: number };
  /** Page ids in page order. */
  pages: string[];
  streamId: string;
  /** The stream of the document's project, which its markups' issues are written to. */
  projectStreamId: string;
  scopeId: string;
  laneId: string;
  role: ProjectRole;
  /** The project's status set, in order. */
  statuses: StatusDef[];
  /** What this person may do with statuses and ticks. */
  rules: StatusRules;
  user: { id: string; name: string };
  members: { userId: string; name: string }[];
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The error a failed response describes. */
export async function responseError(res: Response): Promise<ServerClientError> {
  let code = `http_${res.status}`;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error) code = body.error;
  } catch {
    // Not a JSON answer.
  }
  return new ServerClientError(res.status, code);
}

export async function getJson<T>(path: string, fetchImpl: FetchLike): Promise<T> {
  const res = await fetchImpl(path, { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } });
  if (!res.ok) throw await responseError(res);
  return (await res.json()) as T;
}

const project = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;

export const revisionPath = (t: RevisionTarget) =>
  `${project(t.projectId)}/documents/${encodeURIComponent(t.documentId)}/revisions/${encodeURIComponent(t.revisionId)}`;

export async function listDocuments(projectId: string, fetchImpl: FetchLike): Promise<DocumentSummary[]> {
  return (await getJson<{ documents: DocumentSummary[] }>(`${project(projectId)}/documents`, fetchImpl)).documents;
}

export function getOpenInfo(target: RevisionTarget, fetchImpl: FetchLike): Promise<RevisionOpenInfo> {
  return getJson<RevisionOpenInfo>(`${revisionPath(target)}/open`, fetchImpl);
}

export async function getRevisionFile(target: RevisionTarget, fetchImpl: FetchLike): Promise<ArrayBuffer> {
  const res = await fetchImpl(`${revisionPath(target)}/file`, { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) throw await responseError(res);
  return res.arrayBuffer();
}
