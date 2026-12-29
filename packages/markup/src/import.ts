import { markEditedLinks, remapLinkColumns, sanitizeFieldLinks } from './fieldLinks';
import { sanitizeAiOrigin } from './aiReview';
import { isLinkKind, type DetectedLink, type LinkKind } from '@nb/sheets';
import { bulgeThrough, DEFAULT_SCALE, METERS_PER_UNIT, type Scale } from '@nb/measure';
import { bulgeToCubic, DEFAULT_STYLES, flagTip, labelPatch, isTextType, MARKUP_TYPES, rotatePoint, type CubicCurve, type Markup, type MarkupStyle, type MarkupType, type Point, type Reply } from './model';
import { COUNT_STYLE_FROM_PDF, isCustomCount } from './countSymbol';
import { countMarkerTurn } from './geometry';
import {
  APP_DATA_KEY,
  arr,
  cleanText,
  colorHex,
  daTextColor,
  dict,
  importColumnData,
  importSpaces,
  importViewports,
  lineEndingOf,
  scaleFromMeasure,
  nameOf,
  num,
  nums,
  pagePoints,
  parseDefaultStyle,
  freeTextStyle,
  parsePdfDate,
  refNum,
  statusIdOf,
  str,
  unitOf,
  userToPage,
  type PdfDictValue,
  type PdfExtras,
  type PdfValue,
} from './bluebeam';
import { markupDigest } from './digest';
import { readBsiLegend } from './bsiLegend';
import { bluebeamLabelLook, editedCaption, ownMeasureScale, savedValueText } from './measureLook';
import { readLineStyle } from './lineStyle';
import { blendModeOfPdf, effectiveBlendMode, styleCapabilities, type LineDash } from './style';
import { importHatch } from './bluebeamHatch';
import { familyFromPdfName } from './fonts';
import { mergeApTextRuns, paragraphStylesFromRichText, spansFromRichText, type ApTextRun } from './richText';
import { sanitizePhotos } from './photos';
import { baseTextStyle, type TextSpan } from './textSpans';
import { scaleOfMarkup, type Viewport } from './viewports';

/** What import needs from an existing PDF annotation (matches pdf-core's PdfAnnotation). */
export interface ImportableAnnotation {
  index: number;
  subtype: string;
  rect: { x: number; y: number; w: number; h: number };
  color: string | null;
  interior: string | null;
  opacity: number;
  borderWidth: number;
  contents: string;
  author: string;
  intent: string;
  cloudy: boolean;
  /** Blend mode Multiply (a highlighter). */
  multiply?: boolean;
  /** The /BM blend mode name, when the annotation has one. */
  blend?: string;
  /** Object number of the annotation dictionary (0 or absent when direct), to find its raw values. */
  objectNumber?: number;
  da: string;
  /** FreeText: /DS, /RC and /Q, read with the annotation so its text layout survives without the raw dictionaries. */
  ds?: string;
  rc?: string;
  quadding?: number;
  appData: string;
  flags: number;
  vertices: [number, number][];
  ink: [number, number][][];
  line: [[number, number], [number, number]] | null;
  /** Text markup annotations: four corners per marked line. */
  quads?: [number, number][][];
  /** FileAttachment annotations: the embedded file. */
  file?: { name: string; data: Uint8Array } | null;
  link: { targetPage: number | null; targetRect: { x: number; y: number; w: number; h: number } | null; uri: string | null; file: string | null } | null;
  /**
   * A picture of this annotation, when its own embedded image could not be read (a Bluebeam
   * image markup's appearance, or another tool's stamp).
   */
  picture?: string;
}

/**
 * An annotation dictionary as the importer's view of a PDF annotation (page space, y down), for
 * annotations read without PDFium: FDF files and Revu tool sets. `objectNumber` is its object in
 * the file, 0 for none.
 */
export function importableFromDict(index: number, r: PdfDictValue, toPage: (x: number, y: number) => [number, number], objectNumber = 0): ImportableAnnotation {
  const box = nums(r.Rect);
  const corners = box.length >= 4 ? [toPage(box[0]!, box[1]!), toPage(box[2]!, box[3]!)] : null;
  const rect = corners
    ? { x: Math.min(corners[0]![0], corners[1]![0]), y: Math.min(corners[0]![1], corners[1]![1]), w: Math.abs(corners[1]![0] - corners[0]![0]), h: Math.abs(corners[1]![1] - corners[0]![1]) }
    : { x: 0, y: 0, w: 0, h: 0 };
  const subtype = nameOf(r.Subtype) ?? 'Unknown';
  const line = nums(r.L);
  const quadPoints = nums(r.QuadPoints);
  const quads: [number, number][][] = [];
  for (let i = 0; i + 7 < quadPoints.length; i += 8) quads.push(pagePoints(quadPoints.slice(i, i + 8), toPage) as [number, number][]);
  const border = dict(r.BS);
  return {
    index,
    subtype,
    rect,
    color: colorHex(r.C),
    interior: colorHex(r.IC),
    opacity: num(r.CA) ?? 1,
    borderWidth: num(border?.W) ?? nums(r.Border)[2] ?? 1,
    contents: str(r.Contents) ?? '',
    author: str(r.T) ?? '',
    intent: nameOf(r.IT) ?? '',
    cloudy: dict(r.BE) !== null,
    multiply: nameOf(r.BM) === 'Multiply',
    blend: nameOf(r.BM) ?? undefined,
    objectNumber,
    da: str(r.DA) ?? '',
    appData: str(r[APP_DATA_KEY]) ?? '',
    flags: num(r.F) ?? 0,
    vertices: subtype === 'Polygon' || subtype === 'PolyLine' ? (pagePoints(nums(r.Vertices), toPage) as [number, number][]) : [],
    ink: subtype === 'Ink' ? arr(r.InkList).map((g) => pagePoints(nums(g), toPage) as [number, number][]) : [],
    line: subtype === 'Line' && line.length >= 4 ? [toPage(line[0]!, line[1]!), toPage(line[2]!, line[3]!)] : null,
    ...(quads.length ? { quads } : {}),
    link: null,
  };
}

export interface ImportResult {
  markups: Markup[];
  links: DetectedLink[];
  /** /Annots indices now represented by markups or links; the originals are hidden and replaced on export. */
  imported: number[];
  /** The page's drawing scale, when the PDF records one (Bluebeam's page viewport). */
  scale?: Scale | null;
  /** Regions of the page with their own scale (Bluebeam viewports). */
  viewports?: Viewport[];
  /** Status names seen (e.g. "Accepted"), with the state model each was set in, for the document's statuses. */
  statuses?: { name: string; model: string }[];
}

/** Whether a PDF Text (Note) annotation uses a custom icon (/Name other than Note/Comment). */
export function isCustomNoteIcon(raw: PdfDictValue | null | undefined): boolean {
  const name = nameOf(raw?.Name);
  return !!name && name !== 'Note' && name !== 'Comment';
}

/** Annotation flags: Invisible, Hidden, NoView. Such annotations are never shown. */
const NOT_SHOWN = 1 | 2 | 32;
const LOCKED = 128;
/** The radius of Bluebeam's cloud arcs in points per unit of /BE /I (0.1 inch = 7.2 pt spacing × 0.6). */
const REVU_CLOUD_RADIUS = 4.32;

/**
 * The font name and size a /DA string sets with its `Tf` operator (`/Helv 12 Tf`), found by
 * splitting on whitespace so a long hostile string costs linear time. Size is 0 when absent.
 */
export function daFont(da: string | null | undefined): { name: string; size: number } {
  const tokens = (da ?? '').split(/\s+/);
  const at = tokens.indexOf('Tf');
  if (at < 1) return { name: '', size: 0 };
  const sizeToken = tokens[at - 1]!;
  let start = sizeToken.length;
  while (start > 0 && /[\d.]/.test(sizeToken[start - 1]!)) start--;
  const size = Number(sizeToken.slice(start)) || 0;
  const nameToken = at >= 2 ? tokens[at - 2]! : '';
  return { name: nameToken.startsWith('/') && !nameToken.includes('/', 1) ? nameToken.slice(1) : '', size };
}

/**
 * The text another program left in /Contents of a markup of ours, when it is no longer the text we saved;
 * null when it is the same, missing, or not the markup's text (a shape's /Contents is a comment, a measurement's its value).
 */
function editedText(m: Markup, raw: string | null | undefined, plain: string): string | null {
  if (!(isTextType(m.type) || m.type === 'dimension' || m.type === 'connector')) return null;
  const contents = raw ?? (plain || undefined);
  if (contents === undefined) return null;
  const now = cleanText(contents);
  return now === cleanText(m.text ?? '') ? null : now;
}

/**
 * A polygon or polyline saved with our data whose path another program (Bluebeam) has changed
 * since, its corners moved or its curve handles dragged: its points and curves as the annotation
 * now has them (`found`, read as any other annotation is). Null while they agree with ours. A file
 * saved before we wrote /Curves has none (`hasCurves` false): there only the corners are compared,
 * so the curves our data keeps are not lost.
 *
 * Limit: a program that straightens every curve may drop /Curves altogether. That looks the same as a
 * file saved before we wrote /Curves (corners unchanged, no /Curves, curves in our data), and nothing
 * in the file tells them apart without a new marker, so the curves our data keeps come back then. A
 * shape with some curves left, or any corner moved, is read from what the file has.
 */
function editedPath(m: Markup, found: Found | undefined, hasCurves: boolean): Pick<Markup, 'points' | 'curves'> | null {
  if ((m.type !== 'polygon' && m.type !== 'polyline') || !found || found.type !== m.type) return null;
  const near = (p: Point, q: Point) => Math.abs(p[0] - q[0]) < 0.01 && Math.abs(p[1] - q[1]) < 0.01;
  const theirs = found.points;
  const n = theirs.length;
  const curvesOf = (pts: readonly Point[], curves: readonly (CubicCurve | null)[] | undefined, bulges: readonly number[] | undefined) =>
    Array.from({ length: m.type === 'polygon' ? pts.length : pts.length - 1 }, (_, i): CubicCurve | null => {
      const p = pts[i]!;
      const q = pts[(i + 1) % pts.length]!;
      const c = curves?.[i] ?? (bulges?.[i] ? bulgeToCubic(p, q, bulges[i]!) : null);
      // Handles on the segment's own ends draw it straight.
      return c && !(near(c[0], p) && near(c[1], q)) ? c : null;
    });
  const movedCorners = n !== m.points.length || theirs.some((p, i) => !near(p, m.points[i]!));
  const changedCurves =
    !movedCorners &&
    hasCurves &&
    (() => {
      const ours = curvesOf(m.points, m.curves, m.bulges);
      const now = curvesOf(theirs, found.extra?.curves, undefined);
      return ours.some((c, i) => {
        const d = now[i];
        return !c !== !d || (c && d && !(near(c[0], d[0]) && near(c[1], d[1])));
      });
    })();
  if (!movedCorners && !changedCurves) return null;
  const curves = found.extra?.curves;
  return { points: theirs.map((p) => [p[0], p[1]] as Point), curves: curves?.some(Boolean) ? curves : undefined };
}

