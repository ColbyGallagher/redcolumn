import type { Markup, MarkupPhoto, PhotoMark } from './model';

/**
 * Capture: photos attached to a markup, and the pen, arrow and text marks drawn on them. Photos are
 * kept in the markup's own data, so they travel with it (copy, paste, save, reopen).
 */

/**
 * Limits on what is read back from a file: the data comes from outside (a saved PDF can be edited
 * by anything), so a markup cannot be made to hold unbounded pictures, marks or text.
 */
/** Longest picture data URL kept (characters, base64: about 9 MB of picture). */
export const MAX_PHOTO_DATA = 12_000_000;
/** Most photos kept on one markup. */
export const MAX_PHOTOS = 50;
/** Largest pixel width or height a photo may claim. */
export const MAX_PHOTO_SIDE = 20_000;
/** Most marks kept on one photo. */
export const MAX_PHOTO_MARKS = 500;
/** Most points in one pen stroke. */
export const MAX_PEN_POINTS = 5000;
/** Longest photo name, author or text mark kept (characters). */
export const MAX_PHOTO_TEXT = 1000;

/** Longest photo id kept (characters). */
export const MAX_PHOTO_ID = 100;
/** Largest mark width or text size kept, in thousandths of the photo's longer side. */
export const MAX_MARK_SIZE = 1000;
/**
 * Most picture data kept across all the photos of one markup (characters). The data is saved in the
 * markup's /NBData as UTF-16 hex text, four times its length in the file, and held again in memory
 * when read, so one markup cannot be made to carry more than about 96 MB of file.
 *
 * Part B (attaching photos) must enforce this, or warn, when a photo is added: reading drops what
 * does not fit (first come, first kept), so a markup over it would silently lose photos on reopen.
 */
export const MAX_TOTAL_PHOTO_DATA = 24_000_000;

/** A photo's picture as stored: a base64 JPEG or PNG data URL. */
const PHOTO_HEAD = /^data:image\/(?:jpeg|png);base64,/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** Whether a data URL is a JPEG or PNG in well formed base64: whole groups of four, padding only at the end. */
function photoDataOk(data: string): boolean {
  const head = PHOTO_HEAD.exec(data);
  if (!head) return false;
  const n = data.length - head[0].length;
  return n > 0 && n % 4 === 0 && BASE64.test(data.slice(head[0].length));
}

const isPoint = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const point = (p: [number, number]): [number, number] => [clamp01(p[0]), clamp01(p[1])];
const colorOk = (c: unknown): c is string => typeof c === 'string' && /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(c);
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const markSize = (n: unknown): n is number => positive(n) && n <= MAX_MARK_SIZE;
const side = (n: unknown): n is number => positive(n) && n <= MAX_PHOTO_SIDE;
const cut = (s: string) => s.slice(0, MAX_PHOTO_TEXT);

/** One mark as read from a file: kept when it is well formed (points pulled onto the photo), else null. */
export function sanitizePhotoMark(v: unknown): PhotoMark | null {
  if (!v || typeof v !== 'object') return null;
  const m = v as Record<string, unknown>;
  if (!colorOk(m.color)) return null;
  if (m.kind === 'pen' && Array.isArray(m.points) && m.points.length && m.points.length <= MAX_PEN_POINTS && m.points.every(isPoint) && markSize(m.width)) {
    return { kind: 'pen', points: (m.points as [number, number][]).map(point), color: m.color, width: m.width };
  }
  if (m.kind === 'arrow' && isPoint(m.from) && isPoint(m.to) && markSize(m.width)) return { kind: 'arrow', from: point(m.from), to: point(m.to), color: m.color, width: m.width };
  if (m.kind === 'text' && isPoint(m.at) && typeof m.text === 'string' && markSize(m.size)) {
    const text = cut(m.text);
    if (text.trim()) return { kind: 'text', at: point(m.at), text, color: m.color, size: m.size };
  }
  return null;
}

/** One photo as read from a file, or null when it has no usable picture. */
export function sanitizePhoto(v: unknown): MarkupPhoto | null {
  if (!v || typeof v !== 'object') return null;
  const p = v as Record<string, unknown>;
  // Cheap checks first: the picture's length is read before anything looks inside it.
  if (typeof p.id !== 'string' || !p.id || p.id.length > MAX_PHOTO_ID || typeof p.data !== 'string' || p.data.length > MAX_PHOTO_DATA || !side(p.width) || !side(p.height) || !photoDataOk(p.data)) return null;
  const marks = Array.isArray(p.marks) ? p.marks.slice(0, MAX_PHOTO_MARKS).map(sanitizePhotoMark).filter((x): x is PhotoMark => !!x) : [];
  // Cut first, then test for blank: a long run of spaces must not slip through.
  const rawName = typeof p.name === 'string' ? cut(p.name) : '';
  const name = rawName.trim() ? rawName : 'Photo';
  return {
    id: p.id,
    data: p.data,
    name,
    width: p.width,
    height: p.height,
    author: typeof p.author === 'string' ? cut(p.author) : '',
    addedAt: typeof p.addedAt === 'number' && Number.isFinite(p.addedAt) ? p.addedAt : 0,
    ...(marks.length ? { marks } : {}),
  };
}

/** A markup's photos as read from a file: the usable ones, with no id twice; undefined when none. */
export function sanitizePhotos(v: unknown): MarkupPhoto[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const seen = new Set<string>();
  const out: MarkupPhoto[] = [];
  let total = 0;
  for (const raw of v) {
    if (out.length >= MAX_PHOTOS) break;
    // A repeated id is skipped before its picture is looked at.
    const id = raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined;
    if (typeof id === 'string' && seen.has(id)) continue;
    // One that would take the markup over its total is dropped, by its length alone, before its
    // picture is scanned; a smaller one after it may still fit.
    const data = raw && typeof raw === 'object' ? (raw as { data?: unknown }).data : undefined;
    if (typeof data !== 'string' || total + data.length > MAX_TOTAL_PHOTO_DATA) continue;
    const p = sanitizePhoto(raw);
    if (!p) continue;
    total += p.data.length;
    seen.add(p.id);
    out.push(p);
  }
  return out.length ? out : undefined;
}

