import { threadReplies, type Markup, type MarkupType, type Reply, type StatusChange } from '@nb/markup';
import {
  MAX_BATCH_BYTES,
  MAX_BATCH_SIZE,
  parseOperation,
  PROTOCOL_VERSION,
  type MarkupContent,
  type MarkupGeometry,
  type Operation,
  type StatusDef,
} from '@nb/ops';
import { splitMarkup } from '@nb/sync';
import { ServerClientError } from '../connect/client.ts';
import {
  defaultFetch,
  getOpenInfo,
  responseError,
  type FetchLike,
  type RevisionOpenInfo,
  type RevisionTarget,
} from './documentsApi.ts';
import { readSheetsOfFile, uploadPdf, type SheetReader, type UploadAttempt } from './upload.ts';

/** Custom column key storing the unverified author name from an imported local file. */
export const IMPORTED_AUTHOR_FIELD = 'Imported Author';
/** Custom column key storing the original local markup number (`seq`) for Bluebeam round-trips. */
export const ORIGINAL_ID_FIELD = 'Original ID';
/** Custom column key storing an unmapped local status label when it did not match a project status. */
export const IMPORTED_STATUS_FIELD = 'Imported Status';

const ISSUE_NUMBER_COLUMN_IDS = ['server:issueNumber', 'bluebeam:Issue No', 'Issue No'] as const;
const MAX_ISSUE_TITLE = 200;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FALLBACK_STATUS_ID = 'open';
const DEFAULT_SAFE_BATCH_BYTES = MAX_BATCH_BYTES - 64 * 1024;
const DEFAULT_POLL_MS = 800;
const DEFAULT_READY_TIMEOUT_MS = 120_000;

export type SkippedReason = 'page_out_of_range' | 'invalid_geometry';

export interface SkippedMarkup {
  markupId: string;
  pageIndex: number;
  reason: SkippedReason;
}

export interface PlannedBatch {
  streamId: string;
  kind: 'document' | 'project';
  ops: Operation[];
  /** Markup IDs created or referenced by this batch (used to skip dependent project ops on partial failure). */
  markupIds: string[];
}

export interface LocalImportPlan {
  documentBatches: PlannedBatch[];
  projectBatches: PlannedBatch[];
  skipped: SkippedMarkup[];
  /** Map from original local markup ID to newly generated server markup ID. */
  markupIdMap: Map<string, string>;
  counts: {
    markups: number;
    issues: number;
    replies: number;
    statusEvents: number;
    checked: number;
  };
}

export interface PlanLocalImportOptions {
  /** Override ID generator for deterministic tests. Defaults to `crypto.randomUUID`. */
  newId?: () => string;
  /** Override max ops per batch for tests. Defaults to `MAX_BATCH_SIZE`. */
  maxBatchSize?: number;
  /** Override max serialized bytes per batch for tests. Defaults to `MAX_BATCH_BYTES - 64 KiB`. */
  maxBatchBytes?: number;
}

export interface FailedBatch {
  streamId: string;
  kind: 'document' | 'project';
  batchIndex: number;
  opCount: number;
  code: string;
  message: string;
}

export type LocalImportPhase = 'extracting' | 'uploading' | 'processing' | 'importing' | 'done';

export interface LocalImportProgress {
  phase: LocalImportPhase;
  uploadSentBytes?: number;
  uploadTotalBytes?: number;
  batchesDone?: number;
  batchesTotal?: number;
}

export interface LocalImportResult {
  target: RevisionTarget;
  importedMarkups: number;
  importedIssues: number;
  importedReplies: number;
  importedStatusEvents: number;
  skipped: SkippedMarkup[];
  failedBatches: FailedBatch[];
}

export interface ImportLocalPdfOptions {
  /** Pre-extracted markups (e.g. from an open local `MarkupStore`). When omitted, annotations are extracted from the PDF. */
  markups?: readonly Markup[];
  /** Injectable annotation extractor for tests. Defaults to browser PDF annotation extraction. */
  extractMarkups?: (bytes: ArrayBuffer) => Promise<readonly Markup[]>;
  fetchImpl?: FetchLike;
  uploadAttempt?: UploadAttempt;
  /** Injectable sheet number reader for tests. */
  readSheetSuggestions?: SheetReader;
  onProgress?: (progress: LocalImportProgress) => void;
  pollIntervalMs?: number;
  readyTimeoutMs?: number;
  wait?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  planOptions?: PlanLocalImportOptions;
}