/** The styled parts of a text markup's /RC and /AP (as `{ spans, paragraphs }`), left out where there are none or the text does not agree with them. */
function richSpans(r: PdfDictValue | null, a: ImportableAnnotation, text: string, style: MarkupStyle): { spans?: TextSpan[]; paragraphs?: (import('./model').ParagraphStyle | null)[] } {
  const rc = r ? str(r.RC) : a.rc;
  const base = baseTextStyle({ style });
  let spans = rc ? spansFromRichText(rc, text, base) : [];
  if (r?.APTextRuns) {
    const apRuns: ApTextRun[] = [];
    for (const item of arr(r.APTextRuns)) {
      const tuple = arr(item);
      const t = str(tuple[0]);
      const size = num(tuple[1]);
      const rise = num(tuple[2]);
      const charSpacing = num(tuple[3]) ?? 0;
      const wordSpacing = num(tuple[4]) ?? 0;
      const scaleX = num(tuple[5]) ?? 100;
      if (t !== null && size !== null && rise !== null) {
        apRuns.push({
          text: t,
          size,
          rise,
          ...(Math.abs(charSpacing) > 1e-3 ? { charSpacing } : {}),
          ...(Math.abs(wordSpacing) > 1e-3 ? { wordSpacing } : {}),
          ...(Math.abs(scaleX - 100) >= 0.5 ? { scaleX } : {}),
        });
      }
    }
    if (apRuns.length) spans = mergeApTextRuns(spans, apRuns, text, base);
  }
  const paragraphs = rc ? paragraphStylesFromRichText(rc, text, style) : undefined;
  return { ...(spans.length ? { spans } : {}), ...(paragraphs ? { paragraphs } : {}) };
}

/** The kind, identifier and label a `/Link` we wrote carries in our app data, if it is ours and well formed. */
function ourLink(appData: string): { kind: LinkKind; detail: string | null; label: string | null } | null {
  if (!appData) return null;
  try {
    const data: unknown = JSON.parse(appData);
    const link = data && typeof data === 'object' && 'link' in data ? (data as { link: unknown }).link : null;
    if (!link || typeof link !== 'object') return null;
    const { kind, detail, label } = link as { kind?: unknown; detail?: unknown; label?: unknown };
    if (!isLinkKind(kind)) return null;
    return { kind, detail: typeof detail === 'string' ? detail : null, label: typeof label === 'string' ? label : null };
  } catch {
    return null;
  }
}

function isMarkup(value: unknown): value is Markup {
  const m = value as Markup;
  return !!m && typeof m.id === 'string' && MARKUP_TYPES.includes(m.type) && Array.isArray(m.points) && typeof m.style === 'object';
}

/** What a reply or review-state annotation says about the markup it belongs to. */
interface Thread {
  owned: number[];
  replies: Reply[];
  states: { state: string; model: string; at: number; order: number; author: string; nm: string | null }[];
}

/**
 * Converts one page's PDF annotations into editable markups and hyperlinks. Annotations this app
 * exported carry their full markup data and come back exactly; other markups (Bluebeam Revu,
 * Acrobat, ...) map to the matching markup type, reading the raw annotation values in `extras`
 * when given (measurements, callouts, custom columns, replies and review states). Anything without
 * an equivalent (stamps, form fields) is left for PDFium to draw as before. Each imported markup
 * is linked to its annotation (`pdfAnnot`), so saving replaces that annotation in place.
 */
