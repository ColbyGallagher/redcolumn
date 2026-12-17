/*
 * An optional AI service that suggests where a comment belongs on a new revision, asked only about
 * comments that lining up the two sheets could not place. It is off unless whoever runs the server
 * names one, and a review never needs it.
 *
 * Nothing a provider says is trusted: only a position of the same shape, on the page, with a usable
 * confidence gets through, and no text of the provider's reaches anyone.
 */

export type PlacementPoint = [number, number];

/** A comment's shape in page points, from the top left of the page. */
export interface PlacementShape {
  points: PlacementPoint[];
  holes?: PlacementPoint[][];
  rotation?: number;
}

export interface PlacementImage {
  mediaType: 'image/png';
  /** Base64. */
  data: string;
}

export interface PlacementBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Everything a provider is given. Sizes, shapes and the region are in page points. */
export interface PlacementRequest {
  markup: { type: string; text: string; geometry: PlacementShape };
  /** The part of the earlier page around the comment. */
  oldPage: { width: number; height: number; region: PlacementBox; image: PlacementImage };
  /** The whole of the page of the new revision. */
  newPage: { width: number; height: number; image: PlacementImage };
}

export type PlacementAnswer = { kind: 'suggested'; geometry: PlacementShape; confidence: number } | { kind: 'none' };

export interface PlacementProvider {
  /** Should give up when `signal` aborts. */
  suggest(request: PlacementRequest, signal: AbortSignal): Promise<PlacementAnswer>;
}

export type NoPlacementReason = 'no-match' | 'low-confidence' | 'invalid-answer' | 'timeout' | 'unavailable';

export type PlacementOutcome =
  | { kind: 'suggested'; geometry: PlacementShape; confidence: number }
  | { kind: 'none'; reason: NoPlacementReason };

/** As alignment: a less certain position is not suggested at all. */
export const MIN_AI_CONFIDENCE = 0.5;
/** The most a provider may send back. */
export const MAX_ANSWER_BYTES = 256 * 1024;

class InvalidAnswer extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** `value` as as many points on the page as `like` has, or null. */
function pointsOnPage(value: unknown, like: readonly unknown[], page: { width: number; height: number }): PlacementPoint[] | null {
  if (!Array.isArray(value) || value.length !== like.length) return null;
  const points: PlacementPoint[] = [];
  for (const point of value) {
    if (!Array.isArray(point) || point.length !== 2) return null;
    const [x, y] = point as unknown[];
    if (!isFiniteNumber(x) || !isFiniteNumber(y) || x < 0 || y < 0 || x > page.width || y > page.height) return null;
    points.push([x, y]);
  }
  return points;
}

/** What a provider's answer amounts to, for a comment of shape `source` going onto `page`. */
export function readPlacementAnswer(answer: unknown, source: PlacementShape, page: { width: number; height: number }): PlacementOutcome {
  const invalid: PlacementOutcome = { kind: 'none', reason: 'invalid-answer' };
  if (!isObject(answer)) return invalid;
  if (answer.kind === 'none') return { kind: 'none', reason: 'no-match' };
  const { confidence, geometry } = answer;
  if (answer.kind !== 'suggested' || !isObject(geometry) || !isFiniteNumber(confidence) || confidence < 0 || confidence > 1) return invalid;

  const points = pointsOnPage(geometry.points, source.points, page);
  if (!points) return invalid;
  const shape: PlacementShape = { points };
  const holes = geometry.holes ?? [];
  const sourceHoles = source.holes ?? [];
  if (!Array.isArray(holes) || holes.length !== sourceHoles.length) return invalid;
  if (sourceHoles.length) {
    const rings = holes.map((ring, i) => pointsOnPage(ring, sourceHoles[i]!, page));
    if (rings.some((ring) => !ring)) return invalid;
    shape.holes = rings as PlacementPoint[][];
  }
  if (geometry.rotation !== undefined) {
    if (source.rotation === undefined || !isFiniteNumber(geometry.rotation) || Math.abs(geometry.rotation) > 360) return invalid;
    shape.rotation = geometry.rotation;
  }
  return confidence < MIN_AI_CONFIDENCE ? { kind: 'none', reason: 'low-confidence' } : { kind: 'suggested', geometry: shape, confidence };
}

/** Asks a provider, giving it `timeoutMs`. Never throws: a failure is an answer with its reason. */
export async function askForPlacement(
  provider: PlacementProvider,
  request: PlacementRequest,
  timeoutMs: number,
  onError: (err: unknown) => void = () => {},
): Promise<PlacementOutcome> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  // A race as well as a signal, so a provider that ignores the signal cannot hold the request open.
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve('expired');
    }, timeoutMs);
  });
  try {
    const answer = await Promise.race([provider.suggest(request, abort.signal), expired]);
    if (answer === 'expired') return { kind: 'none', reason: 'timeout' };
    return readPlacementAnswer(answer, request.markup.geometry, request.newPage);
  } catch (err) {
    onError(err);
    if (abort.signal.aborted) return { kind: 'none', reason: 'timeout' };
    return { kind: 'none', reason: err instanceof InvalidAnswer ? 'invalid-answer' : 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

/** The response's body as JSON, reading no more than `MAX_ANSWER_BYTES` of it. */
async function readAnswerBody(res: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  for (let read = await reader?.read(); read && !read.done; read = await reader!.read()) {
    size += read.value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader!.cancel();
      throw new InvalidAnswer('The AI placement service sent too much');
    }
    chunks.push(read.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InvalidAnswer('The AI placement service did not send JSON');
  }
}

/**
 * A provider that POSTs the request as JSON to an address the server's operator gave, and reads a
 * `PlacementAnswer` back. Redirects are refused, so drawing content goes to that address only.
 */
export function httpPlacementProvider(options: { url: string; token: string | null }, fetchImpl: typeof fetch = fetch): PlacementProvider {
  return {
    async suggest(request, signal) {
      const res = await fetchImpl(options.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) },
        body: JSON.stringify({ version: 1, ...request }),
        redirect: 'error',
        signal,
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`The AI placement service answered ${res.status}`);
      }
      return (await readAnswerBody(res)) as PlacementAnswer;
    },
  };
}