const defaultNewId = (): string => crypto.randomUUID();

/** Strips NUL bytes and replaces lone UTF-16 surrogates so Postgres JSONB and `@nb/ops` accept the string. */
export function sanitizeText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
      } else {
        out += '\ufffd';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function isValidKey(key: string): boolean {
  return key.length >= 1 && key.length <= 200 && !RESERVED_KEYS.has(key);
}

function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeText(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (value === null || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : sanitizeJsonValue(item)));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      const cleanKey = sanitizeText(k);
      if (!isValidKey(cleanKey)) continue;
      out[cleanKey] = sanitizeJsonValue(v);
    }
    return out;
  }
  return null;
}

function sanitizeFields(fields: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fields) return out;
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v !== 'string') continue;
    const cleanKey = sanitizeText(k);
    if (!isValidKey(cleanKey)) continue;
    out[cleanKey] = sanitizeText(v);
  }
  return out;
}

function formatIsoTimestamp(at: number | undefined): string | null {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  try {
    return new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z');
  } catch {
    return null;
  }
}

/** Formats an imported reply body with clearly labeled unverified imported author text. */
export function formatImportedReplyBody(reply: Pick<Reply, 'author' | 'text' | 'createdAt'>): string {
  const author = sanitizeText(reply.author?.trim() ?? '');
  const text = sanitizeText(reply.text ?? '');
  if (!author) return text;
  const prefix = `[Imported — ${author}]`;
  return text ? `${prefix} ${text}` : prefix;
}

/** Formats an imported status transition note preserving unverified author, timestamp, and original status text. */
export function formatImportedStatusNote(entry: {
  state: string;
  author?: string;
  at?: number;
  unmapped?: boolean;
}): string {
  const parts: string[] = [];
  const state = sanitizeText(entry.state.trim());
  const author = sanitizeText(entry.author?.trim() ?? '');
  const ts = formatIsoTimestamp(entry.at);
  if (state) {
    parts.push(entry.unmapped ? `Imported status "${state}" (unmapped)` : `Imported status "${state}"`);
  } else {
    parts.push('Imported status');
  }
  if (author) parts.push(`by ${author}`);
  if (ts) parts.push(`at ${ts}`);
  return parts.join(' ');
}

const CLOSED_SYNONYMS = new Set(['closed', 'accepted', 'completed', 'approved', 'resolved', 'done']);
const VOID_SYNONYMS = new Set(['void', 'cancelled', 'canceled', 'rejected', 'withdrawn']);
const OPEN_SYNONYMS = new Set(['open', 'in progress', 'pending', 'review', 'new', 'active']);

export interface ResolvedStatus {
  def: StatusDef;
  exact: boolean;
  originalLabel: string;
}

/**
 * Maps a local/Bluebeam status ID or display name onto the project's status set.
 * Matches by exact ID, case-insensitive ID, case-insensitive name, then common Bluebeam category synonyms,
 * and falls back cleanly to the project's default open status when unmapped.
 */
export function resolveProjectStatus(
  localStatus: string | undefined | null,
  statuses: readonly StatusDef[],
): ResolvedStatus | null {
  const raw = sanitizeText(localStatus?.trim() ?? '');
  if (!raw || raw.toLowerCase() === 'none') return null;
  if (statuses.length === 0) return null;

  const lower = raw.toLowerCase();
  const byId = statuses.find((s) => s.id === raw) ?? statuses.find((s) => s.id.toLowerCase() === lower);
  if (byId) return { def: byId, exact: true, originalLabel: raw };

  const byName = statuses.find((s) => s.name.trim().toLowerCase() === lower);
  if (byName) return { def: byName, exact: true, originalLabel: raw };

  if (CLOSED_SYNONYMS.has(lower)) {
    const closed = statuses.find((s) => s.category === 'closed');
    if (closed) return { def: closed, exact: false, originalLabel: raw };
  }
  if (VOID_SYNONYMS.has(lower)) {
    const voided = statuses.find((s) => s.category === 'void') ?? statuses.find((s) => s.category === 'closed');
    if (voided) return { def: voided, exact: false, originalLabel: raw };
  }
  if (OPEN_SYNONYMS.has(lower)) {
    const open = statuses.find((s) => s.category === 'open');
    if (open) return { def: open, exact: false, originalLabel: raw };
  }

  const fallback = statuses.find((s) => s.category === 'open') ?? statuses[0]!;
  return { def: fallback, exact: false, originalLabel: raw };
}

