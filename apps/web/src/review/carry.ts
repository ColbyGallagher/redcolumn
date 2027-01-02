import type { CommentGeometry, PlacementSuggestion, Point } from '@nb/align';
import { ServerClientError } from '../connect/client.ts';
import { PROTOCOL_VERSION, type MarkupGeometry, type Operation, type PlacementMethod, type PlacementState, type PlacementUnfoundReason } from '@nb/ops';
import { getJson, responseError, revisionPath, type FetchLike, type RevisionTarget } from './documentsApi.ts';

/**
 * The open comments of earlier revisions on a newer one: what the server lists, how the list is
 * grouped, and the operations that place them. Pure apart from the two calls at the end.
 */

/** As `services/server/src/carry.ts` sends it. */
export interface CarryItem {
  markupId: string;
  markupType: string;
  title: string;
  issueId: string | null;
  issueNumber: number | null;
  source: { revisionId: string; revisionLabel: string; pageId: string; pageIndex: number; sheetNumber: string | null; geometry: MarkupGeometry };
  targetPageId: string | null;
  blocked: 'sheet_match_unconfirmed' | 'sheet_not_in_revision' | 'no_sheet' | null;
  placement: {
    id: string;
    pageId: string;
    pageIndex: number;
    method: PlacementMethod;
    confidence: number | null;
    state: PlacementState;
    reason: PlacementUnfoundReason | null;
    geometry: MarkupGeometry;
    geometryVersion: number;
    stateVersion: number;
    /** Whether a release has already taken it to another lane. */
    sentAcross?: boolean;
    /** Sent, in a project that lets nothing sent be changed: it cannot be moved or rejected. */
    held?: boolean;
  } | null;
  canPlace: boolean;
}

export interface CarryPage {
  id: string;
  pageIndex: number;
  sheetNumber: string | null;
  width: number;
  height: number;
}

export interface CarryList {
  revisionId: string;
  streamId: string;
  pages: CarryPage[];
  items: CarryItem[];
  /** Sent only when whoever runs the server turned AI placement on. */
  aiPlacement?: boolean;
}

/** Suggestions below this are not made: the comment is listed as not placed instead. */
export const MIN_SUGGESTION_CONFIDENCE = 0.5;
/** A suggestion below this is marked to be checked closely. */
export const LIKELY_CONFIDENCE = 0.75;

const SCALED_TYPES = new Set(['length', 'polylength', 'area', 'perimeter', 'diameter', 'radius', 'arcLength', 'volume', 'dimension']);

/** Whether a markup's value depends on the page's scale, which carrying its position does not check. */
export const needsScaleCheck = (markupType: string): boolean => SCALED_TYPES.has(markupType);

export interface CarryGroups {
  /** Positions nobody has confirmed. */
  suggested: CarryItem[];
  /** No position: not looked for yet, no page to look on, or looked for and not found. */
  unplaced: CarryItem[];
  confirmed: CarryItem[];
}

/** Every item lands in exactly one group. */
export function groupCarryItems(items: readonly CarryItem[]): CarryGroups {
  const groups: CarryGroups = { suggested: [], unplaced: [], confirmed: [] };
  for (const item of items) {
    const state = item.placement?.state;
    groups[state === 'confirmed' ? 'confirmed' : state === 'suggested' ? 'suggested' : 'unplaced'].push(item);
  }
  return groups;
}

export type UnplacedWhy = NonNullable<CarryItem['blocked']> | PlacementUnfoundReason | 'not_looked_for';

/** Why an item in the unplaced group has no position. */
export function unplacedWhy(item: CarryItem): UnplacedWhy {
  if (item.placement?.state === 'not_found') return item.placement.reason ?? 'content-changed';
  return item.blocked ?? 'not_looked_for';
}

/** One old page and one new page to line up, with the comments to carry between them. */
export interface AlignmentJob {
  sourceRevisionId: string;
  sourcePageIndex: number;
  targetPageId: string;
  targetPageIndex: number;
  items: CarryItem[];
}

