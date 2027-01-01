import { ServerClientError, type ProjectRole } from '../connect/client.ts';
import { getJson, responseError, type FetchLike } from './documentsApi.ts';

export type ReviewSessionState = 'open' | 'closed';

export interface ReviewSessionActorRef {
  userId: string;
  name: string;
}

export interface ReviewSessionDocumentItem {
  documentId: string;
  revisionId: string;
  number: string;
  title: string | null;
  revisionLabel: string;
  processingStatus: 'pending' | 'processing' | 'ready' | 'failed';
}

export interface ReviewSessionReviewerItem {
  userId: string;
  name: string;
  email: string;
  role: ProjectRole | null;
  active: boolean;
  finishedAt: string | null;
}

export interface ReviewSessionRecord {
  id: string;
  projectId: string;
  name: string;
  note: string | null;
  dueDate: string | null;
  state: ReviewSessionState;
  version: number;
  createdBy: ReviewSessionActorRef | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  closedBy: ReviewSessionActorRef | null;
  documents: ReviewSessionDocumentItem[];
  reviewers: ReviewSessionReviewerItem[];
}

export interface ReviewSessionListResponse {
  role: ProjectRole;
  sessions: ReviewSessionRecord[];
}

export interface SaveReviewSessionPayload {
  name: string;
  note: string | null;
  dueDate: string | null;
  documents: Array<{ documentId: string; revisionId?: string }>;
  reviewerIds: string[];
}

export interface UpdateReviewSessionPayload extends SaveReviewSessionPayload {
  version: number;
}

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/review-sessions`;

async function sendJson<T>(path: string, method: 'POST' | 'PATCH', body: unknown, fetchImpl: FetchLike): Promise<T> {
  const res = await fetchImpl(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await responseError(res);
  return (await res.json()) as T;
}

export function isOlderServerReviewSessionsError(err: unknown): boolean {
  return err instanceof ServerClientError && err.status === 404 && err.code !== 'not_found';
}

export function listReviewSessions(projectId: string, fetchImpl: FetchLike): Promise<ReviewSessionListResponse> {
  return getJson<ReviewSessionListResponse>(base(projectId), fetchImpl);
}

export async function createReviewSession(
  projectId: string,
  payload: SaveReviewSessionPayload,
  fetchImpl: FetchLike,
): Promise<ReviewSessionRecord> {
  const data = await sendJson<{ session: ReviewSessionRecord }>(base(projectId), 'POST', payload, fetchImpl);
  return data.session;
}

export async function updateReviewSession(
  projectId: string,
  sessionId: string,
  payload: UpdateReviewSessionPayload,
  fetchImpl: FetchLike,
): Promise<ReviewSessionRecord> {
  const data = await sendJson<{ session: ReviewSessionRecord }>(
    `${base(projectId)}/${encodeURIComponent(sessionId)}`,
    'PATCH',
    payload,
    fetchImpl,
  );
  return data.session;
}

export async function closeReviewSession(
  projectId: string,
  sessionId: string,
  version: number,
  fetchImpl: FetchLike,
): Promise<ReviewSessionRecord> {
  const data = await sendJson<{ session: ReviewSessionRecord }>(
    `${base(projectId)}/${encodeURIComponent(sessionId)}/close`,
    'POST',
    { version },
    fetchImpl,
  );
  return data.session;
}

export async function reopenReviewSession(
  projectId: string,
  sessionId: string,
  version: number,
  fetchImpl: FetchLike,
): Promise<ReviewSessionRecord> {
  const data = await sendJson<{ session: ReviewSessionRecord }>(
    `${base(projectId)}/${encodeURIComponent(sessionId)}/reopen`,
    'POST',
    { version },
    fetchImpl,
  );
  return data.session;
}

export async function setReviewSessionFinished(
  projectId: string,
  sessionId: string,
  finished: boolean,
  fetchImpl: FetchLike,
): Promise<ReviewSessionRecord> {
  const data = await sendJson<{ session: ReviewSessionRecord }>(
    `${base(projectId)}/${encodeURIComponent(sessionId)}/finish`,
    'POST',
    { finished },
    fetchImpl,
  );
  return data.session;
}