function defaultOpenStatus(statuses: readonly StatusDef[]): StatusDef {
  return (
    statuses.find((s) => s.category === 'open') ??
    statuses[0] ?? { id: FALLBACK_STATUS_ID, name: 'Open', category: 'open' }
  );
}

function issueTitleForMarkup(markup: Markup): string {
  const raw = (markup.subject || markup.comment || markup.text || '').trim();
  return sanitizeText(raw).slice(0, MAX_ISSUE_TITLE);
}

/** Reserve bytes per op for `batchId` + `batchSize` added during batch finalization. */
const BATCH_ENVELOPE_OVERHEAD_BYTES = 80;

function measureOpBytes(op: Operation): number {
  return new TextEncoder().encode(JSON.stringify(op)).byteLength + BATCH_ENVELOPE_OVERHEAD_BYTES;
}

interface OpUnit {
  ops: Operation[];
  markupId: string;
}

/**
 * Packs atomic operation units into batches respecting both `maxBatchSize` and `maxBatchBytes`.
 * Each unit (e.g. `[markup.create, placement.create]`) stays intact in a single batch unless
 * the unit itself exceeds `maxBatchSize` (e.g. an issue with >1000 replies), in which case it
 * is chunked sequentially after its leading create op.
 */
function packBatches(
  streamId: string,
  kind: 'document' | 'project',
  units: readonly OpUnit[],
  maxBatchSize: number,
  maxBatchBytes: number,
  newId: () => string,
): PlannedBatch[] {
  const batches: PlannedBatch[] = [];
  let currentOps: Operation[] = [];
  let currentMarkupIds = new Set<string>();
  let currentBytes = 2; // JSON array brackets `[]`

  const flush = () => {
    if (currentOps.length === 0) return;
    const finalized: Operation[] =
      currentOps.length === 1
        ? [currentOps[0]!]
        : (() => {
            const batchId = newId();
            const batchSize = currentOps.length;
            return currentOps.map((op) => ({ ...op, batchId, batchSize }));
          })();
    batches.push({
      streamId,
      kind,
      ops: finalized,
      markupIds: [...currentMarkupIds],
    });
    currentOps = [];
    currentMarkupIds = new Set<string>();
    currentBytes = 2;
  };

  for (const unit of units) {
    if (unit.ops.length === 0) continue;
    const unitSizes = unit.ops.map(measureOpBytes);
    const unitTotalBytes = unitSizes.reduce((acc, n) => acc + n + 1, 0);

    // If the whole unit fits within a single batch, keep it atomic.
    if (unit.ops.length <= maxBatchSize && unitTotalBytes + 2 <= maxBatchBytes) {
      if (
        currentOps.length > 0 &&
        (currentOps.length + unit.ops.length > maxBatchSize || currentBytes + unitTotalBytes > maxBatchBytes)
      ) {
        flush();
      }
      currentOps.push(...unit.ops);
      currentMarkupIds.add(unit.markupId);
      currentBytes += unitTotalBytes;
      continue;
    }

    // Extreme unit larger than one batch (e.g. > MAX_BATCH_SIZE replies on a single issue):
    // flush current batch, then chunk this unit sequentially in dependency order.
    flush();
    for (let i = 0; i < unit.ops.length; i++) {
      const op = unit.ops[i]!;
      const opBytes = unitSizes[i]! + 1;
      if (currentOps.length > 0 && (currentOps.length + 1 > maxBatchSize || currentBytes + opBytes > maxBatchBytes)) {
        flush();
      }
      currentOps.push(op);
      currentMarkupIds.add(unit.markupId);
      currentBytes += opBytes;
    }
    flush();
  }

  flush();
  return batches;
}