/** What there is to look for: comments with a page here, no placement yet, that this person may place. */
export function alignmentJobs(list: CarryList): AlignmentJob[] {
  const jobs = new Map<string, AlignmentJob>();
  for (const item of list.items) {
    const page = item.targetPageId ? list.pages.find((p) => p.id === item.targetPageId) : undefined;
    if (item.placement || !item.canPlace || !page) continue;
    const key = `${item.source.revisionId}:${item.source.pageIndex}:${page.id}`;
    const job = jobs.get(key) ?? {
      sourceRevisionId: item.source.revisionId,
      sourcePageIndex: item.source.pageIndex,
      targetPageId: page.id,
      targetPageIndex: page.pageIndex,
      items: [],
    };
    job.items.push(item);
    jobs.set(key, job);
  }
  return [...jobs.values()];
}

export const commentGeometry = (geometry: MarkupGeometry): CommentGeometry => ({
  points: geometry.points as readonly Point[],
  ...(geometry.holes ? { holes: geometry.holes as readonly (readonly Point[])[] } : {}),
  ...(geometry.rotation !== undefined ? { rotation: geometry.rotation } : {}),
});

/** The source shape moved to where `mapped` says. Arc bulges do not change with position or size. */
function reshaped(source: MarkupGeometry, mapped: CommentGeometry): MarkupGeometry {
  return {
    ...source,
    points: mapped.points.map(([x, y]) => [x, y]),
    ...(mapped.holes ? { holes: mapped.holes.map((ring) => ring.map(([x, y]) => [x, y])) } : {}),
    ...(mapped.rotation !== undefined ? { rotation: mapped.rotation } : {}),
  } as MarkupGeometry;
}

/**
 * An elliptical arc turned with the page. A shape with no `rotation` of its own is turned by moving
 * its points, which leaves its ellipse upright, so the turn has to go into the angles the arc starts
 * and ends at. Those run counter-clockwise; the turn, read from the points, runs clockwise.
 */
