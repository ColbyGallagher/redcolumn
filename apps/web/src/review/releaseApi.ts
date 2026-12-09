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
  /** "Draft-XXXX" while an issue has no number yet. */
  tempLabel?: string | null;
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
  /**
   * What a checker may do to the item, and what a checker did to it before release. These are told
   * only to the item's author and originating lane, and are optional so an older server that does
   * not send them is read as "nothing happened".
   */
  canCheckEdit?: boolean;
  canCheckDelete?: boolean;
  deletedAt?: string | null;
  deletedByCheckerName?: string | null;
  checkerNote?: string | null;
  checkerEditCount?: number;
  status?: string | null;
  sharedStatus?: string | null;
  statusDivergesFromShared?: boolean;
  pendingStatusEventId?: string | null;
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
  issueNumber?: number | null;
  tempLabel?: string | null;
  /** True when this release is the issue's first crossing of a wall, so it will be numbered. */
  willBeNumbered?: boolean;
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
  /** An issue's number after the release; `null` while it still has none. */
  number?: number | null;
  tempLabel?: string | null;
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

/** The wording of an item as a checker saw or set it, by field: issue `title`, markup `text`, response `body`. */
export type CheckerContent = Partial<Record<'title' | 'text' | 'body', string>>;

export type CheckerItemKind = Exclude<WorkflowItemKind, 'statusEvent'>;

export interface CheckerHistoryEntry {
  id: string;
  type: 'check.edit' | 'check.delete';
  /** ISO time. */
  at: string;
  actor: { id: string; name: string };
  prevRev: number;
  newRev?: number;
  /** What the item said before an edit, or when it was deleted. */
  before?: CheckerContent;
  after?: CheckerContent;
  note?: string;
}

export interface CheckerHistory {
  itemKind: CheckerItemKind;
  itemId: string;
  entries: CheckerHistoryEntry[];
}

export interface CheckerEditResult {
  ok: true;
  itemKind: CheckerItemKind;
  itemId: string;
  prevRev: number;
  newRev: number;
  checkingState: CheckingState;
}

export interface CheckerDeleteResult {
  ok: true;
  itemKind: CheckerItemKind;
  itemId: string;
  deleted: true;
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

/** Rewords an item before it is released. The original stays in its history; who raised it never changes. */
export function checkEditItem(
  projectId: string,
  input: {
    scopeId?: string;
    itemKind: CheckerItemKind;
    itemId: string;
    gateId?: string;
    patch: { title?: string; text?: string; body?: string };
    note?: string;
    expectedRev?: number;
  },
  fetchImpl: FetchLike = defaultFetch,
): Promise<CheckerEditResult> {
  return postJson<CheckerEditResult>(`${projectBase(projectId)}/checking/edit`, input, fetchImpl);
}

/** Soft-deletes an item before it is released; its author is still told what happened to it. */
export function checkDeleteItem(
  projectId: string,
  input: { scopeId?: string; itemKind: CheckerItemKind; itemId: string; gateId?: string; note?: string; expectedRev?: number },
  fetchImpl: FetchLike = defaultFetch,
): Promise<CheckerDeleteResult> {
  return postJson<CheckerDeleteResult>(`${projectBase(projectId)}/checking/delete`, input, fetchImpl);
}

/** What checkers did to an item before release. Only its author and originating lane can read this. */
export function getCheckerHistory(
  projectId: string,
  input: { itemKind: CheckerItemKind; itemId: string; scopeId?: string },
  fetchImpl: FetchLike = defaultFetch,
): Promise<CheckerHistory> {
  const query = input.scopeId ? `?scopeId=${encodeURIComponent(input.scopeId)}` : '';
  return getJson<CheckerHistory>(
    `${projectBase(projectId)}/checking/history/${encodeURIComponent(input.itemKind)}/${encodeURIComponent(input.itemId)}${query}`,
    fetchImpl,
  );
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
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  onUpdate?: (batch: ReleaseBatchView) => void;
}

function createAbortError(): Error {
  const err = new Error('Polling aborted');
  err.name = 'AbortError';
  return err;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Polls a release batch until it reaches `completed` or `failed`, `maxAttempts` is exhausted, or `signal` aborts. */
export async function pollReleaseBatch(
  projectId: string,
  batchId: string,
  options: PollBatchOptions = {},
): Promise<ReleaseBatchView> {
  const intervalMs = options.intervalMs ?? 250;
  const maxAttempts = options.maxAttempts ?? 120;
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const sleep = options.sleep ?? defaultSleep;
  const { signal } = options;

  if (signal?.aborted) throw createAbortError();

  let latest = await getReleaseBatchStatus(projectId, batchId, fetchImpl);
  if (signal?.aborted) throw createAbortError();
  options.onUpdate?.(latest);
  let attempts = 1;

  while ((latest.status === 'queued' || latest.status === 'running') && attempts < maxAttempts) {
    await sleep(intervalMs, signal);
    if (signal?.aborted) throw createAbortError();
    latest = await getReleaseBatchStatus(projectId, batchId, fetchImpl);
    if (signal?.aborted) throw createAbortError();
    options.onUpdate?.(latest);
    attempts += 1;
  }
  return latest;
}