/**
 * Pure conversion from local `Markup[]` (extracted from a PDF or open local store) into batched
 * `@nb/ops` operations targeting revision 1's document stream and project stream.
 */
export function planLocalImport(
  markups: readonly Markup[],
  openInfo: Pick<
    RevisionOpenInfo,
    'pages' | 'revision' | 'streamId' | 'projectStreamId' | 'scopeId' | 'statuses'
  > & { rules?: RevisionOpenInfo['rules'] },
  options: PlanLocalImportOptions = {},
): LocalImportPlan {
  const newId = options.newId ?? defaultNewId;
  const maxBatchSize = Math.max(2, Math.min(options.maxBatchSize ?? MAX_BATCH_SIZE, MAX_BATCH_SIZE));
  const maxBatchBytes = Math.max(4096, Math.min(options.maxBatchBytes ?? DEFAULT_SAFE_BATCH_BYTES, MAX_BATCH_BYTES));

  const documentUnits: OpUnit[] = [];
  const projectUnits: OpUnit[] = [];
  const skipped: SkippedMarkup[] = [];
  const markupIdMap = new Map<string, string>();

  const defaultStatus = defaultOpenStatus(openInfo.statuses);
  const canChangeStatus = openInfo.rules?.changeStatus !== false;
  const canClose = openInfo.rules?.close !== 'none';
  const canTick = openInfo.rules?.tick !== false;

  let importedMarkups = 0;
  let importedIssues = 0;
  let importedReplies = 0;
  let importedStatusEvents = 0;
  let importedChecked = 0;

  for (const markup of markups) {
    if (!Number.isInteger(markup.pageIndex) || markup.pageIndex < 0 || markup.pageIndex >= openInfo.pages.length) {
      skipped.push({ markupId: markup.id, pageIndex: markup.pageIndex, reason: 'page_out_of_range' });
      continue;
    }
    if (!Array.isArray(markup.points)) {
      skipped.push({ markupId: markup.id, pageIndex: markup.pageIndex, reason: 'invalid_geometry' });
      continue;
    }

    const pageId = openInfo.pages[markup.pageIndex]!;
    const serverMarkupId = newId();
    const placementId = newId();

    const { content: rawContent, geometry: rawGeometry } = splitMarkup(markup);
    const content = sanitizeJsonValue(rawContent) as Record<string, unknown>;
    const geometry = sanitizeJsonValue(rawGeometry) as Record<string, unknown>;
    // Drop `null` optional geometry keys (`placement.create` schema rejects null for optional fields).
    for (const [k, v] of Object.entries(geometry)) {
      if (k !== 'points' && (v === null || v === undefined)) {
        delete geometry[k];
      }
    }

    // Ensure required style fields are present and valid for `@nb/ops` schema.
    const rawStyle = (content.style && typeof content.style === 'object' ? content.style : {}) as Record<string, unknown>;
    content.style = {
      ...rawStyle,
      stroke: typeof rawStyle.stroke === 'string' ? rawStyle.stroke : '#dc2626',
      fill: rawStyle.fill === null || typeof rawStyle.fill === 'string' ? rawStyle.fill : null,
      width: typeof rawStyle.width === 'number' && Number.isFinite(rawStyle.width) ? rawStyle.width : 1,
      opacity: typeof rawStyle.opacity === 'number' && Number.isFinite(rawStyle.opacity) ? rawStyle.opacity : 1,
    };

    // Preserve unverified imported author and original local ID (`seq`) in custom fields.
    const fields = sanitizeFields(markup.fields);
    const importedAuthor = sanitizeText(markup.author?.trim() ?? '');
    if (importedAuthor && !fields[IMPORTED_AUTHOR_FIELD]) {
      fields[IMPORTED_AUTHOR_FIELD] = importedAuthor;
    }
    if (markup.seq !== undefined && markup.seq !== null) {
      fields[ORIGINAL_ID_FIELD] = String(markup.seq);
    } else if (!fields[ORIGINAL_ID_FIELD]) {
      const inheritedId = ISSUE_NUMBER_COLUMN_IDS.map((key) => fields[key]).find((v) => v && v.trim());
      if (inheritedId) fields[ORIGINAL_ID_FIELD] = inheritedId.trim();
    }

    // Check whether this markup carries status/history/replies/tick -> needs an issue.
    const replies = markup.replies ?? [];
    const statusHistory: StatusChange[] = markup.statusHistory?.length
      ? [...markup.statusHistory].sort((a, b) => a.at - b.at)
      : [];
    const resolvedFinalStatus = resolveProjectStatus(markup.status, openInfo.statuses);
    const needsIssue =
      replies.length > 0 ||
      statusHistory.length > 0 ||
      resolvedFinalStatus !== null ||
      markup.checked === true;

    const statusBlocked = (resolved: ResolvedStatus | null): boolean =>
      !!resolved && (!canChangeStatus || (resolved.def.category === 'closed' && !canClose));

    // Record unmapped or permission-blocked status label on the markup so nothing is lost.
    if (resolvedFinalStatus && (!resolvedFinalStatus.exact || statusBlocked(resolvedFinalStatus)) && !fields[IMPORTED_STATUS_FIELD]) {
      fields[IMPORTED_STATUS_FIELD] = resolvedFinalStatus.originalLabel;
    } else if (!fields[IMPORTED_STATUS_FIELD]) {
      for (const entry of statusHistory) {
        const resolved = resolveProjectStatus(entry.state, openInfo.statuses);
        if (statusBlocked(resolved)) {
          fields[IMPORTED_STATUS_FIELD] = resolved!.originalLabel;
          break;
        }
      }
    }
    if (Object.keys(fields).length > 0) {
      content.fields = fields;
    } else {
      delete content.fields;
    }

    const clientTime = Number.isFinite(markup.createdAt) ? markup.createdAt : undefined;
    const markupOp: Operation = {
      opId: newId(),
      schemaVersion: PROTOCOL_VERSION,
      streamId: openInfo.streamId,
      type: 'markup.create',
      entityId: serverMarkupId,
      ...(clientTime !== undefined ? { clientTime } : {}),
      payload: {
        scopeId: openInfo.scopeId,
        type: markup.type as MarkupType,
        content: content as unknown as MarkupContent,
      },
    };
    const placementOp: Operation = {
      opId: newId(),
      schemaVersion: PROTOCOL_VERSION,
      streamId: openInfo.streamId,
      type: 'placement.create',
      entityId: placementId,
      ...(clientTime !== undefined ? { clientTime } : {}),
      payload: {
        markupId: serverMarkupId,
        revisionId: openInfo.revision.id,
        pageId,
        geometry: geometry as unknown as MarkupGeometry,
        method: 'original',
        confidence: null,
        state: 'confirmed',
      },
    };

    // Validate both ops before adding them so a single malformed markup can never poison a batch.
    if (!parseOperation(markupOp).ok || !parseOperation(placementOp).ok) {
      skipped.push({ markupId: markup.id, pageIndex: markup.pageIndex, reason: 'invalid_geometry' });
      continue;
    }

    markupIdMap.set(markup.id, serverMarkupId);
    documentUnits.push({ ops: [markupOp, placementOp], markupId: serverMarkupId });
    importedMarkups += 1;

    if (!needsIssue) continue;

    const issueOps: Operation[] = [];
    const issueId = newId();
    const issueCreateOpId = newId();
    let currentStatus = defaultStatus.id;

    issueOps.push({
      opId: issueCreateOpId,
      schemaVersion: PROTOCOL_VERSION,
      streamId: openInfo.projectStreamId,
      type: 'issue.create',
      entityId: issueId,
      ...(clientTime !== undefined ? { clientTime } : {}),
      payload: {
        scopeId: openInfo.scopeId,
        title: issueTitleForMarkup(markup),
        status: currentStatus,
        markupIds: [serverMarkupId],
      },
    });
    importedIssues += 1;

    // Replies in thread + chronological order, preserving `inReplyTo` and unverified imported author.
    if (replies.length > 0) {
      const orderedReplies = threadReplies(replies);
      const replyIdMap = new Map<string, string>();
      for (const { reply } of orderedReplies) {
        const responseId = newId();
        const mappedParent =
          reply.parentId && reply.parentId !== reply.id ? (replyIdMap.get(reply.parentId) ?? null) : null;
        replyIdMap.set(reply.id, responseId);
        const replyTime = Number.isFinite(reply.createdAt) ? reply.createdAt : undefined;
        issueOps.push({
          opId: newId(),
          schemaVersion: PROTOCOL_VERSION,
          streamId: openInfo.projectStreamId,
          type: 'response.create',
          entityId: responseId,
          ...(replyTime !== undefined ? { clientTime: replyTime } : {}),
          payload: {
            parent: { kind: 'issue', id: issueId },
            inReplyTo: mappedParent,
            kind: 'reply',
            body: formatImportedReplyBody(reply),
          },
        });
        importedReplies += 1;
      }
    }

    // Status history entries as `status.transition` ops with clear "Imported ..." notes.
    for (const entry of statusHistory) {
      const resolved = resolveProjectStatus(entry.state, openInfo.statuses);
      if (!resolved || resolved.def.id === currentStatus || statusBlocked(resolved)) continue;
      const entryTime = Number.isFinite(entry.at) ? entry.at : undefined;
      issueOps.push({
        opId: newId(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: openInfo.projectStreamId,
        type: 'status.transition',
        entityId: newId(),
        ...(entryTime !== undefined ? { clientTime: entryTime } : {}),
        payload: {
          issueId,
          from: currentStatus,
          to: resolved.def.id,
          note: formatImportedStatusNote({
            state: resolved.originalLabel,
            author: entry.author,
            at: entry.at,
            unmapped: !resolved.exact,
          }),
          ...(resolved.def.category === 'closed' ? { revisionSeenId: openInfo.revision.id } : {}),
        },
      });
      currentStatus = resolved.def.id;
      importedStatusEvents += 1;
    }

    // If final markup status differs from current status after replaying history, emit final transition.
    if (resolvedFinalStatus && resolvedFinalStatus.def.id !== currentStatus && !statusBlocked(resolvedFinalStatus)) {
      const finalTime = Number.isFinite(markup.modifiedAt) ? markup.modifiedAt : clientTime;
      issueOps.push({
        opId: newId(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: openInfo.projectStreamId,
        type: 'status.transition',
        entityId: newId(),
        ...(finalTime !== undefined ? { clientTime: finalTime } : {}),
        payload: {
          issueId,
          from: currentStatus,
          to: resolvedFinalStatus.def.id,
          note: formatImportedStatusNote({
            state: resolvedFinalStatus.originalLabel,
            author: markup.author,
            at: finalTime,
            unmapped: !resolvedFinalStatus.exact,
          }),
          ...(resolvedFinalStatus.def.category === 'closed' ? { revisionSeenId: openInfo.revision.id } : {}),
        },
      });
      currentStatus = resolvedFinalStatus.def.id;
      importedStatusEvents += 1;
    }

    // Tick / checkmark -> `issue.patch` based on the `issue.create` op (only when importer may tick).
    if (markup.checked === true && canTick) {
      issueOps.push({
        opId: newId(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: openInfo.projectStreamId,
        type: 'issue.patch',
        entityId: issueId,
        basedOn: { checked: issueCreateOpId },
        payload: { checked: true },
      });
      importedChecked += 1;
    }

    projectUnits.push({ ops: issueOps, markupId: serverMarkupId });
  }

  return {
    documentBatches: packBatches(openInfo.streamId, 'document', documentUnits, maxBatchSize, maxBatchBytes, newId),
    projectBatches: packBatches(openInfo.projectStreamId, 'project', projectUnits, maxBatchSize, maxBatchBytes, newId),
    skipped,
    markupIdMap,
    counts: {
      markups: importedMarkups,
      issues: importedIssues,
      replies: importedReplies,
      statusEvents: importedStatusEvents,
      checked: importedChecked,
    },
  };
}

/** Submits a single batch of operations to `POST /api/projects/:projectId/streams/:streamId/ops`. */
export async function submitStreamOpsBatch(
  projectId: string,
  streamId: string,
  ops: readonly Operation[],
  fetchImpl: FetchLike = defaultFetch,
): Promise<{ ok: true; count: number } | { ok: false; code: string; message: string }> {
  const path = `/api/projects/${encodeURIComponent(projectId)}/streams/${encodeURIComponent(streamId)}/ops`;
  const res = await fetchImpl(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ ops }),
  });
  if (res.ok) {
    return { ok: true, count: ops.length };
  }
  let code = `http_${res.status}`;
  let message = `Request failed (${res.status})`;
  try {
    const body = (await res.json()) as { error?: unknown; rejection?: { code?: unknown; message?: unknown } };
    if (typeof body.error === 'string' && body.error) code = body.error;
    if (typeof body.rejection?.message === 'string' && body.rejection.message) {
      message = body.rejection.message;
    } else if (typeof body.rejection?.code === 'string' && body.rejection.code) {
      message = body.rejection.code;
    }
  } catch {
    // Non-JSON error body.
  }
  return { ok: false, code, message };
}