/** The photos after adding some at the end (a photo whose id is already there is skipped). */
export function withPhotos(m: Pick<Markup, 'photos'>, add: readonly MarkupPhoto[]): MarkupPhoto[] {
  const have = new Set((m.photos ?? []).map((p) => p.id));
  return [...(m.photos ?? []), ...add.filter((p) => !have.has(p.id) && have.add(p.id))];
}

/** The photos without one; undefined when none are left (so the field goes away). */
export function withoutPhoto(m: Pick<Markup, 'photos'>, id: string): MarkupPhoto[] | undefined {
  const rest = (m.photos ?? []).filter((p) => p.id !== id);
  return rest.length ? rest : undefined;
}

/** The photos with one photo's marks replaced. */
export function withPhotoMarks(m: Pick<Markup, 'photos'>, id: string, marks: readonly PhotoMark[]): MarkupPhoto[] | undefined {
  if (!m.photos?.length) return m.photos;
  return m.photos.map((p) => {
    if (p.id !== id) return p;
    const { marks: _old, ...rest } = p;
    return marks.length ? { ...rest, marks: [...marks] } : rest;
  });
}

/** The photos with one moved `by` places (clamped to the ends). */
export function movePhoto(m: Pick<Markup, 'photos'>, id: string, by: number): MarkupPhoto[] | undefined {
  const list = [...(m.photos ?? [])];
  const i = list.findIndex((p) => p.id === id);
  if (i < 0) return m.photos;
  const j = Math.min(list.length - 1, Math.max(0, i + by));
  const [p] = list.splice(i, 1);
  list.splice(j, 0, p!);
  return list;
}

/** What the Markups list's Photos column says: the number of photos, or nothing. */
export const photoCount = (m: Pick<Markup, 'photos'>): number => m.photos?.length ?? 0;

/** The size a picture is stored at: its longest side at most `maxSide` pixels, never enlarged. */
export function fitPhotoSize(width: number, height: number, maxSide: number): { width: number; height: number } {
  const k = Math.min(1, maxSide / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** A name for a photo with none of its own (a camera shot or a pasted picture): "Photo 3.jpg". */
export function photoName(existing: readonly Pick<MarkupPhoto, 'name'>[], ext: 'jpg' | 'png'): string {
  const used = new Set(existing.map((p) => p.name.toLowerCase()));
  for (let n = existing.length + 1; ; n++) {
    const name = `Photo ${n}.${ext}`;
    if (!used.has(name.toLowerCase())) return name;
  }
}

/** What drawing photo marks needs of a 2D canvas context (a browser or offscreen canvas has it all). */
export interface MarkCanvas {
  strokeStyle: unknown;
  fillStyle: unknown;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  font: string;
  textBaseline: CanvasTextBaseline;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  stroke(): void;
  fill(): void;
  fillText(text: string, x: number, y: number): void;
  strokeText(text: string, x: number, y: number): void;
}

/**
 * The head of an arrow from `from` to `to` (pixels): its two back corners, `size` back from the
 * tip and spread 30 degrees either side.
 */
export function arrowHead(from: [number, number], to: [number, number], size: number): [[number, number], [number, number]] {
  const a = Math.atan2(to[1] - from[1], to[0] - from[0]);
  const spread = Math.PI / 6;
  return [
    [to[0] - size * Math.cos(a - spread), to[1] - size * Math.sin(a - spread)],
    [to[0] - size * Math.cos(a + spread), to[1] - size * Math.sin(a + spread)],
  ];
}

/**
 * Draws marks on a photo drawn `width` x `height` pixels. Line widths and text sizes are in
 * thousandths of the photo's longer side, so a mark looks the same on a thumbnail and full size.
 */
export function drawPhotoMarks(ctx: MarkCanvas, marks: readonly PhotoMark[], width: number, height: number): void {
  const unit = Math.max(width, height) / 1000;
  const px = (p: [number, number]): [number, number] => [p[0] * width, p[1] * height];
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const m of marks) {
    ctx.strokeStyle = m.color;
    ctx.fillStyle = m.color;
    if (m.kind === 'pen') {
      ctx.lineWidth = m.width * unit;
      ctx.beginPath();
      m.points.forEach((p, i) => {
        const [x, y] = px(p);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
      // A single tap is a dot.
      if (m.points.length === 1) ctx.lineTo(...px(m.points[0]!));
      ctx.stroke();
    } else if (m.kind === 'arrow') {
      const from = px(m.from);
      const to = px(m.to);
      ctx.lineWidth = m.width * unit;
      ctx.beginPath();
      ctx.moveTo(...from);
      ctx.lineTo(...to);
      ctx.stroke();
      const [l, r] = arrowHead(from, to, m.width * unit * 4);
      ctx.beginPath();
      ctx.moveTo(...to);
      ctx.lineTo(...l);
      ctx.lineTo(...r);
      ctx.closePath();
      ctx.fill();
    } else {
      const size = m.size * unit;
      ctx.font = `bold ${size}px sans-serif`;
      ctx.textBaseline = 'top';
      // A light outline keeps the words readable on a busy photo.
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(1, size / 6);
      const [x, y] = px(m.at);
      m.text.split('\n').forEach((line, i) => {
        ctx.strokeText(line, x, y + i * size * 1.2);
        ctx.fillText(line, x, y + i * size * 1.2);
      });
    }
  }
}
