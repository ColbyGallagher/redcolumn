import { defaultFetch, getJson, responseError, type FetchLike } from './documentsApi.ts';

/*
 * Client-side types and API calls for checking (submit, approve, return) and bulk release
 * workflows (`services/server/src/releaseRoutes.ts`).
 */

export type WorkflowItemKind = 'issue' | 'markup' | 'response' | 'statusEvent';
export type CheckingState = 'draft' | 'submitted' | 'approved' | 'returned' | 'released' | 'withdrawn' | 'stopped';
export type ReleaseBatchStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface WorkflowItemRef {
  kind: WorkflowItemKind;
  id: string;
}

export interface ReleaseItemInput extends WorkflowItemRef {
  expectedRev?: number;
}

export interface WorkflowItemSummary {
  kind: WorkflowItemKind;
  id: string;
  title: string;
  issueNumber: number | null;
  rev: number;
  originLaneId: string;
  checkingState: CheckingState;
  approvedRev: number | null;
  returnNote: string | null;
  releasedToLaneIds: string[];
  actions: {
    canSubmit: boolean;
    canApprove: boolean;
    canReturn: boolean;
    canRelease: boolean;
  };
}

export interface WorkflowGateSummary {
  id: string;
  name: string;
  fromLaneId: string;
  toLaneIds: string[];
  itemKinds: ('comment' | 'response' | 'status')[];
  requiresCheck: boolean;
}

export interface WorkflowOverview {
  projectId: string;
  scopeId: string;
  actorLaneIds: string[];
  lanes: { id: string; name: string }[];
  gates: WorkflowGateSummary[];
  items: WorkflowItemSummary[];
}

export interface CheckingItemResult {
  kind: WorkflowItemKind;
  id: string;
  ok: boolean;
  checkingState?: CheckingState;
  approvedRev?: number | null;
  error?: string;
  detail?: string;
}

export interface ReleasePreviewItem {
  kind: WorkflowItemKind;
  id: string;
  title: string | null;
  currentRev: number | null;
  canRelease: boolean;
  reason?: string;
  detail?: string;
  alreadyReleasedTo: string[];
}

export interface ReleasePreviewResult {
  gate: {
    id: string;
    name: string;
    fromLaneId: string;
    toLaneIds: string[];
    requiresCheck: boolean;
  };
  targetLanes: { id: string; name: string }[];
  items: ReleasePreviewItem[];
  summary: {
    releasableCount: number;
    blockedCount: number;
  };
}

export interface ReleaseBatchItemResult {
  kind: WorkflowItemKind;
  id: string;
  ok: boolean;
  rev?: number;
  releaseIds?: string[];
  alreadyReleased?: boolean;
  error?: string;
  detail?: string;
}

export interface ReleaseBatchView {
  batchId: string;
  projectId: string;
  scopeId: string;
  gateId: string | null;
  targetLaneIds: string[];
  status: ReleaseBatchStatus;
  results: ReleaseBatchItemResult[];
  createdAt: string;
  completedAt: string | null;
}

const projectBase = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;

async function postJson<T>(path: string, body: unknown, fetchImpl: FetchLike = defaultFetch): Promise<T> {
  const res = await fetchImpl(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await responseError(res);
  return (await res.json()) as T;
}

export function getWorkflowItems(
  projectId: string,
  scopeId?: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<WorkflowOverview> {
  const query = scopeId ? `?scopeId=${encodeURIComponent(scopeId)}` : '';
  return getJson<WorkflowOverview>(`${projectBase(projectId)}/workflow/items${query}`, fetchImpl);
}

export function submitCheckingItems(
  projectId: string,
  input: { scopeId?: string; items: readonly WorkflowItemRef[] },
  fetchImpl: FetchLike = defaultFetch,
): Promise<{ results: CheckingItemResult[] }> {
  return postJson<{ results: CheckingItemResult[] }>(`${projectBase(projectId)}/checking/submit`, input, fetchImpl);
}

export function approveCheckingItems(
  projectId: string,
  input: { scopeId?: string; gateId?: string; items: readonly WorkflowItemRef[] },
  fetchImpl: FetchLike = defaultFetch,
): Promise<{ results: CheckingItemResult[] }> {
  return postJson<{ results: CheckingItemResult[] }>(`${projectBase(projectId)}/checking/approve`, input, fetchImpl);
}

export function returnCheckingItems(
  projectId: string,
  input: { scopeId?: string; gateId?: string; note?: string; items: readonly WorkflowItemRef[] },
  fetchImpl: FetchLike = defaultFetch,
): Promise<{ results: CheckingItemResult[] }> {
  return postJson<{ results: CheckingItemResult[] }>(`${projectBase(projectId)}/checking/return`, input, fetchImpl);
}

export function previewReleaseItems(
  projectId: string,
  input: { scopeId?: string; gateId: string; targetLaneIds?: readonly string[]; items: readonly WorkflowItemRef[] },
  fetchImpl: FetchLike = defaultFetch,
): Promise<ReleasePreviewResult> {
  return postJson<ReleasePreviewResult>(`${projectBase(projectId)}/releases/preview`, input, fetchImpl);
}

export function startReleaseBatchRequest(
  projectId: string,
  input: {
    batchId: string;
    scopeId?: string;
    gateId: string;
    targetLaneIds?: readonly string[];
    items: readonly ReleaseItemInput[];
    retryFailed?: boolean;
  },
  fetchImpl: FetchLike = defaultFetch,
): Promise<ReleaseBatchView> {
  return postJson<ReleaseBatchView>(`${projectBase(projectId)}/releases`, input, fetchImpl);
}

export function getReleaseBatchStatus(
  projectId: string,
  batchId: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<ReleaseBatchView> {
  return getJson<ReleaseBatchView>(
    `${projectBase(projectId)}/releases/batches/${encodeURIComponent(batchId)}`,
    fetchImpl,
  );
}

export interface PollBatchOptions {
  intervalMs?: number;
  maxAttempts?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  onUpdate?: (batch: ReleaseBatchView) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Polls a release batch until it reaches `completed` or `failed`, or `maxAttempts` is exhausted. */
export async function pollReleaseBatch(
  projectId: string,
  batchId: string,
  options: PollBatchOptions = {},
): Promise<ReleaseBatchView> {
  const intervalMs = options.intervalMs ?? 250;
  const maxAttempts = options.maxAttempts ?? 120;
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const sleep = options.sleep ?? defaultSleep;

  let latest = await getReleaseBatchStatus(projectId, batchId, fetchImpl);
  options.onUpdate?.(latest);
  let attempts = 1;

  while ((latest.status === 'queued' || latest.status === 'running') && attempts < maxAttempts) {
    await sleep(intervalMs);
    latest = await getReleaseBatchStatus(projectId, batchId, fetchImpl);
    options.onUpdate?.(latest);
    attempts += 1;
  }
  return latest;
}