export function importAnnotations(
  pageIndex: number,
  annotations: readonly ImportableAnnotation[],
  /**
   * Resolves a link to another file (e.g. `KST1RDS-...-DRG-100051.pdf`) to a page of this
   * document, for sets published sheet-per-file and then combined.
   */
  resolveFile: (fileName: string) => number | null = () => null,
  extras: PdfExtras | null = null,
): ImportResult {
  const markups: Markup[] = [];
  const links: DetectedLink[] = [];
  const imported: number[] = [];
  const now = Date.now();
  /** Count markups by the group their items' annotations share. */
  const counts = new Map<string, Markup>();
  /** Counts we wrote, by ID, and the annotations of their items after the one holding the data. */
  const ourCounts = new Map<string, { markup: Markup; perItem: boolean }>();
  const countItems = new Map<string, number[]>();
  const page = extras?.pages[pageIndex] ?? null;
  const toPage = page ? userToPage(page.matrix) : null;

  /** The raw dictionary behind an annotation, checked by object number. */
  const rawOf = (a: Pick<ImportableAnnotation, 'index' | 'objectNumber'>): PdfDictValue | null => {
    if (!page) return null;
    if (a.objectNumber && page.objectNumbers[a.index] !== a.objectNumber) {
      const i = page.objectNumbers.indexOf(a.objectNumber);
      return i >= 0 ? page.annots[i] ?? null : null;
    }
    return page.annots[a.index] ?? null;
  };
  const indexOfRef = (n: number | null): number => (page && n ? page.objectNumbers.indexOf(n) : -1);
  const byIndex = new Map(annotations.map((a) => [a.index, a]));

  // Replies, review states and popups belong to the markup they point at; group members share a group.
  const threads = new Map<number, Thread>();
  const thread = (i: number) => {
    let t = threads.get(i);
    if (!t) threads.set(i, (t = { owned: [], replies: [], states: [] }));
    return t;
  };
  const groups = new Map<number, string>();
  const owner = new Map<number, number>();
  const statuses = new Map<string, string>();
  if (page) {
    const parentOf = (i: number): number | null => {
      const r = page.annots[i];
      if (!r) return null;
      const p = indexOfRef(refNum(r.IRT));
      return p >= 0 && p !== i ? p : null;
    };
    const isThreadItem = (i: number) => {
      const r = page.annots[i];
      return !!r && nameOf(r.Subtype) === 'Text' && parentOf(i) !== null && nameOf(r.RT) !== 'Group';
    };
    // The markup a reply (or a reply to a reply) ultimately belongs to.
    const rootOf = (i: number): number => {
      let at = i;
      for (let n = 0; n < 32 && isThreadItem(at); n++) at = parentOf(at)!;
      return at;
    };
    for (const a of annotations) {
      const r = rawOf(a);
      if (!r) continue;
      if (a.subtype === 'Popup') {
        const p = indexOfRef(refNum(r.Parent));
        if (p >= 0 && byIndex.has(p)) {
          thread(p).owned.push(a.index);
          owner.set(a.index, p);
        }
        continue;
      }
      const parent = parentOf(a.index);
      if (parent === null) continue;
      if (nameOf(r.RT) === 'Group') {
        let root = parent;
        for (let n = 0; n < 32; n++) {
          const up = page.annots[root];
          const next = up && nameOf(up.RT) === 'Group' ? parentOf(root) : null;
          if (next === null) break;
          root = next;
        }
        const id = `pdf-group-${pageIndex}-${root}`;
        groups.set(a.index, id);
        groups.set(root, id);
        continue;
      }
      if (!isThreadItem(a.index)) continue;
      const root = rootOf(a.index);
      if (!byIndex.has(root) || isThreadItem(root)) continue;
      const t = thread(root);
      t.owned.push(a.index);
      owner.set(a.index, root);
      const at = parsePdfDate(str(r.M)) ?? parsePdfDate(str(r.CreationDate)) ?? now;
      const model = str(r.StateModel);
      const state = str(r.State);
      if (model && state) {
        t.states.push({ state, model, at, order: a.index, author: str(r.T) ?? a.author, nm: str(r.NM) });
        if (model !== 'Marked' && !statuses.has(state)) statuses.set(state, model);
      } else {
        // A reply to a reply points at that reply; one to the markup points at the markup.
        const parentRaw = page.annots[parent];
        const parentIsReply = !!parentRaw && isThreadItem(parent) && !str(parentRaw.StateModel);
        const replyId = (i: number) => str(page.annots[i]?.NM) || `pdf-${pageIndex}-${i}`;
        t.replies.push({
          id: replyId(a.index),
          author: str(r.T) ?? a.author,
          text: cleanText(str(r.Contents) ?? a.contents),
          createdAt: parsePdfDate(str(r.CreationDate)) ?? at,
          ...(parentIsReply ? { parentId: replyId(parent) } : {}),
        });
      }
    }
  }

  /** Links a new markup to its annotation and fills in what the annotation's thread and raw values say. */
  const finish = (m: Markup, a: ImportableAnnotation, r: PdfDictValue | null, part: number | null, ours: boolean): Markup => {
    const t = threads.get(a.index);
    if (t) {
      const have = new Set((m.replies ?? []).map((x) => x.id));
      const replies = [...(m.replies ?? []), ...t.replies.filter((x) => !have.has(x.id))].sort((x, y) => x.createdAt - y.createdAt);
      if (replies.length) m.replies = replies;
      // The latest state is the status, whether Review or a custom status set's (Bluebeam's
      // Marked model is a separate check).
      const latest = (match: (model: string) => boolean) => t.states.filter((s) => match(s.model)).sort((x, y) => x.at - y.at || x.order - y.order).at(-1);
      const review = latest((model) => model !== 'Marked');
      if (review) m.status = statusIdOf(review.state);
      // The whole history, as Bluebeam lists it: who set which status, when.
      const history = t.states
        .filter((s) => s.model !== 'Marked')
        .sort((x, y) => x.at - y.at || x.order - y.order)
        .map((s) => ({ state: s.state, model: s.model, author: s.author, at: s.at, ...(s.nm ? { nm: s.nm } : {}) }));
      if (history.length) m.statusHistory = history;
      // Bluebeam's checkmark: the Marked model, Marked or Unmarked.
      const marked = latest((model) => model === 'Marked');
      if (marked) m.checked = marked.state === 'Marked';
    }
    // Its pop-up window: where another viewer left it, and whether it was open.
    const popupAt = t?.owned.find((i) => byIndex.get(i)?.subtype === 'Popup');
    if (popupAt !== undefined) {
      const p = byIndex.get(popupAt)!;
      m.popup = { rect: { ...p.rect }, open: rawOf(p)?.Open === true };
    }
    if (r) {
      const fields = extras ? importColumnData(r.BSIColumnData, extras.columns) : undefined;
      if (fields) m.fields = ours ? { ...m.fields, ...fields } : fields;
      if (!ours) {
        const subject = str(r.Subj);
        if (subject) m.subject = subject;
        const label = str(r.Label);
        if (label) Object.assign(m, labelPatch(m, label));
        const layer = extras?.ocgNames.get(refNum(r.OC) ?? -1);
        if (layer) m.layer = layer;
        const group = groups.get(a.index);
        if (group) m.groupId = group;
        if (a.flags & LOCKED) m.locked = true;
        const created = parsePdfDate(str(r.CreationDate));
        const modified = parsePdfDate(str(r.M));
        if (created) m.createdAt = created;
        if (modified ?? created) m.modifiedAt = (modified ?? created)!;
      }
    }
    // A picture taken of the original's appearance: while the markup still shows it, saving keeps
    // that appearance (vectors and all) rather than the picture.
    const picture = ours ? undefined : a.subtype === 'Stamp' || a.subtype === 'FileAttachment' ? m.image : m.style.countSymbol?.image;
    const nm = r ? str(r.NM) : null;
    m.pdfAnnot = {
      index: a.index,
      digest: '',
      id: m.id,
      ...(nm && nm !== m.id ? { nm } : {}),
      ...(part !== null ? { part } : {}),
      ...(t?.owned.length ? { owned: [...t.owned].sort((x, y) => x - y) } : {}),
      status: m.status,
      ...(m.checked !== undefined ? { checked: m.checked } : {}),
      ...(picture ? { image: markupDigest({ image: picture } as Markup) } : {}),
    };
    return m;
  };

  const redraw = new Set<Markup>();
  for (const a of annotations) {
    if (owner.has(a.index)) {
      // A popup, reply or review state: saved with the markup it belongs to.
      imported.push(a.index);
      continue;
    }
    const r = rawOf(a);
    if (a.appData) {
      try {
        const data: unknown = JSON.parse(a.appData);
        if (isMarkup(data)) {
          // Attachments keep their bytes in the embedded file only.
          const attachment = data.attachment && !data.attachment.data && a.file ? { ...data.attachment, data: toBase64(a.file.data) } : data.attachment;
          const { pdfAnnot: _stale, photos: rawPhotos, ...rest } = data;
          // Capture photos: only well-formed pictures and marks come back.
          const photos = sanitizePhotos(rawPhotos);
          // A hand-edited file's turn that is not a number would make the arc's middle NaN: it is left out.
          if (typeof rest.pointsTurn !== 'number' || !Number.isFinite(rest.pointsTurn)) delete rest.pointsTurn;
          const m = finish({ ...rest, pageIndex, ...(attachment ? { attachment } : {}), ...(photos ? { photos } : {}) }, a, r, null, true);
          // Earlier versions gave every item of an edited count the count's data, each with its own
          // point only: they are one count.
          const perItem = m.type === 'count' && m.points.length === 1;
          const same = perItem ? ourCounts.get(m.id) : undefined;
          if (same?.perItem) {
            same.markup.points = [...same.markup.points, m.points[0]!];
            joinCountItem(same.markup, m, a.index);
            imported.push(a.index);
            continue;
          }
          if (m.type === 'count') ourCounts.set(m.id, { markup: m, perItem });
          // Linked custom column fields: a value changed in another program breaks its link.
          const links = sanitizeFieldLinks(m.fieldLinks);
          if (links) {
            m.fieldLinks = links;
            if (extras?.columns.length) remapLinkColumns(m, new Set(extras.columns.flatMap((c) => (str(c.Name)?.trim() ? [str(c.Name)!.trim()] : []))));
            markEditedLinks(m);
          } else delete m.fieldLinks;
          // An AI draft's record is checked like anything else read from a file.
          if (m.ai !== undefined) {
            const ai = sanitizeAiOrigin(m.ai);
            if (ai) m.ai = ai;
            else delete m.ai;
          }
          // Another program may have reshaped a path since we saved: /Vertices and /Curves are what it reads and writes.
          const path = r && toPage && (m.type === 'polygon' || m.type === 'polyline') ? editedPath(m, fromRaw(a, r, toPage, extras!, pageIndex)[0], r.Curves !== undefined) : null;
          if (path) {
            m.points = path.points;
            if (path.curves) m.curves = path.curves;
            else delete m.curves;
            delete m.bulges;
            redraw.add(m);
          }
          // Another program may have changed the text since we saved: /Contents is what it reads and writes.
          const edited = editedText(m, r ? str(r.Contents) : undefined, a.contents);
          if (edited !== null) {
            m.text = edited;
            // Its styled parts were for the old text: take them from the rich text it left, if that agrees.
            delete m.spans;
            Object.assign(m, richSpans(r, a, edited, m.style));
            redraw.add(m);
          }
          // Revu's Show Caption may have hidden or shown the total since we saved.
          const caption = r ? editedCaption(m, r) : null;
          if (caption) {
            m.style = caption;
            redraw.add(m);
          }
          markups.push(m);
          imported.push(a.index);
          continue;
        }
        // A reply we exported, or a count's further item: its markup carries it already.
        if (data && typeof data === 'object' && 'replyTo' in data) {
          const id = (data as { replyTo: unknown }).replyTo;
          if (a.subtype === 'Polygon' && typeof id === 'string') countItems.set(id, [...(countItems.get(id) ?? []), a.index]);
          imported.push(a.index);
          continue;
        }
      } catch {
        // Not our data after all; fall through to a regular import.
      }
    }
    if (a.flags & NOT_SHOWN) continue;

    if (a.subtype === 'Link') {
      const fileName = a.link?.file?.split(/[\\/]/).pop()?.replace(/\.pdf$/i, '') ?? null;
      const targetPage = a.link?.targetPage ?? (fileName ? resolveFile(fileName) : null);
      if (a.link?.uri && targetPage === null) {
        // Web links become hyperlink markups, editable like ones drawn here.
        const r = a.rect;
        markups.push({
          id: `pdf-${pageIndex}-${a.index}`,
          type: 'hyperlink',
          pageIndex,
          points: [[r.x, r.y], [r.x + r.w, r.y + r.h]],
          style: { ...DEFAULT_STYLES.hyperlink, width: 0 },
          link: { kind: 'url', url: a.link.uri },
          status: 'none',
          author: a.author,
          createdAt: now,
          modifiedAt: now,
        });
        imported.push(a.index);
        continue;
      }
      if (!a.link || targetPage === null) continue;
      // A link we exported says what it is; one from another tool is a detail when it frames a spot.
      const ours = ourLink(a.appData);
      links.push({
        id: `pdf-${pageIndex}-${a.index}`,
        pageIndex,
        rect: a.rect,
        label: ours?.label ?? fileName ?? 'PDF link',
        kind: ours?.kind ?? (a.link.targetRect ? 'detail' : 'sheet'),
        detail: ours?.detail ?? null,
        targetPage,
        targetRect: a.link.targetRect,
        confidence: 1,
      });
      imported.push(a.index);
      continue;
    }

    const found = r && toPage ? fromRaw(a, r, toPage, extras!, pageIndex) : toMarkups(a);
    if (!found.length) continue;
    found.forEach((f, k) => {
      const style: MarkupStyle = {
        stroke: a.color ?? '#e11d48',
        fill: f.filled ? a.interior : null,
        width: a.borderWidth > 0 ? a.borderWidth : f.type === 'area' || f.type === 'volume' || f.type === 'count' ? 0 : 1,
        opacity: a.opacity,
        ...f.style,
      };
      if (r && toPage && styleCapabilities(f.type).hatch) {
        // The pattern lies in user space, so it turns with the sheet. A shape with its own turn
        // counts the sheet's in `rotation`, which turns the hatch too.
        const ownTurn = f.extra?.rotation !== undefined || ((a.subtype === 'Square' || a.subtype === 'Circle') && (num(r.Rotation) ?? 0) % 360 !== 0);
        const origin = toPage(0, 0);
        const hatch = importHatch(r, (x, y) => {
          if (ownTurn) return [x, -y];
          const p = toPage(x, y);
          return [p[0] - origin[0], p[1] - origin[1]];
        });
        const fillOpacity = num(r.FillOpacity);
        if (hatch) {
          const splitOpacity = fillOpacity !== null && a.opacity < 1 ? { opacity: 1, strokeOpacity: a.opacity } : {};
          Object.assign(style, hatch, splitOpacity, fillOpacity !== null && fillOpacity < 1 ? { fillOpacity } : {});
        }
      }
      if (r && toPage) Object.assign(style, bluebeamLabelLook({ type: f.type, points: f.points, style, extra: f.extra }, r, toPage));
      // Any other blend than the type's own default is the markup's choice.
      const blend = blendModeOfPdf((r && (nameOf(r.BM) ?? nameOf(r.APBlendMode))) || a.blend);
      if (blend && blend !== effectiveBlendMode({ type: f.type, style })) style.blendMode = blend;
      if (!r) {
        if (f.type === 'note') {
          // A Text annotation's /C is its icon colour: the note's paper.
          style.fill = a.color ?? '#fde047';
          style.stroke = '#a16207';
          style.width = 0.75;
        }
        if (f.type === 'typewriter') style.width = 0;
        if (f.type === 'text' || f.type === 'typewriter') {
          style.fontSize = daFont(a.da).size || 12;
          // Font resource names in /DA hint at the family (Acrobat: Helv, TiRo, Cour).
          const daName = daFont(a.da).name;
          const font = daName.toLowerCase();
          if (/^(tiro|times)/.test(font)) style.fontFamily = 'serif';
          else if (/^cour/.test(font)) style.fontFamily = 'mono';
          else if (daName && !/^(helv|arial)/.test(font) && !/^(zadb|symb)/.test(font)) {
            // Any other font name is an installed font's, kept as it is (a name written by an
            // earlier export has its spaces taken out; the rich text, read later, has them).
            const named = familyFromPdfName(daName.replace(/#([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16))));
            if (named !== 'sans') style.fontFamily = named;
          }
          if (/bold|,b/.test(font)) style.bold = true;
          // Alignment, margin, line height and the rest of the text's layout, as with the raw dictionary.
          Object.assign(style, freeTextStyle(a.ds, a.rc, a.quadding, style.fontSize));
        }
        if (f.type === 'area') style.fillOpacity = 0.2;
      }
      if (style.width === 0 && f.type === 'text' && !style.fill) style.noBox = true;
      const contents = cleanText((r && str(r.Contents)) ?? a.contents);
      const textual = isTextType(f.type) || f.type === 'dimension';
      // A measurement's /Contents is its value as the other tool showed it, not a comment.
      const comment = !textual && !f.measure && contents ? contents : null;
      const m: Markup = {
        id: `pdf-${pageIndex}-${a.index}${found.length > 1 ? `-${k}` : ''}`,
        type: f.type,
        pageIndex,
        points: f.points,
        style,
        ...(textual ? { text: f.text ?? contents } : comment ? { comment } : {}),
        ...(textual && isTextType(f.type) ? richSpans(r, a, f.text ?? contents, style) : {}),
        ...(f.extra ?? {}),
        ...(r && f.measure ? depthOf(r) : {}),
        ...(f.type === 'attachment' && a.file ? { attachment: { name: a.file.name, mime: mimeOf(a.file.name), size: a.file.data.length, data: toBase64(a.file.data) } } : {}),
        status: 'none',
        author: a.author || 'Imported',
        createdAt: now,
        modifiedAt: now,
      };
      const done = finish(m, a, r, found.length > 1 ? k : null, false);
      const shownValue = r ? savedValueText(done, r) : null;
      if (shownValue && done.pdfAnnot) done.pdfAnnot.shownValue = shownValue;
      // Bluebeam writes a count as one annotation per item, grouped: they become one count markup.
      const group = done.type === 'count' && done.points.length === 1 ? done.groupId : undefined;
      const into = group ? counts.get(group) : undefined;
      if (into?.pdfAnnot) {
        into.points.push(done.points[0]!);
        joinCountItem(into, done, a.index);
        return;
      }
      if (group && done.pdfAnnot) {
        done.pdfAnnot.members = [a.index];
        counts.set(group, done);
      }
      markups.push(done);
    });
    // An image markup with no picture would hide the annotation and leave an empty rectangle.
    // Leave that annotation on the page, where its own appearance still draws the picture.
    const idPrefix = `pdf-${pageIndex}-${a.index}`;
    const bare = markups.filter((m) => (m.id === idPrefix || m.id.startsWith(`${idPrefix}-`)) && m.type === 'image' && !m.image);
    if (bare.length) {
      for (const m of bare) {
        const at = markups.indexOf(m);
        if (at >= 0) markups.splice(at, 1);
      }
    } else {
      imported.push(a.index);
    }
  }

  // The annotations of a count's further items are saved with it, and with their replies and states.
  for (const [id, indices] of countItems) {
    const count = ourCounts.get(id)?.markup;
    if (!count) continue;
    for (const index of indices) joinCountItem(count, { pdfAnnot: { index, digest: '', owned: threads.get(index)?.owned } }, index);
  }

  // Popups, replies and states of annotations left as they are (stamps, form fields) stay too.
  const represented = new Set(markups.flatMap((m) => (m.pdfAnnot ? [m.pdfAnnot.index, ...(m.pdfAnnot.members ?? [])] : [])));
  // A group left with one markup (a count's items, merged) is no group.
  const groupSizes = new Map<string, number>();
  for (const m of markups) if (m.groupId) groupSizes.set(m.groupId, (groupSizes.get(m.groupId) ?? 0) + 1);
  for (const m of markups) if (m.groupId && groupSizes.get(m.groupId) === 1) delete m.groupId;
  for (let k = imported.length - 1; k >= 0; k--) {
    const o = owner.get(imported[k]!);
    if (o !== undefined && !represented.has(o)) imported.splice(k, 1);
  }
  // Bluebeam Spaces live on the page, not in /Annots.
  if (page) markups.push(...importSpaces(pageIndex, page, now));
  const vp = page ? importViewports(pageIndex, page) : null;
  if (vp?.scale && page) {
    // Bluebeam shows areas and volumes in the units its measurements' own /Measure says (e.g. m²
    // beside lengths in mm), which can differ from the page's: the most common at this scale wins.
    const common = (key: 'areaUnit' | 'volumeUnit') => {
      const votes = new Map<string, number>();
      for (const r of page.annots) {
        const s = scaleFromMeasure(dict(r?.Measure));
        if (!s || Math.abs(s.metersPerPoint / vp.scale!.metersPerPoint - 1) > 1e-6) continue;
        const u = s[key] ?? (key === 'volumeUnit' ? s.areaUnit : undefined) ?? s.unit;
        // Volume measurements say best how volumes are shown; areas likewise.
        const own = nameOf(r?.IT) === (key === 'volumeUnit' ? 'PolygonVolume' : 'PolygonDimension');
        votes.set(u, (votes.get(u) ?? 0) + (own ? 100 : 1));
      }
      return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] as Scale['unit'] | undefined;
    };
    // With no measurements at this scale, the page scale's own /Measure says (m² beside mm lengths
    // stays m², not the lengths' mm²).
    const areaUnit = common('areaUnit') ?? vp.scale.areaUnit;
    const volumeUnit = common('volumeUnit') ?? vp.scale.volumeUnit ?? vp.scale.areaUnit;
    const s: Scale = { ...vp.scale };
    delete s.areaUnit;
    delete s.volumeUnit;
    if (areaUnit && areaUnit !== s.unit) s.areaUnit = areaUnit;
    if (volumeUnit && volumeUnit !== (s.areaUnit ?? s.unit)) s.volumeUnit = volumeUnit;
    if (s.areaLabel && s.areaLabel.unit !== (s.areaUnit ?? s.unit)) delete s.areaLabel;
    if (s.volumeLabel && s.volumeLabel.unit !== (s.volumeUnit ?? s.areaUnit ?? s.unit)) delete s.volumeLabel;
    // The measurements' own wording for those units, and their angle precision.
    for (const r of page.annots) {
      const own = scaleFromMeasure(dict(r?.Measure));
      if (!own) continue;
      if (own.areaLabel?.unit === (s.areaUnit ?? s.unit)) s.areaLabel ??= own.areaLabel;
      if (own.volumeLabel?.unit === (s.volumeUnit ?? s.areaUnit ?? s.unit)) s.volumeLabel ??= own.volumeLabel;
      if (own.anglePrecision !== undefined) s.anglePrecision ??= own.anglePrecision;
    }
    vp.scale = s;
  }
  if (page) {
    for (const m of markups) {
      const r = m.pdfAnnot && !m.pdfAnnot.space ? page.annots[m.pdfAnnot.index] : null;
      const own = r && ownMeasureScale(m, r, scaleOfMarkup(m, vp?.scale ?? DEFAULT_SCALE, vp?.viewports ?? []));
      if (own) m.measureScale = own;
    }
  }
  // A markup whose text was changed elsewhere is saved afresh, so its appearance and our copy agree again.
  for (const m of markups) if (m.pdfAnnot) m.pdfAnnot.digest = redraw.has(m) ? '' : markupDigest(m);
  return {
    markups,
    links,
    imported,
    ...(vp?.scale ? { scale: vp.scale } : {}),
    ...(vp?.viewports.length ? { viewports: vp.viewports } : {}),
    ...(statuses.size ? { statuses: [...statuses].map(([name, model]) => ({ name, model })) } : {}),
  };
}

/** Bluebeam's /Depth, in the unit its /DepthUnit names, as a measurement's depth in meters. */
function depthOf(r: PdfDictValue): { depth?: number } {
  const depth = num(r.Depth);
  const unit = unitOf(str(dict(arr(r.DepthUnit)[0])?.U));
  return depth && depth > 0 && unit ? { depth: depth * METERS_PER_UNIT[unit] } : {};
}

/** Adds the annotation at `index` to a count as one of its items, with what that annotation owns. */
function joinCountItem(count: Markup, item: Pick<Markup, 'pdfAnnot' | 'replies'>, index: number) {
  const link = count.pdfAnnot!;
  link.members = [...(link.members ?? [link.index]), index];
  const owned = item.pdfAnnot?.owned;
  if (owned?.length) link.owned = [...(link.owned ?? []), ...owned];
  const have = new Set((count.replies ?? []).map((r) => r.id));
  const replies = (item.replies ?? []).filter((r) => !have.has(r.id));
  if (replies.length) count.replies = [...(count.replies ?? []), ...replies];
}

interface Found {
  type: MarkupType;
  points: Point[];
  filled: boolean;
  /** Style set from the annotation's own values, over the PDFium-derived defaults. */
  style?: Partial<MarkupStyle>;
  /** Other markup fields (holes, bulges, image, text). */
  extra?: Partial<Markup>;
  text?: string;
  /** A measurement: /Contents holds its value, not a comment. */
  measure?: boolean;
}

/** Markup shapes for a foreign annotation, or none when it has no editable equivalent. */
function toMarkups(a: ImportableAnnotation): Found[] {
  const r = a.rect;
  // Box shapes: the rect includes half the border on each side.
  const inset = a.borderWidth / 2;
  const box: Point[] = [
    [r.x + inset, r.y + inset],
    [r.x + r.w - inset, r.y + r.h - inset],
  ];
  switch (a.subtype) {
    case 'Line':
      return a.line ? [{ type: a.intent === 'LineDimension' ? 'length' : a.intent === 'LineArrow' ? 'arrow' : 'line', points: a.line.map((p) => [p[0], p[1]] as Point), filled: false }] : [];
    case 'Square':
      // Bluebeam's image tool is a square whose picture lives in the appearance. Without the raw
      // dictionary the border is all PDFium's subtype says, so keep the rendered picture instead.
      if (a.intent === 'SquareImage') {
        return [{ type: 'image', points: a.picture ? [[r.x, r.y], [r.x + r.w, r.y + r.h]] : box, filled: false, ...(a.picture ? { style: { width: 0 }, extra: { image: a.picture } } : {}) }];
      }
      return [{ type: 'rect', points: box, filled: true }];
    case 'Circle':
      return [{ type: 'ellipse', points: box, filled: true }];
    case 'Polygon':
      if (a.vertices.length < 3) return [];
      if (a.cloudy || a.intent === 'PolygonCloud') return [{ type: 'cloud', points: bounds(a.vertices), filled: true }];
      return [{ type: a.intent === 'PolygonDimension' ? 'area' : 'polygon', points: a.vertices.map((p) => [p[0], p[1]] as Point), filled: true }];
    case 'PolyLine':
      if (a.vertices.length < 2) return [];
      return [{ type: a.intent === 'PolyLineDimension' ? 'polylength' : 'polyline', points: a.vertices.map((p) => [p[0], p[1]] as Point), filled: false }];
    case 'Text':
      return [{ type: 'note', points: [[r.x, r.y], [r.x + r.w, r.y + r.h]], filled: true }];
    case 'Ink': {
      // A multiplied or translucent, wide ink stroke is a highlighter.
      const type: MarkupType = a.multiply || (a.opacity < 0.8 && a.borderWidth >= 6) ? 'highlighter' : 'pen';
      return a.ink.filter((path) => path.length >= 2).map((path) => ({ type, points: path.map((p) => [p[0], p[1]] as Point), filled: false }));
    }
    case 'Highlight':
    case 'Underline':
    case 'StrikeOut':
    case 'Squiggly': {
      // Each marked line as two opposite corners, as text markups drawn here keep them.
      const lines = (a.quads ?? []).map(bounds).flat();
      if (!lines.length) return [];
      const type = ({ Highlight: 'textHighlight', Underline: 'underline', StrikeOut: a.intent === 'StrikeOutTextEdit' ? 'replaceText' : 'strikeout', Squiggly: 'squiggly' } as const)[a.subtype];
      return [{ type, points: lines, filled: false }];
    }
    case 'FileAttachment':
      return [{ type: 'attachment', points: [[r.x, r.y], [r.x + r.w, r.y + r.h]], filled: true, ...(a.picture ? { style: { fill: null, width: 0 }, extra: { image: a.picture } } : {}) }];
    case 'FreeText':
      return [{ type: a.intent === 'FreeTextTypeWriter' ? 'typewriter' : 'text', points: box, filled: a.intent !== 'FreeTextTypeWriter' }];
    default:
      return [];
  }
}

function bounds(pts: readonly (readonly [number, number])[]): Point[] {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [
    [Math.min(...xs), Math.min(...ys)],
    [Math.max(...xs), Math.max(...ys)],
  ];
}

/** A dash pattern (in multiples of the line width) as the nearest of our line styles. */
function dashOf(d: number[], width: number): LineDash | undefined {
  if (!d.length) return undefined;
  const w = Math.max(width, 0.5);
  if (d.length >= 6) return 'dashDotDot';
  if (d.length >= 4) return 'dashDot';
  const on = d[0]! / w;
  if (on <= 1.5) return 'dotted';
  if (on >= 6) return 'longDash';
  return 'dashed';
}

/** How far a point is from a box given by two opposite corners (0 inside it). */
function distanceToBox(p: Point, [a, b]: Point[]): number {
  const dx = Math.max(Math.min(a![0], b![0]) - p[0], 0, p[0] - Math.max(a![0], b![0]));
  const dy = Math.max(Math.min(a![1], b![1]) - p[1], 0, p[1] - Math.max(a![1], b![1]));
  return Math.hypot(dx, dy);
}

/**
 * A Bluebeam callout's leaders in user space, each from its arrow tip to the box. /CL is one; /CLEx
 * holds further arrow tips, which share its knee unless /BsiCLAux gives every leader whole (then
 * /CL may pair one leader's tip with another's knee).
 */
function calloutPaths(r: PdfDictValue): Point[][] {
  const pairs = (v: PdfValue | undefined): Point[] => {
    const n = nums(v);
    return Array.from({ length: Math.floor(n.length / 2) }, (_, i): Point => [n[2 * i]!, n[2 * i + 1]!]);
  };
  const cl = pairs(r.CL);
  const extra = pairs(r.CLEx);
  if (cl.length < 2 || !extra.length) return [cl];
  const whole = Array.isArray(r.BsiCLAux) ? r.BsiCLAux.map(pairs).filter((p) => p.length >= 2) : [];
  const tips = [cl[0]!, ...extra];
  // Another tool may move the tips and leave /BsiCLAux behind.
  const current = whole.length === tips.length && tips.every((t) => whole.some((p) => Math.hypot(p[0]![0] - t[0], p[0]![1] - t[1]) < 0.1));
  return current ? whole : [cl, ...extra.map((t) => [t, ...cl.slice(1)])];
}

/**
 * Markup shapes from an annotation's raw dictionary: every geometric and stylistic detail other
 * tools (Bluebeam Revu in particular) record, in page space.
 */
/** How far a point is from the outline of a box given by two opposite corners (zero on it, positive inside or out). */
function distanceToEdge(p: Point, box: Point[]): number {
  const [a, b] = [box[0]!, box[1]!];
  const inside = p[0] >= a[0] && p[0] <= b[0] && p[1] >= a[1] && p[1] <= b[1];
  if (!inside) return distanceToBox(p, box);
  return Math.min(p[0] - a[0], b[0] - p[0], p[1] - a[1], b[1] - p[1]);
}

function fromRaw(a: ImportableAnnotation, r: PdfDictValue, toPage: (x: number, y: number) => Point, extras: PdfExtras, pageIndex: number): Found[] {
  const intent = nameOf(r.IT) ?? a.intent;
  const rect = nums(r.Rect);
  const rd = nums(r.RD);
  const bs = dict(r.BS);
  const width = num(bs?.W) ?? (nums(r.Border)[2] ?? a.borderWidth);
  const color = colorHex(r.C);
  const interior = colorHex(r.IC);
  const ds = str(r.DS);
  const nbMargin = num(r.NBTextMargin);
  const daSize = daFont(str(r.DA) ?? a.da).size || undefined;
  const textStyle: Partial<MarkupStyle> =
    a.subtype === 'FreeText' ? freeTextStyle(ds, str(r.RC), num(r.Q), daSize) : ds ? parseDefaultStyle(ds, daSize) : {};
  // Our exact padding, trusted only while it agrees with the /DS margin written beside it: another reader that edited /DS leaves it stale.
  if (typeof nbMargin === 'number' && nbMargin >= 0 && nbMargin <= 51 && textStyle.textMargin !== undefined && Math.abs(textStyle.textMargin - Math.max(1, nbMargin)) < 1e-6) textStyle.textMargin = nbMargin;
  const daColor = daTextColor(str(r.DA) ?? a.da);
  const fillOpacity = num(r.FillOpacity);
  const dash = nameOf(bs?.S) === 'D' ? dashOf(nums(bs?.D).length ? nums(bs?.D) : [3], width) : undefined;
  const customLine = readLineStyle(r.LineStyle, r.LineStyleName);
  const dashArray = nameOf(bs?.S) === 'D' ? (nums(bs?.D).length ? nums(bs?.D) : [3]).map((n) => Math.max(n, 0)) : [];
  const exact = dashArray.some((n) => n > 0) ? { dashArray } : {};
  const base: Partial<MarkupStyle> = {
    ...(color ? { stroke: color } : {}),
    width,
    ...(dash ? { dash } : {}),
    ...exact,
    ...(customLine ? { lineStyle: customLine } : {}),
  };
  const le = (() => {
    const v = r.LE;
    const names = Array.isArray(v) ? v.map(nameOf) : [nameOf(v)];
    return names.map((n) => lineEndingOf(n, !!interior));
  })();
  const caps = le.length >= 2 ? { startCap: le[0]!, endCap: le[1]! } : le[0] && le[0] !== 'none' ? { startCap: le[0] } : {};
  const verts = pagePoints(nums(r.Vertices), toPage);
  // The annotation's own box: Rect less its /RD insets (left, top, right, bottom).
  const innerBox = (insets: number[] = rd): Point[] => {
    if (rect.length < 4) return [[a.rect.x, a.rect.y], [a.rect.x + a.rect.w, a.rect.y + a.rect.h]];
    const [l, t, rr, b] = insets.length === 4 ? insets : [width / 2, width / 2, width / 2, width / 2];
    const p = toPage(rect[0]! + l!, rect[1]! + b!);
    const q = toPage(rect[2]! - rr!, rect[3]! - t!);
    return [
      [Math.min(p[0], q[0]), Math.min(p[1], q[1])],
      [Math.max(p[0], q[0]), Math.max(p[1], q[1])],
    ];
  };
  // A Square or Circle's /Rect less /RD is the outer edge of its border, and Revu draws the middle
  // of the line half its width further in. (Without /RD, `innerBox` and `turnedBox` take that half.)
  const borderMiddle = rd.length === 4 ? rd.map((v) => v + width / 2) : rd;
  // Bluebeam's turned box: /Rotation is clockwise degrees, /Rect the turned box's bounds, and the
  // appearance's /BBox the box before turning (about the same centre). Both lie in user space, so
  // the box turns with the sheet too. Text reads along user x turned by the annotation's own
  // /Rotate (Revu sets it to the sheet's turn to keep a text box upright there, and leaves it 0 when
  // the text turned with the sheet); in user space that text box has width and height swapped.
  // `text`: the turn counts even without /Rotation, since which way the words run matters.
  // How far the sheet turns user space on the page: user x as a page-space vector.
  const pageTurn = (() => {
    const o = toPage(0, 0);
    const ux = toPage(1, 0);
    return (Math.atan2(ux[1] - o[1], ux[0] - o[0]) * 180) / Math.PI;
  })();
  /** The turn Revu drew a box at on the page (see `turnedBox`), and the annotation's own /Rotate counted in it. */
  const boxTurn = (text: boolean): { rotation: number; own: number } => {
    const own = text ? (((num(r.Rotate) ?? 0) % 360) + 360) % 360 : 0;
    const turn = (((num(r.Rotation) ?? 0) + pageTurn - own) % 360 + 360) % 360;
    const rotation = (Math.round(turn * 1e6) / 1e6) % 360;
    return { rotation, own };
  };
  const turnedBox = (insets: number[], text = false): { points: Point[]; rotation: number } | null => {
    if (rect.length !== 4) return null;
    const turn = num(r.Rotation) ?? 0;
    const turned = turn % 360 !== 0;
    if (!turned && !text) return null;
    const ab = turned ? nums(r.APBBox) : rect;
    if (ab.length !== 4) return null;
    const ins = insets.length === 4 ? insets : [width / 2, width / 2, width / 2, width / 2];
    const bw = Math.abs(ab[2]! - ab[0]!) - ins[0]! - ins[2]!;
    const bh = Math.abs(ab[3]! - ab[1]!) - ins[1]! - ins[3]!;
    if (!(bw > 0 && bh > 0)) return null;
    const { rotation, own } = boxTurn(text);
    // Upright and unturned: the plain box already says it all.
    if (!turned && rotation === 0) return null;
    const [w, h] = own % 180 ? [bh, bw] : [bw, bh];
    const c = toPage((rect[0]! + rect[2]!) / 2, (rect[1]! + rect[3]!) / 2);
    return { points: [[c[0] - w / 2, c[1] - h / 2], [c[0] + w / 2, c[1] + h / 2]], rotation };
  };
  /**
   * An image without /Rotation can still be drawn a quarter turn round: it turned with its sheet, or
   * was placed on a turned one. Only its appearance's matrix says which way up the picture is (the
   * user-space directions of its right and top, `APImageAxes`).
   */
  const quarterTurnedImage = (): { points: Point[]; rotation: number } | null => {
    const axes = nums(r.APImageAxes);
    if (axes.length !== 4 || (num(r.Rotation) ?? 0) % 360 !== 0) return null;
    const o = toPage(0, 0);
    const right = toPage(axes[0]!, axes[1]!);
    const top = toPage(axes[2]!, axes[3]!);
    const [rx, ry] = [right[0] - o[0], right[1] - o[1]];
    const [tx, ty] = [top[0] - o[0], top[1] - o[1]];
    const degrees = (Math.atan2(ry, rx) * 180) / Math.PI;
    const quarter = Math.round(degrees / 90);
    // Not mirrored or sheared (page y runs down, so the top is a quarter turn anticlockwise of right).
    const square = rx * ty - ry * tx < 0 && Math.abs(rx * tx + ry * ty) < 0.01 * Math.hypot(rx, ry) * Math.hypot(tx, ty);
    const rotation = (((quarter % 4) + 4) % 4) * 90;
    if (!square || Math.abs(degrees - quarter * 90) > 0.5 || !rotation) return null;
    const [p, q] = innerBox() as [Point, Point];
    const c: Point = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    // On its side the picture's width runs down the page.
    const [w, h] = rotation % 180 ? [q[1] - p[1], q[0] - p[0]] : [q[0] - p[0], q[1] - p[1]];
    return { points: [[c[0] - w / 2, c[1] - h / 2], [c[0] + w / 2, c[1] + h / 2]], rotation };
  };
  const labelStyle: Partial<MarkupStyle> = {
    ...(textStyle.fontSize ? { fontSize: textStyle.fontSize } : {}),
    ...(textStyle.fontFamily ? { fontFamily: textStyle.fontFamily } : {}),
    ...(textStyle.textColor && textStyle.textColor !== color ? { textColor: textStyle.textColor } : {}),
  };
  const measured = !!dict(r.Measure);
  // In Bluebeam, /CA is line opacity and /FillOpacity is an independent fill opacity (not multiplied by /CA).
  const splitOpacity = interior && fillOpacity !== null && a.opacity < 1 ? { opacity: 1, strokeOpacity: a.opacity } : {};
  const fill = interior ? { fill: interior, ...splitOpacity, ...(fillOpacity !== null && fillOpacity < 1 ? { fillOpacity } : {}) } : { fill: null };
  /**
   * Bluebeam /Curves: per curved vertex, its index and two Bézier handles (the one before it, the
   * one after). Segment i runs from vertex i (its after handle) to vertex i + 1 (its before handle);
   * a vertex without handles is a sharp corner.
   */
  const handles = (curves: number[], pts: Point[]) => {
    const h = pts.map((p) => ({ before: p, after: p }));
    for (let i = 0; i + 4 < curves.length; i += 5) {
      const k = curves[i]!;
      if (h[k]) h[k] = { before: toPage(curves[i + 1]!, curves[i + 2]!), after: toPage(curves[i + 3]!, curves[i + 4]!) };
    }
    return h;
  };
  const segmentCurve = (curves: number[], pts: Point[], closed: boolean) => {
    const h = handles(curves, pts);
    const n = closed ? pts.length : pts.length - 1;
    return Array.from({ length: Math.max(0, n) }, (_, i) => {
      const p = pts[i]!;
      const q = pts[(i + 1) % pts.length]!;
      const c1 = h[i]!.after;
      const c2 = h[(i + 1) % pts.length]!.before;
      const straight = c1 === p && c2 === q;
      return { p, q, c1, c2, straight };
    });
  };
  /** Exact cubic Bézier control pairs `[c1, c2]` for curved segments (null where straight). */
  const cubicCurves = (curves: number[], pts: Point[], closed: boolean): (CubicCurve | null)[] | undefined => {
    if (!curves.length) return undefined;
    const out = segmentCurve(curves, pts, closed).map(({ c1, c2, straight }): CubicCurve | null => (straight ? null : [c1, c2]));
    return out.some(Boolean) ? out : undefined;
  };
  /** Bulges for a path's curved segments (each Bézier read as the circular arc through its middle). */
  const bulges = (curves: number[], pts: Point[], closed: boolean): number[] | undefined => {
    if (!curves.length) return undefined;
    const out = segmentCurve(curves, pts, closed).map(({ p, q, c1, c2, straight }) =>
      straight ? 0 : bulgeThrough(p, q, [(p[0] + 3 * c1[0] + 3 * c2[0] + q[0]) / 8, (p[1] + 3 * c1[1] + 3 * c2[1] + q[1]) / 8]),
    );
    return out.some(Boolean) ? out : undefined;
  };
  switch (a.subtype) {
    case 'FreeText': {
      const text = textStyle.textColor ?? daColor ?? color ?? '#000000';
      // FreeText /C is the box's background; the text colour also draws the border and leader.
      const style: Partial<MarkupStyle> = {
        ...textStyle,
        stroke: text,
        width,
        fill: color,
        ...(color && fillOpacity !== null && fillOpacity < 1 ? { fillOpacity } : {}),
        ...(dash ? { dash } : {}),
        ...exact,
      };
      delete style.textColor;
      if (text !== style.stroke) style.textColor = text;
      if (!textStyle.fontSize) style.fontSize = daFont(str(r.DA) ?? a.da).size || 12;
      let box = innerBox();
      /**
       * A callout Revu drew turned (its text running along user x turned by its own /Rotate, as a text
       * box's does, plus any /Rotation): its box before the turn, about the same middle, and the turn.
       * `b` is the box /RD gives on the page; its user-space width and height are the unturned box's.
       */
      const turnedCallout = (b: Point[]): { points: Point[]; centre: Point; rotation: number } | null => {
        const { rotation, own } = boxTurn(true);
        if (!rotation) return null;
        const [p, q] = b as [Point, Point];
        const centre: Point = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
        const [pw, ph] = [Math.abs(q[0] - p[0]), Math.abs(q[1] - p[1])];
        const [bw, bh] = Math.round(pageTurn / 90) % 2 ? [ph, pw] : [pw, ph];
        const [w, h] = own % 180 ? [bh, bw] : [bw, bh];
        return { points: [[centre[0] - w / 2, centre[1] - h / 2], [centre[0] + w / 2, centre[1] + h / 2]], centre, rotation };
      };
      if (intent === 'FreeTextCallout') {
        // Each leader from its arrow tip to the box, in user space.
        let leaders = calloutPaths(r);
        if (leaders[0]!.length >= 2) {
          const ending = lineEndingOf(nameOf(r.LE), true);
          const userEnd = leaders[0]![leaders[0]!.length - 1]!;
          // Revu's own turn (/Rotation): /CL and /RD describe the callout before it, inside the
          // appearance's /BBox, and the appearance's /Matrix turns all of it about the middle of /Rect.
          const spun = (() => {
            const [a, b] = nums(r.APMatrix);
            const bbox = nums(r.APBBox);
            const degrees = num(r.Rotation) ?? 0;
            if (a === undefined || b === undefined || bbox.length !== 4 || rect.length !== 4 || degrees % 360 === 0) return null;
            // An appearance drawn already turned has an unturned /Matrix, and /CL as the page shows it.
            if (Math.abs(a - 1) < 1e-4 && Math.abs(b) < 1e-4) return null;
            const inset = (i: number[]): Point[] => {
              const [l, t, rr, bt] = i.length === 4 ? i : [0, 0, 0, 0];
              return [[bbox[0]! + l!, bbox[1]! + bt!], [bbox[2]! - rr!, bbox[3]! - t!]];
            };
            const [plain, flipped] = [inset(rd), inset(rd.length === 4 ? [rd[0]!, rd[3]!, rd[2]!, rd[1]!] : rd)];
            const [lo, hi] = distanceToEdge(userEnd, flipped) <= distanceToEdge(userEnd, plain) ? flipped : plain;
            // Clockwise in user space (y up).
            const spin = (p: Point) => rotatePoint(p, [(rect[0]! + rect[2]!) / 2, (rect[1]! + rect[3]!) / 2], -degrees);
            const centre = toPage(...spin([(lo![0] + hi![0]) / 2, (lo![1] + hi![1]) / 2]));
            const { rotation, own } = boxTurn(true);
            const [bw, bh] = [hi![0] - lo![0], hi![1] - lo![1]];
            const [w, h] = own % 180 ? [bh, bw] : [bw, bh];
            const points: Point[] = [[centre[0] - w / 2, centre[1] - h / 2], [centre[0] + w / 2, centre[1] + h / 2]];
            leaders = leaders.map((l) => l.map(spin));
            return { points, centre, rotation };
          })();
          const paged = leaders.map((l) => l.map((p) => toPage(...p)));
          // Bluebeam writes /RD's second and fourth insets the other way up from the PDF
          // specification's wording (bottom, then top); its leader ends at the box, so the reading
          // that puts the box beside the leader's end is the one meant.
          if (!spun && rd.length === 4 && Math.abs(rd[1]! - rd[3]!) > 0.5) {
            const flipped = innerBox([rd[0]!, rd[3]!, rd[2]!, rd[1]!]);
            const end = paged[0]![paged[0]!.length - 1]!;
            // The leader ends on the box's edge (the turned box's, when turned): the reading it lies nearer
            // to is the one meant (a tie, as when the end sits inside both, goes to Bluebeam's own way up).
            const gap = (b: Point[]) => {
              const t = turnedCallout(b);
              return t ? distanceToEdge(rotatePoint(end, t.centre, -t.rotation), t.points) : distanceToEdge(end, b);
            };
            if (gap(flipped) <= gap(box)) box = flipped;
          }
          // A callout without a border still draws its leader (Bluebeam: at one point); its box keeps its fill.
          // A turned callout's points are kept in its box's own frame: the box before the turn about
          // its middle, and the leader turned back with it (so its tip stays where Revu drew it).
          const turned = spun ?? turnedCallout(box);
          if (turned) box = turned.points;
          // A three-point leader (tip, knee, end): the model lands its last stretch square on the box
          // edge the end touches, so level the knee with the end to keep the end where it was drawn.
          const [first, ...others] = paged.map((path): [Point, Point] => {
            const lead = turned ? path.map((p) => rotatePoint(p, turned.centre, -turned.rotation)) : path;
            let knee = lead[1]!;
            if (lead.length >= 3) {
              const end = lead[lead.length - 1]!;
              const [lo, hi] = [box[0]!, box[1]!];
              const eps = 0.5;
              const inY = end[1] >= lo[1] - eps && end[1] <= hi[1] + eps;
              const inX = end[0] >= lo[0] - eps && end[0] <= hi[0] + eps;
              if (inY && (Math.abs(end[0] - lo[0]) <= eps || Math.abs(end[0] - hi[0]) <= eps)) knee = [knee[0], end[1]];
              else if (inX && (Math.abs(end[1] - lo[1]) <= eps || Math.abs(end[1] - hi[1]) <= eps)) knee = [end[0], knee[1]];
            }
            return [lead[0]!, knee];
          });
          const leader = width > 0 ? {} : { width: 1, ...(color ? { borderless: true } : { noBox: true }) };
          return [{ type: 'callout', points: [...first!, box[0]!, box[1]!, ...others.flat()], filled: true, style: { ...style, ...leader, startCap: ending, endCap: 'none' }, ...(turned?.rotation ? { extra: { rotation: turned.rotation } } : {}) }];
        }
      }
      if (intent === 'FreeTextTypeWriter') {
        const turned = turnedBox(rd, true);
        return [{ type: 'typewriter', points: turned?.points ?? box, filled: false, style: { ...style, width: 0, fill: null }, ...(turned?.rotation ? { extra: { rotation: turned.rotation } } : {}) }];
      }
      if (r.Flag !== undefined || str(r.Subj) === 'Flag') {
        // Bluebeam's flag: its point fills /RD's wide left inset; the box keeps the other margins.
        // The smallest inset is the margin (Revu's upright flag on a turned sheet has the wide one on top).
        const margin = rd.length === 4 ? Math.min(...rd) : 0;
        const turned = turnedBox([margin, margin, margin, margin], true);
        if (turned) {
          // Ours turns about its text, right of the point: start the box where that lands it on Revu's.
          const [p, q] = turned.points as [Point, Point];
          const half = flagTip({ x: p[0], y: p[1], w: q[0] - p[0], h: q[1] - p[1] }) / 2;
          const a = (turned.rotation * Math.PI) / 180;
          const dx = half * Math.cos(a) - half;
          const dy = half * Math.sin(a);
          const points: Point[] = [[p[0] + dx, p[1] + dy], [q[0] + dx, q[1] + dy]];
          return [{ type: 'flagLabel', points, filled: true, style, extra: { rotation: turned.rotation } }];
        }
        const full = rect.length === 4 ? [toPage(rect[0]! + margin, rect[1]! + margin), toPage(rect[2]! - margin, rect[3]! - margin)] : box;
        const flag: Point[] = [
          [Math.min(full[0]![0], full[1]![0]), Math.min(full[0]![1], full[1]![1])],
          [Math.max(full[0]![0], full[1]![0]), Math.max(full[0]![1], full[1]![1])],
        ];
        return [{ type: 'flagLabel', points: flag, filled: true, style }];
      }
      const turned = turnedBox(rd, true);
      if (turned) return [{ type: 'text', points: turned.points, filled: !!color, style, ...(turned.rotation ? { extra: { rotation: turned.rotation } } : {}) }];
      return [{ type: 'text', points: box, filled: !!color, style }];
    }
    case 'Ink': {
      const multiply = a.multiply || nameOf(r.BM) === 'Multiply';
      const type: MarkupType = multiply || (a.opacity < 0.8 && width >= 6) ? 'highlighter' : 'pen';
      const paths = arr(r.InkList).map((p) => pagePoints(nums(p), toPage)).filter((p) => p.length >= 2);
      return paths.map((points) => ({ type, points, filled: false, style: base }));
    }
    case 'Line': {
      const l = pagePoints(nums(r.L), toPage);
      if (l.length < 2) return [];
      const points = l.slice(0, 2);
      // /LL offsets the dimension line to the left of its direction in user space; ours is a signed
      // offset along the page-space normal, so map a point on the offset line across.
      const leader = (() => {
        const ll = num(r.LL);
        const u = nums(r.L);
        if (!ll || u.length < 4) return {};
        const [x0, y0, x1, y1] = u as [number, number, number, number];
        const d = Math.hypot(x1 - x0, y1 - y0) || 1;
        const off = toPage((x0 + x1) / 2 - ((y1 - y0) / d) * ll, (y0 + y1) / 2 + ((x1 - x0) / d) * ll);
        const [a, b] = points as [Point, Point];
        const pd = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        const n: Point = [-(b[1] - a[1]) / pd, (b[0] - a[0]) / pd];
        const side = Math.sign((off[0] - (a[0] + b[0]) / 2) * n[0] + (off[1] - (a[1] + b[1]) / 2) * n[1]);
        return { leader: side * Math.abs(ll) };
      })();
      if (intent === 'LineDimension' && measured) return [{ type: 'length', points, filled: false, measure: true, style: { ...base, ...caps, ...labelStyle, ...leader } }];
      if (intent === 'LineDimension') return [{ type: 'dimension', points, filled: false, style: { ...base, ...caps, ...labelStyle, ...leader } }];
      return [{ type: intent === 'LineArrow' ? 'arrow' : 'line', points, filled: false, style: { ...base, ...fill, ...caps } }];
    }
    case 'Square': {
      const embedded = extras.images.get(refNum(r.Image) ?? -1);
      const shot = extras.appearances?.get(`${pageIndex}:${a.index}`);
      const image = embedded ?? shot;
      if (intent === 'SquareImage' || embedded) {
        // The embedded photo sits inside the border. A snapshot of the appearance already includes it.
        // A snapshot pictures the turned appearance in its bounds, so only the embedded photo turns.
        const turned = embedded ? (turnedBox(rd) ?? quarterTurnedImage()) : null;
        const points: Point[] = turned ? turned.points : embedded ? innerBox() : [[a.rect.x, a.rect.y], [a.rect.x + a.rect.w, a.rect.y + a.rect.h]];
        const extra = { ...(image ? { image } : {}), ...(turned?.rotation ? { rotation: turned.rotation } : {}) };
        // The appearance's picture is already as faded as the annotation: fading it again would double it.
        return [{ type: 'image', points, filled: false, style: { ...base, fill: null, ...(embedded ? {} : { width: 0, ...(shot ? { opacity: 1 } : {}) }) }, ...(Object.keys(extra).length ? { extra } : {}) }];
      }
      const turned = turnedBox(borderMiddle);
      if (turned) return [{ type: 'rect', points: turned.points, filled: true, style: { ...base, ...fill }, ...(turned.rotation ? { extra: { rotation: turned.rotation } } : {}) }];
      return [{ type: 'rect', points: innerBox(borderMiddle), filled: true, style: { ...base, ...fill } }];
    }
    case 'Circle': {
      /**
       * Bluebeam's turned arc (/Rotation, clockwise degrees): the ellipse is the box before turning
       * (the appearance's /BBox) less /RD, about the middle of /Rect, turned; the arc runs from
       * /Angle1 to /Angle2 on it. Ours keeps the box before turning and the turn, with the angles
       * measured on that box.
       */
      const arcTurned = (): Found | null => {
        const turned = turnedBox(borderMiddle);
        const ab = nums(r.APBBox);
        if (!turned || ab.length !== 4 || rect.length !== 4) return null;
        const [l, t, rr, bt] = borderMiddle.length === 4 ? borderMiddle : [width / 2, width / 2, width / 2, width / 2];
        const urx = (Math.abs(ab[2]! - ab[0]!) - l! - rr!) / 2;
        const ury = (Math.abs(ab[3]! - ab[1]!) - t! - bt!) / 2;
        const ucx = (rect[0]! + rect[2]!) / 2;
        const ucy = (rect[1]! + rect[3]!) / 2;
        const th = (-(num(r.Rotation) ?? 0) * Math.PI) / 180;
        // A point on the turned ellipse, on the page. Bluebeam's /Angle1 and /Angle2 are polar angles
        // from the centre, so convert to parametric angle on the ellipse (urx, ury).
        const on = (deg: number): Point => {
          const rad = (deg * Math.PI) / 180;
          const a = Math.atan2(urx * Math.sin(rad), ury * Math.cos(rad));
          const x = urx * Math.cos(a);
          const y = ury * Math.sin(a);
          return toPage(ucx + x * Math.cos(th) - y * Math.sin(th), ucy + x * Math.sin(th) + y * Math.cos(th));
        };
        // Its angle on our box before the turn, counter-clockwise from east as on paper.
        const [p0, p1] = turned.points as [Point, Point];
        const c: Point = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2];
        const hx = Math.abs(p1[0] - p0[0]) / 2 || 1;
        const hy = Math.abs(p1[1] - p0[1]) / 2 || 1;
        const angle = (deg: number) => {
          const u = rotatePoint(on(deg), c, -turned.rotation);
          return ((((Math.atan2(-(u[1] - c[1]) / hy, (u[0] - c[0]) / hx) * 180) / Math.PI) % 360) + 360) % 360;
        };
        const arcAngles: [number, number] = [angle(num(r.Angle1) ?? 0), angle(num(r.Angle2) ?? 360)];
        return { type: 'ellipticalArc', points: turned.points, filled: false, style: { ...base, ...caps }, extra: { arcAngles, ...(turned.rotation ? { rotation: turned.rotation } : {}) } };
      };
      // A diameter measures the whole of /Rect less /RD, so it keeps that box.
      const [p, q] = innerBox(intent === 'CircleDimension' ? rd : borderMiddle) as [Point, Point];
      const cx = (p[0] + q[0]) / 2;
      const cy = (p[1] + q[1]) / 2;
      if (intent === 'CircleArc') {
        const turnedArc = arcTurned();
        if (turnedArc) return [turnedArc];
        // Bluebeam's arc: part of the ellipse inside Rect less /RD, from /Angle1 to /Angle2 (in user
        // space). Each angle's point on the ellipse gives the same angle on the page's ellipse.
        const box = rect.length === 4 ? rect : null;
        const [l, t, rr, bt] = borderMiddle.length === 4 ? borderMiddle : [width / 2, width / 2, width / 2, width / 2];
        const angles = ([num(r.Angle1) ?? 0, num(r.Angle2) ?? 360] as const).map((deg) => {
          if (!box) return deg;
          const ucx = (box[0]! + l! + box[2]! - rr!) / 2;
          const ucy = (box[1]! + bt! + box[3]! - t!) / 2;
          const urx = (box[2]! - rr! - box[0]! - l!) / 2;
          const ury = (box[3]! - t! - box[1]! - bt!) / 2;
          const rad = (deg * Math.PI) / 180;
          const param = Math.atan2(urx * Math.sin(rad), ury * Math.cos(rad));
          const u = toPage(ucx + urx * Math.cos(param), ucy + ury * Math.sin(param));
          const prx = (q[0] - p[0]) / 2 || 1;
          const pry = (q[1] - p[1]) / 2 || 1;
          return ((((Math.atan2(-(u[1] - cy) / pry, (u[0] - cx) / prx) * 180) / Math.PI) % 360) + 360) % 360;
        }) as [number, number];
        return [{ type: 'ellipticalArc', points: [p, q], filled: false, style: { ...base, ...caps }, extra: { arcAngles: angles } }];
      }
      if (intent === 'CircleDimension') {
        const radius = (q[0] - p[0] + q[1] - p[1]) / 4;
        return [{ type: 'diameter', points: [[cx - radius, cy], [cx + radius, cy]], filled: false, measure: true, style: { ...base, ...fill, ...labelStyle } }];
      }
      const turned = turnedBox(borderMiddle);
      if (turned) return [{ type: 'ellipse', points: turned.points, filled: true, style: { ...base, ...fill }, ...(turned.rotation ? { extra: { rotation: turned.rotation } } : {}) }];
      return [{ type: 'ellipse', points: [p, q], filled: true, style: { ...base, ...fill } }];
    }
    case 'Polygon': {
      if (verts.length < 2) return [];
      if (intent === 'PolygonCount') {
        const b = bounds(verts);
        const centre: Point = [(b[0]![0] + b[1]![0]) / 2, (b[0]![1] + b[1]![1]) / 2];
        const r0 = Math.max(b[1]![0] - b[0]![0], b[1]![1] - b[0]![1]) / 2;
        const shape = COUNT_STYLE_FROM_PDF[nameOf(r.CountStyle) ?? ''] ?? 'circle';
        // The vertices say which way up the marker is: one that turned with its sheet has no other record of it.
        const markerRotation = countMarkerTurn(shape, verts);
        const picture = isCustomCount(r) ? extras.appearances?.get(`${pageIndex}:${a.index}`) : undefined;
        if (picture && a.rect.w > 0 && a.rect.h > 0) {
          const countSymbol = { id: `pdf-count-${pageIndex}-${a.index}`, name: str(r.Subj) || 'Custom Symbol', image: picture, aspect: Math.round((a.rect.w / a.rect.h) * 1000) / 1000 };
          return [{ type: 'count', points: [centre], filled: true, measure: true, style: { ...base, opacity: 1, fill: interior ?? color, arcRadius: Math.max(a.rect.w, a.rect.h) / 2, countSymbol, showLabel: false, ...labelStyle } }];
        }
        // Bluebeam shows each count item's marker without a label.
        return [{ type: 'count', points: [centre], filled: true, measure: true, style: { ...base, fill: interior ?? color, arcRadius: r0 || undefined, countShape: shape, showLabel: false, ...labelStyle }, ...(markerRotation ? { extra: { markerRotation } } : {}) }];
      }
      // Bluebeam keeps a turned polygon, cloud, or measurement's vertices as they were before the turn:
      // /Rotation (clockwise degrees) turns them about the middle of /Rect.
      const turn = rect.length === 4 ? (num(r.Rotation) ?? 0) % 360 : 0;
      const middle = turn ? toPage((rect[0]! + rect[2]!) / 2, (rect[1]! + rect[3]!) / 2) : null;
      const spin = (pts: Point[]) => (middle ? pts.map((p) => rotatePoint(p, middle, turn)) : pts);
      const spinCurves = (cs: (CubicCurve | null)[] | undefined) =>
        cs && middle ? cs.map((c): CubicCurve | null => (c ? [rotatePoint(c[0], middle, turn), rotatePoint(c[1], middle, turn)] : null)) : cs;
      const outline = spin(verts);
      if (intent === 'PolygonRadius' && outline.length >= 2) {
        // Bluebeam: [a point on the circle, the centre, the arc's other end].
        return [{ type: 'radius', points: [outline[1]!, outline[0]!, ...(outline[2] ? [outline[2]] : [])], filled: false, measure: true, style: { ...base, ...labelStyle } }];
      }
      if (outline.length < 3) return [];
      const cloudy = a.cloudy || !!dict(r.BE) || intent === 'PolygonCloud';
      const b = bounds(outline);
      const boxed = outline.length === 4 && outline.every(([x, y]) => (Math.abs(x - b[0]![0]) < 0.5 || Math.abs(x - b[1]![0]) < 0.5) && (Math.abs(y - b[0]![1]) < 0.5 || Math.abs(y - b[1]![1]) < 0.5));
      // A rectangular cloud is our box cloud; any other outline is a polygon cloud.
      if (cloudy) {
        const be = dict(r.BE);
        const beStyle = nameOf(be?.S);
        const intensity = num(be?.I);
        // Without a border effect the edges are straight, whatever the intent says.
        const noCloud = be ? beStyle === 'S' || intensity === 0 : !a.cloudy;
        // Bluebeam's own clouds, told by its 16-letter annotation names, are drawn as it draws them.
        const hooked = !noCloud && beStyle === 'C' && /^[A-Z]{16}$/.test(str(r.NM) ?? '');
        const arcRadius = hooked ? Math.round((intensity ?? 1) * REVU_CLOUD_RADIUS * 100) / 100 : Math.max(3, (intensity ?? 1) * 3);
        const style = noCloud ? { ...base, ...fill, noCloud: true } : { ...base, ...fill, arcRadius, ...(hooked ? { cloudHooks: true } : {}), ...(be?.Invert === true ? { cloudInside: true } : {}) };
        // Its scallops are counted from the first vertex, so a box keeps that corner first.
        const opposite = outline.find(([x, y]) => Math.abs(x - outline[0]![0]) >= 0.5 && Math.abs(y - outline[0]![1]) >= 0.5);
        const corners = hooked && opposite ? [outline[0]!, opposite] : b;
        return [boxed ? { type: 'cloud', points: corners, filled: true, style } : { type: 'polygonCloud', points: outline, filled: true, style }];
      }
      const curves = nums(r.Curves);
      const cutouts = arr(r.Cutouts).map((h, i) => ({ points: pagePoints(nums(h), toPage), curves: nums(arr(r.CutoutsCurves)[i]) })).filter((h) => h.points.length > 2);
      const holes = cutouts.map((h) => spin(h.points));
      const holeBulges = cutouts.map((h) => bulges(h.curves, h.points, true) ?? null);
      const holeCurves = cutouts.map((h) => spinCurves(cubicCurves(h.curves, h.points, true)) ?? null);
      const polyBulges = bulges(curves, verts, true);
      const turnedCurves = spinCurves(cubicCurves(curves, verts, true));
      const geometry: Partial<Markup> = {
        ...(holes.length ? { holes } : {}),
        ...(holeBulges.some(Boolean) ? { holeBulges } : {}),
        ...(holeCurves.some(Boolean) ? { holeCurves } : {}),
        ...(polyBulges ? { bulges: polyBulges } : {}),
        ...(turnedCurves ? { curves: turnedCurves } : {}),
      };
      const areaLike = intent === 'PolygonDimension' || (measured && /SketchToScale$/.test(intent));
      if (intent === 'PolygonVolume') return [{ type: 'volume', points: outline, filled: true, measure: true, style: { ...base, ...fill, ...labelStyle }, extra: geometry }];
      if (areaLike) return [{ type: 'area', points: outline, filled: true, measure: true, style: { ...base, ...fill, ...labelStyle }, extra: geometry }];
      return [{ type: 'polygon', points: outline, filled: true, style: { ...base, ...fill }, ...(polyBulges || turnedCurves ? { extra: { ...(polyBulges ? { bulges: polyBulges } : {}), ...(turnedCurves ? { curves: turnedCurves } : {}) } } : {}) }];
    }
    case 'PolyLine': {
      if (verts.length < 2) return [];
      const turn = rect.length === 4 ? (num(r.Rotation) ?? 0) % 360 : 0;
      const middle = turn ? toPage((rect[0]! + rect[2]!) / 2, (rect[1]! + rect[3]!) / 2) : null;
      const outline = middle ? verts.map((p) => rotatePoint(p, middle, turn)) : verts;
      if (intent === 'PolyLineAngle' && outline.length >= 3) return [{ type: 'angle', points: outline.slice(0, 3), filled: false, measure: true, style: { ...base, ...labelStyle } }];
      const rawCurves = nums(r.Curves);
      const b = bulges(rawCurves, verts, false);
      const rawCubic = cubicCurves(rawCurves, verts, false);
      const c = rawCubic && middle ? rawCubic.map((seg): CubicCurve | null => (seg ? [rotatePoint(seg[0], middle, turn), rotatePoint(seg[1], middle, turn)] : null)) : rawCubic;
      const curveExtra = b || c ? { extra: { ...(b ? { bulges: b } : {}), ...(c ? { curves: c } : {}) } } : {};
      if (intent === 'PolyLineDimension' || (measured && /SketchToScale$/.test(intent))) {
        return [{ type: 'polylength', points: outline, filled: false, measure: true, style: { ...base, ...caps, ...labelStyle }, ...curveExtra }];
      }
      return [{ type: 'polyline', points: outline, filled: false, style: { ...base, ...fill, ...caps }, ...curveExtra }];
    }
    case 'Stamp': {
      // A Bluebeam legend: a live legend listing the kinds of markup its keys name.
      const bsi = readBsiLegend(r);
      if (bsi) {
        // Unlike a text box's, Revu's legend /Rotation is its turn as shown, the sheet's turn included:
        // a legend that turned with a 90° sheet carries /Rotation 90 over an unturned appearance.
        // Without /Rotation it turns with its sheet.
        const turned = turnedBox(rd, true);
        const shown = num(r.Rotation);
        if (turned && shown !== null) turned.rotation = (Math.round((((shown % 360) + 360) % 360) * 1e6) / 1e6) % 360;
        const [p, q] = turned?.points ?? innerBox();
        const own = bsi.pages.length === 1 && bsi.pages[0] === pageIndex;
        const legend = { scope: bsi.scope, ...(bsi.pages.length && !own ? { pages: bsi.pages } : {}), keys: bsi.keys, ...(bsi.nameId ? { nameId: bsi.nameId } : {}) };
        return [{ type: 'legend', points: [p!, q!], filled: true, style: { width: a.borderWidth > 0 ? a.borderWidth : 0.75 }, extra: { legend, subject: 'Legend', ...(turned?.rotation ? { rotation: turned.rotation } : {}) } }];
      }
      // Another tool's stamp (Bluebeam's Approved, a snapshot): its own appearance, as a picture.
      const image = extras.appearances?.get(`${pageIndex}:${a.index}`);
      if (!image) return [];
      const [p, q] = innerBox();
      return [{ type: 'image', points: [p!, q!], filled: false, style: { stroke: color ?? '#000000', fill: null, width: 0, opacity: 1 }, extra: { image } }];
    }
    case 'FileAttachment': {
      // Another tool's attachment (Bluebeam's file icon and name): its own appearance, as a picture.
      const image = extras.appearances?.get(`${pageIndex}:${a.index}`);
      const box: Point[] = [[a.rect.x, a.rect.y], [a.rect.x + a.rect.w, a.rect.y + a.rect.h]];
      return [{ type: 'attachment', points: box, filled: true, ...(image ? { style: { fill: null, width: 0, opacity: 1 }, extra: { image } } : {}) }];
    }
    case 'Text': {
      const [p, q] = innerBox();
      const shot = isCustomNoteIcon(r) ? extras.appearances?.get(`${pageIndex}:${a.index}`) : undefined;
      if (shot) return [{ type: 'note', points: [p!, q!], filled: true, style: { fill: color ?? '#fde047', stroke: '#a16207', width: 0 }, extra: { image: shot } }];
      return [{ type: 'note', points: [p!, q!], filled: true, style: { fill: color ?? '#fde047', stroke: '#a16207', width: 0.75 } }];
    }
    default:
      return toMarkups(a).map((f) => ({ ...f, style: { ...base, ...(f.style ?? {}) } }));
  }
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A MIME type from a file name's extension, for attachments other tools embedded. */
export function mimeOf(name: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  const types: Record<string, string> = {
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    txt: 'text/plain',
    csv: 'text/csv',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    dwg: 'image/vnd.dwg',
    webm: 'audio/webm',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    wav: 'audio/wav',
  };
  return types[ext] ?? 'application/octet-stream';
}