/** Abort-aware sleep helper. */
function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Polls `/open` until revision 1 has finished server-side PDF processing. */
async function waitForRevisionReady(
  target: RevisionTarget,
  fetchImpl: FetchLike,
  pollIntervalMs: number,
  readyTimeoutMs: number,
  wait: (ms: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<RevisionOpenInfo> {
  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    const res = await fetchImpl(
      `/api/projects/${encodeURIComponent(target.projectId)}/documents/${encodeURIComponent(target.documentId)}/revisions/${encodeURIComponent(target.revisionId)}/open`,
      { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' }, signal },
    );
    if (res.ok) {
      return (await res.json()) as RevisionOpenInfo;
    }
    if (res.status === 409) {
      let processingStatus: string | undefined;
      try {
        const body = (await res.json()) as { error?: unknown; processingStatus?: unknown };
        if (typeof body.processingStatus === 'string') processingStatus = body.processingStatus;
      } catch {
        // Ignore parse failure.
      }
      if (processingStatus === 'failed') {
        throw new ServerClientError(409, 'revision_processing_failed');
      }
      if (Date.now() >= deadline) {
        throw new ServerClientError(504, 'revision_processing_timeout');
      }
      await wait(pollIntervalMs);
      continue;
    }
    throw await responseError(res);
  }
}

async function defaultExtractMarkups(bytes: ArrayBuffer): Promise<readonly Markup[]> {
  const { readPdfAnnotations } = await import('../sheets/indexer.ts');
  const stubStore = { allSheets: () => ({}) } as unknown as Parameters<typeof readPdfAnnotations>[1];
  const found = await readPdfAnnotations(bytes, stubStore);
  return found.markups;
}

/**
 * End-to-end local PDF import into a server project:
 * 1. Extracts embedded Bluebeam/PDF annotations (unless `options.markups` is provided).
 * 2. Uploads the PDF as a new document (revision 1).
 * 3. Waits for the server to finish reading the PDF's pages.
 * 4. Converts markups, replies, statuses, status history, and checkmarks into batched ops and submits them.
 */
export async function importLocalPdfToProject(
  projectId: string,
  file: Blob & { name: string },
  options: ImportLocalPdfOptions = {},
): Promise<LocalImportResult> {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const signal = options.signal;
  const wait = options.wait ?? ((ms: number) => waitWithSignal(ms, signal));
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;

  signal?.throwIfAborted();

  // 1. Extract markups before upload if not already provided from an open local store.
  let sourceMarkups: readonly Markup[];
  if (options.markups) {
    sourceMarkups = options.markups;
  } else {
    options.onProgress?.({ phase: 'extracting' });
    const extractor = options.extractMarkups ?? defaultExtractMarkups;
    const bytes = await file.arrayBuffer();
    sourceMarkups = await extractor(bytes);
  }
  signal?.throwIfAborted();

  // 2. Upload the PDF as revision 1.
  options.onProgress?.({ phase: 'uploading', uploadSentBytes: 0, uploadTotalBytes: file.size });
  const uploaded = await uploadPdf(projectId, file, {
    fetchImpl,
    attempt: options.uploadAttempt,
    readSheetSuggestions: options.readSheetSuggestions ?? readSheetsOfFile,
    signal,
    onProgress: (sent, total) => {
      options.onProgress?.({ phase: 'uploading', uploadSentBytes: sent, uploadTotalBytes: total });
    },
  });
  signal?.throwIfAborted();
  const target: RevisionTarget = {
    projectId,
    documentId: uploaded.documentId,
    revisionId: uploaded.revisionId,
  };

  // 3. Wait for server-side PDF page extraction to finish so we have authoritative pageIds.
  options.onProgress?.({ phase: 'processing' });
  const openInfo = await waitForRevisionReady(target, fetchImpl, pollIntervalMs, readyTimeoutMs, wait, signal);
  signal?.throwIfAborted();

  // 4. Plan batches.
  const plan = planLocalImport(sourceMarkups, openInfo, options.planOptions);
  const batchesTotal = plan.documentBatches.length + plan.projectBatches.length;
  let batchesDone = 0;
  options.onProgress?.({ phase: 'importing', batchesDone, batchesTotal });

  const failedBatches: FailedBatch[] = [];
  const acceptedMarkupIds = new Set<string>();
  let importedMarkups = 0;
  let importedIssues = 0;
  let importedReplies = 0;
  let importedStatusEvents = 0;

  // 5a. Submit document-stream batches first (markups + placements).
  for (let i = 0; i < plan.documentBatches.length; i++) {
    signal?.throwIfAborted();
    const batch = plan.documentBatches[i]!;
    const res = await submitStreamOpsBatch(projectId, batch.streamId, batch.ops, fetchImpl);
    batchesDone += 1;
    options.onProgress?.({ phase: 'importing', batchesDone, batchesTotal });
    if (res.ok) {
      for (const id of batch.markupIds) acceptedMarkupIds.add(id);
      importedMarkups += batch.ops.filter((op) => op.type === 'markup.create').length;
    } else {
      failedBatches.push({
        streamId: batch.streamId,
        kind: batch.kind,
        batchIndex: i,
        opCount: batch.ops.length,
        code: res.code,
        message: res.message,
      });
    }
  }

  // 5b. Submit project-stream batches (issues + replies + status transitions + ticks),
  // skipping any batch whose referenced markups failed to create on the document stream.
  for (let i = 0; i < plan.projectBatches.length; i++) {
    signal?.throwIfAborted();
    const batch = plan.projectBatches[i]!;
    const missingMarkup = batch.markupIds.some((id) => !acceptedMarkupIds.has(id));
    if (missingMarkup) {
      batchesDone += 1;
      options.onProgress?.({ phase: 'importing', batchesDone, batchesTotal });
      failedBatches.push({
        streamId: batch.streamId,
        kind: batch.kind,
        batchIndex: i,
        opCount: batch.ops.length,
        code: 'skipped_failed_markup',
        message: 'Skipped because one or more markups in this batch failed to import',
      });
      continue;
    }
    const res = await submitStreamOpsBatch(projectId, batch.streamId, batch.ops, fetchImpl);
    batchesDone += 1;
    options.onProgress?.({ phase: 'importing', batchesDone, batchesTotal });
    if (res.ok) {
      importedIssues += batch.ops.filter((op) => op.type === 'issue.create').length;
      importedReplies += batch.ops.filter((op) => op.type === 'response.create').length;
      importedStatusEvents += batch.ops.filter((op) => op.type === 'status.transition').length;
    } else {
      failedBatches.push({
        streamId: batch.streamId,
        kind: batch.kind,
        batchIndex: i,
        opCount: batch.ops.length,
        code: res.code,
        message: res.message,
      });
    }
  }

  options.onProgress?.({ phase: 'done', batchesDone, batchesTotal });
  return {
    target,
    importedMarkups,
    importedIssues,
    importedReplies,
    importedStatusEvents,
    skipped: plan.skipped,
    failedBatches,
  };
}

export interface OpenLocalDocument {
  id: string;
  name: string;
  markupCount: number;
  readPdf: () => Promise<Blob & { name: string }>;
  readMarkups: () => readonly Markup[];
}

export { getOpenInfo };