function turnedArc(source: MarkupGeometry, moved: MarkupGeometry): MarkupGeometry {
  const arc = source.arcAngles as readonly [number, number] | undefined;
  if (!arc || source.rotation !== undefined) return moved;
  const heading = (geometry: MarkupGeometry) => {
    const [a, b] = geometry.points as readonly Point[];
    return a && b ? (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI : 0;
  };
  const turned = heading(moved) - heading(source);
  // Within (-180, 180], without the noise of the arithmetic.
  const turn = Math.round((turned - 360 * Math.ceil((turned - 180) / 360)) * 1000) / 1000;
  return turn ? ({ ...moved, arcAngles: [arc[0] - turn, arc[1] - turn] } as MarkupGeometry) : moved;
}

interface OpContext {
  streamId: string;
  revisionId: string;
  newId?: () => string;
}

const uuid = () => crypto.randomUUID();

function envelope(ctx: OpContext, type: Operation['type'], entityId: string, payload: unknown, extra: Partial<Operation> = {}): Operation {
  return {
    opId: (ctx.newId ?? uuid)(),
    schemaVersion: PROTOCOL_VERSION,
    streamId: ctx.streamId,
    type,
    entityId,
    payload,
    ...extra,
  } as Operation;
}

/**
 * Records what alignment found for a comment: a suggested position, or that there is none and why.
 * Never a confirmed one, and never a guessed shape.
 */
export function suggestionOp(ctx: OpContext, item: CarryItem, pageId: string, result: PlacementSuggestion): Operation {
  const placementId = (ctx.newId ?? uuid)();
  const base = { markupId: item.markupId, revisionId: ctx.revisionId, pageId, method: 'aligned' as const };
  const confidence = Math.max(0, Math.min(1, result.confidence));
  return envelope(
    ctx,
    'placement.create',
    placementId,
    result.kind === 'suggested'
      ? { ...base, geometry: turnedArc(item.source.geometry, reshaped(item.source.geometry, result.geometry)), confidence, state: 'suggested' }
      : { ...base, geometry: { points: [] }, confidence, state: 'not_found', reason: result.reason },
  );
}

/**
 * The comments the server's AI service can be asked about: lining up the sheets did not find them,
 * and this person may place them. None when the server has no such service.
 */
export function aiCandidates(list: CarryList): CarryItem[] {
  if (!list.aiPlacement) return [];
  return list.items.filter(
    (item) =>
      item.canPlace &&
      item.placement?.state === 'not_found' &&
      item.placement.method === 'aligned' &&
      item.placement.reason !== 'empty-geometry' &&
      item.placement.pageId === item.targetPageId,
  );
}

/**
 * The order to ask in: comments not asked about yet, then those already asked, longest ago first.
 * So however often the server says to wait, every comment is reached.
 */
export function aiAskOrder(candidates: readonly CarryItem[], asked: ReadonlySet<string>): CarryItem[] {
  const byId = new Map(candidates.map((item) => [item.markupId, item]));
  return [...candidates.filter((item) => !asked.has(item.markupId)), ...[...asked].flatMap((id) => byId.get(id) ?? [])];
}

/** The most bytes of one picture the server takes, as `services/server/src/aiPlacementRoute.ts` says. */
export const AI_MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/**
 * A picture the server will take: drawn `side` pixels along its long edge, or half that, or a
 * quarter, whichever is the first that is small enough.
 */
export async function pictureWithinLimit(side: number, draw: (side: number) => Promise<Uint8Array>, maxBytes = AI_MAX_IMAGE_BYTES): Promise<Uint8Array> {
  for (const divisor of [1, 2, 4]) {
    const bytes = await draw(side / divisor);
    if (bytes.length <= maxBytes) return bytes;
  }
  throw new Error('The picture of this page is too large to send');
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The part of the old page the AI is shown: the comment with at least an inch of drawing around it. */
export function aiRegion(geometry: MarkupGeometry, page: { width: number; height: number }): Box {
  const points = geometry.points as readonly Point[];
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const margin = Math.max(72, Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const within = (value: number, max: number) => Math.max(0, Math.min(max, value));
  // A comment can hang off its page, so both edges are held on it.
  const x = Math.min(within(Math.min(...xs) - margin, page.width), page.width - 1);
  const y = Math.min(within(Math.min(...ys) - margin, page.height), page.height - 1);
  return {
    x,
    y,
    width: Math.max(1, within(Math.max(...xs) + margin, page.width) - x),
    height: Math.max(1, within(Math.max(...ys) + margin, page.height) - y),
  };
}

/** As `services/server/src/aiPlacement.ts` answers. */
export type AiNoPosition = 'no-match' | 'low-confidence' | 'invalid-answer' | 'timeout' | 'unavailable';
export type AiOutcome = { kind: 'suggested'; geometry: CommentGeometry; confidence: number } | { kind: 'none'; reason: AiNoPosition };

/** Records the AI's position for a comment alignment did not find: a suggestion, never a confirmed one. */
export function aiSuggestionOp(ctx: OpContext, item: CarryItem, found: Extract<AiOutcome, { kind: 'suggested' }>): Operation {
  const placement = item.placement!;
  return envelope(
    ctx,
    'placement.patch',
    placement.id,
    {
      geometry: turnedArc(item.source.geometry, reshaped(item.source.geometry, found.geometry)),
      placed: { method: 'ai', confidence: found.confidence, state: 'suggested' },
    },
    { basedOn: { geometry: placement.geometryVersion, state: placement.stateVersion } },
  );
}

/** Confirms a suggested position as it stands. */
export function confirmOp(ctx: OpContext, item: CarryItem): Operation {
  const placement = item.placement!;
  return envelope(ctx, 'placement.patch', placement.id, { placed: { state: 'confirmed' } }, { basedOn: { state: placement.stateVersion } });
}

/**
 * Whether this person can say a position on this revision is wrong: one carried here, whether
 * still suggested or already confirmed.
 */
export const mayMarkNotHere = (item: CarryItem): boolean =>
  item.canPlace && !!item.placement && item.placement.state !== 'not_found' && item.placement.method !== 'original';

/**
 * Whether another side still has the position a person can reject or replace here. Rejecting it, or
 * deleting it, changes nothing on that side: nothing takes back what was released.
 */
export const otherSideKeepsPosition = (item: CarryItem): boolean => item.canPlace && !!item.placement?.sentAcross;

/** Rejects a position: the comment goes back to the list of those not placed, saying a person put it there. */
export function notHereOp(ctx: OpContext, item: CarryItem): Operation {
  const placement = item.placement!;
  return envelope(
    ctx,
    'placement.patch',
    placement.id,
    { geometry: { points: [] }, placed: { method: 'manual', confidence: null, state: 'not_found', reason: 'marked-not-here' } },
    { basedOn: { geometry: placement.geometryVersion, state: placement.stateVersion } },
  );
}

/** The source shape with the middle of its bounds at the middle of `page`. */
export function centredOn(geometry: MarkupGeometry, page: Pick<CarryPage, 'width' | 'height'>): MarkupGeometry {
  const points = geometry.points as readonly Point[];
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const dx = page.width / 2 - (Math.min(...xs) + Math.max(...xs)) / 2;
  const dy = page.height / 2 - (Math.min(...ys) + Math.max(...ys)) / 2;
  const move = ([x, y]: Point): Point => [x + dx, y + dy];
  const holes = geometry.holes as readonly (readonly Point[])[] | undefined;
  return reshaped(geometry, { points: points.map(move), ...(holes ? { holes: holes.map((ring) => ring.map(move)) } : {}) });
}

/**
 * Puts a comment in the middle of a page for a person to drag where it belongs. It stays marked as
 * unchecked until they move it or confirm it. One operation, or two sent together when a record of
 * not finding it is on another page.
 */
export function placeByHandOps(ctx: OpContext, item: CarryItem, page: CarryPage): Operation[] {
  const geometry = centredOn(item.source.geometry, page);
  const placed = { method: 'manual' as const, confidence: null, state: 'suggested' as const };
  const existing = item.placement;
  const create = (extra: Partial<Operation> = {}) =>
    envelope(ctx, 'placement.create', (ctx.newId ?? uuid)(), { markupId: item.markupId, revisionId: ctx.revisionId, pageId: page.id, geometry, ...placed }, extra);
  if (!existing) return [create()];
  if (existing.pageId === page.id) {
    return [
      envelope(ctx, 'placement.patch', existing.id, { geometry, placed }, { basedOn: { geometry: existing.geometryVersion, state: existing.stateVersion } }),
    ];
  }
  const batch = { batchId: (ctx.newId ?? uuid)(), batchSize: 2 };
  return [envelope(ctx, 'placement.delete', existing.id, {}, batch), create(batch)];
}

/** The server's refusal when the comment already has a position on the revision: someone else placed it meanwhile. */
export const isAlreadyPlaced = (error: unknown): boolean => error instanceof ServerClientError && error.code === 'conflict';

/** Asks the server to ask its AI service about one comment, with pictures of the two pages. */
export async function askAiPlacement(
  target: RevisionTarget,
  markupId: string,
  body: { oldRegion: Box; oldImage: string; newImage: string },
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<AiOutcome> {
  const res = await fetchImpl(`${revisionPath(target)}/carry/${encodeURIComponent(markupId)}/ai-suggestion`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw await responseError(res);
  return (await res.json()) as AiOutcome;
}

export function getCarryList(target: RevisionTarget, fetchImpl: FetchLike): Promise<CarryList> {
  return getJson<CarryList>(`${revisionPath(target)}/carry`, fetchImpl);
}

/** Sends operations on one document's stream: all of them are accepted, or none. */
export async function sendPlacementOps(projectId: string, streamId: string, ops: readonly Operation[], fetchImpl: FetchLike): Promise<void> {
  const res = await fetchImpl(`/api/projects/${encodeURIComponent(projectId)}/streams/${encodeURIComponent(streamId)}/ops`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops }),
  });
  if (!res.ok) throw await responseError(res);
}
