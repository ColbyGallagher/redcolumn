import { PDFArray, PDFBool, PDFContext, PDFDict, PDFDocument, PDFEmbeddedPage, PDFFont, PDFHexString, PDFImage, PDFName, PDFNull, PDFNumber, PDFPage, PDFRef, PDFStream, PDFString, StandardFonts, type PDFObject } from 'pdf-lib';

// pdf-lib does not export its literal dictionary type; recover it from a non-overloaded signature.
type LiteralObject = NonNullable<Parameters<PDFContext['flateStream']>[1]>;
import { areaUnitOf, DEFAULT_SCALE, expandArcs, formatScaleNumber, METERS_PER_UNIT, parseScaleText, scaleParts, volumeUnitOf, type GeoRegion, type Scale } from '@nb/measure';
import { countMarkerOutline, flatten, hasDots, markupShape, strokeEnds, type PathCmd } from './geometry';
import { COUNT_STYLE_FROM_PDF, COUNT_STYLE_TO_PDF, COUNT_SYMBOL_REF, countSymbolImageBox, countSymbolKey, type CountSymbol } from './countSymbol';
import { connectorLabel } from './flowchart';
import { lineStyleFonts, lineStyleReach, styledParts, type ArtText, type LineArt } from './lineStyle';
import { arcPoints, circleThrough } from './arc';
import { boxShapeOf } from './boxShape';
import { calloutLanding, calloutLeaders } from './callout';
import { markupLines } from './textSelect';
import { legendLayout, legendRows, legendSymbol } from './legend';
import { tableCells, tableCellText, tableSummary } from './table';
import { stampLayout, stampTick } from './stamp';
import { TYPE_INFO } from './types';
import { boundsOf, bulgeToCubic, contentBox, expandCurves, isImageType, isMeasureKind, isTextType, markerSize, markupBounds, markupLabel, MITER_LIMIT, rotatePoint, rotationCentre, threadReplies, type CubicCurve, type Markup, type MarkupStyle, type MarkupType, type Point, type Reply, type StatusChange } from './model';
import { baseTextStyle, spansOf, styleRuns } from './textSpans';
import { brokenAroundLabels, dimensionText, drawnLabels, labelBox, lineGap, measurementLabel, segmentLabels, textBaselineOffset, textBoxLines, totalShown } from './render';
import { hatchDraw, resolveHatch, type HatchDraw } from './hatches';
import { blendsFillOnly, dashPattern, HATCH_PATTERNS, pdfBlendName, labelStyle, lineEnds, styleCapabilities, textColor, type LineEnding } from './style';
import { daFontName, fontKeyword, fontPermissions, isNamedFont, isTrueTypeOutline, type FontKeyword } from './fonts';
import type { StoredLink } from './store';
import type { Bookmark, Place } from './bookmarks';
import { scaleOfMarkup, type Viewport } from './viewports';
import { importViewports, unitOf } from './bluebeam';
import { isGeoViewport } from './geo';
import type { CustomColumn, MarkupStatusDef } from './columns';
import type { Assembly } from './assemblies';
import type { Portal } from './portals';
import { isAiDraft, isEmptyAiReview, type AiReviewData } from './aiReview';
import type { Estimating } from './estimating';
import { markupDigest, unchangedSinceImport } from './digest';
import { bsiLegendValue } from './bsiLegend';
import { defaultSubject } from './bluebeamTypes';
import { toPdfDict } from './pdfValue';
import { importHatch, PATTERN_TILE, readPatternTile } from './bluebeamHatch';
import { imageFrame } from './imageCrop';
import { base64ToBytes, hasVector, multiply, pictureMatrix, userToShown, type Matrix as PictureMatrix } from './vectorPicture';

/**
 * Key under which each exported annotation carries its markup's full data, so re-opening the file
 * here restores it exactly. Must match pdf-core's APP_DATA_KEY, which reads it back.
 */
const APP_DATA_KEY = 'NBData';
/** The catalog key the document's assemblies are kept under (read back by `readPdfExtras`). */
export const ASSEMBLIES_KEY = 'NBAssemblies';
/** The catalog key the document's catalog items, product lists and takeoff templates are kept under, as JSON. */
export const ESTIMATING_KEY = 'NBEstimating';
/** The catalog key the document's portals are kept under (read back by `readPdfExtras`). */
export const PORTALS_KEY = 'NBPortals';
/** The catalog key the document's AI proposals waiting for review are kept under (read back by `readPdfExtras`). */
export const AI_REVIEW_KEY = 'NBAIReview';

/** Affine [a b c d e f] mapping page space (top-left, y down, rotated) to PDF user space. */
export type Matrix = [number, number, number, number, number, number];

export function applyMatrix(m: Matrix, p: Point): Point {
  return apply(m, p);
}

function apply(m: Matrix, [u, v]: Point): Point {
  return [m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]];
}

/** How far the sheet turns user space on the page, in degrees clockwise: where user x points in page space. */
function sheetTurn(m: Matrix): number {
  // The page-space vector `v` with M·v = (1, 0).
  const det = m[0] * m[3] - m[1] * m[2];
  const turn = (Math.atan2(-m[1] / det, m[3] / det) * 180) / Math.PI;
  return ((Math.round(turn * 1e6) / 1e6) % 360 + 360) % 360;
}

/**
 * Bluebeam's /Rotation for a turned box: clockwise degrees in user space, which the sheet's own turn
 * adds to on the page (as Revu writes it, and as import reads it back). Null when that leaves it unturned.
 */
function userRotation(matrix: Matrix, m: Pick<Markup, 'rotation'>): number | null {
  const r = Math.round(((((m.rotation ?? 0) - sheetTurn(matrix)) % 360) + 360) % 360 * 100) / 100;
  return r % 360 ? r : null;
}

/**
 * A turned elliptical arc as Bluebeam keeps it, in user space: the ellipse's middle and half axes
 * before its /Rotation (clockwise degrees), and an angle of ours (counter-clockwise from east on our
 * box before its turn, as on paper) as Bluebeam's on that ellipse. Null for an arc we keep unturned.
 */
function turnedArc(matrix: Matrix, m: Markup): { centre: Point; rx: number; ry: number; rotation: number; angle: (deg: number) => number } | null {
  if (m.type !== 'ellipticalArc' || !m.rotation || m.points.length < 2) return null;
  // Turned with the sheet, it is upright in user space: Rotation 0.
  const rotation = userRotation(matrix, m) ?? 0;
  const box = contentBox(m);
  const c = rotationCentre(m);
  // A point on our ellipse at `deg`, as drawn (turned), in user space.
  const at = (deg: number): Point => {
    const t = (deg * Math.PI) / 180;
    return apply(matrix, rotatePoint([c[0] + (box.w / 2) * Math.cos(t), c[1] - (box.h / 2) * Math.sin(t)], c, m.rotation ?? 0));
  };
  const centre = apply(matrix, c);
  const rx = Math.hypot(at(0)[0] - centre[0], at(0)[1] - centre[1]) || 1;
  const ry = Math.hypot(at(90)[0] - centre[0], at(90)[1] - centre[1]) || 1;
  // Turning back by /Rotation (clockwise in user space, y up) is a counter-clockwise turn there.
  const th = (rotation * Math.PI) / 180;
  const angle = (deg: number): number => {
    const [dx, dy] = [at(deg)[0] - centre[0], at(deg)[1] - centre[1]];
    const ux = dx * Math.cos(th) - dy * Math.sin(th);
    const uy = dx * Math.sin(th) + dy * Math.cos(th);
    const a = (((Math.atan2(uy / ry, ux / rx) * 180) / Math.PI) % 360 + 360) % 360;
    return Math.round(a * 1e6) / 1e6 % 360;
  };
  return { centre, rx, ry, rotation, angle };
}

/**
 * A turned callout's box as Bluebeam keeps it, in user space: its box before its own /Rotation, which
 * the sheet then turns (so the box before the callout's turn, turned by the sheet's).
 */
function calloutUserBox(matrix: Matrix, m: Markup): [number, number, number, number] {
  const box = contentBox(m);
  const c = rotationCentre(m);
  const turn = m.rotation ? sheetTurn(matrix) : 0;
  const pts = ([[box.x, box.y], [box.x + box.w, box.y], [box.x + box.w, box.y + box.h], [box.x, box.y + box.h]] as Point[]).map((p) => apply(matrix, turn ? rotatePoint(p, c, turn) : p));
  const b = boundsOf(pts);
  return [b.x, b.y, b.x + b.w, b.y + b.h];
}

/** Page space → user space for the page's crop box and /Rotate, matching how PDFium lays pages out. */
export function pageMatrix(page: PDFPage): Matrix {
  const { x, y, width, height } = page.getCropBox();
  const x1 = x + width;
  const y1 = y + height;
  switch (((page.getRotation().angle % 360) + 360) % 360) {
    case 90:
      return [0, 1, 1, 0, x, y];
    case 180:
      return [-1, 0, 0, 1, x1, y];
    case 270:
      return [0, -1, -1, 0, x1, y1];
    default:
      return [1, 0, 0, -1, x, y1];
  }
}

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', '').padEnd(6, '0').slice(0, 6), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();

function pathOps(path: PathCmd[]): string {
  return path
    .map((c) => {
      if (c[0] === 'M') return `${fmt(c[1])} ${fmt(c[2])} m`;
      if (c[0] === 'L') return `${fmt(c[1])} ${fmt(c[2])} l`;
      if (c[0] === 'C') return `${c.slice(1).map((n) => fmt(n as number)).join(' ')} c`;
      return 'h';
    })
    .join('\n');
}

function pdfText(s: string) {
  // PDFHexString.fromText writes UTF-16BE, which every viewer decodes for text strings.
  return PDFHexString.fromText(s);
}

/** A name Bluebeam looks up by its text: written as a plain string, as Bluebeam writes its own, unless it needs Unicode. */
function plainText(s: string) {
  return /^[\x20-\x7e]*$/.test(s) ? PDFString.of(s) : PDFHexString.fromText(s);
}

/** Bluebeam's name for a hatch: its label in the Standard set, or an imported hatch's own name. */
function hatchName(id: string, resolved: string): string {
  if (id.startsWith('set:')) return id.slice(id.indexOf('/') + 1);
  return HATCH_PATTERNS.find((p) => p.value === resolved)?.label ?? resolved;
}

/** Plain values with their strings as PDF text (`context.obj` would turn plain strings into names). */
function textValues(v: unknown): unknown {
  if (typeof v === 'string') return pdfText(v);
  if (Array.isArray(v)) return v.map(textValues);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, textValues(x)]));
  return v;
}

/** The markup data written into its annotation: without its link to an imported annotation, and attachment bytes (kept once, in the file). */
function appData(m: Markup): Omit<Markup, 'pdfAnnot'> {
  const { pdfAnnot: _link, ...rest } = m;
  return rest.attachment ? { ...rest, attachment: { ...rest.attachment, data: '' } } : rest;
}

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** One line of text as a rich text paragraph. Its leading spaces (a nested list's indent) become no-break spaces, which XHTML would otherwise collapse. */
function richParagraph(line: string): string {
  return line ? `<p>${escapeXml(line.replace(/^ +/, (spaces) => ' '.repeat(spaces.length)))}</p>` : '<p />';
}

function paragraphOpenTag(m: Markup, pi: number): string {
  const p = m.paragraphs?.[pi];
  const pAlign = p?.textAlign ?? (m.style.textAlign && m.style.textAlign !== 'left' ? m.style.textAlign : undefined);
  if (!p && !pAlign) return '<p>';
  const size = m.style.fontSize ?? 12;
  const css = [
    ...(pAlign ? [`text-align:${pAlign}`] : []),
    ...(p?.lineHeight ? [`line-height:${fmt(size * p.lineHeight)}pt`] : []),
    ...(p?.indent ? [`margin-left:${fmt(p.indent)}pt`] : []),
    ...(p?.firstIndent ? [`text-indent:${fmt(p.firstIndent)}pt`] : []),
  ];
  return css.length ? `<p style="${css.join('; ')}">` : '<p>';
}

/**
 * The text's paragraphs as rich text. Where parts of it are styled, each run that differs from
 * the markup's own style is a `<span style>`, as other PDF tools write mixed formatting.
 */
function richParagraphs(m: Markup): string[] {
  const text = m.text ?? '';
  const spans = spansOf(m);
  if (!spans.length) {
    return text.split('\n').map((line, pi) => (line ? `${paragraphOpenTag(m, pi)}${escapeXml(line.replace(/^ +/, (spaces) => ' '.repeat(spaces.length)))}</p>` : '<p />'));
  }
  const base = baseTextStyle(m);
  const runs = styleRuns(text, spans, base);
  let offset = 0;
  return text.split('\n').map((line, pi) => {
    const start = offset;
    offset += line.length + 1;
    if (!line) return '<p />';
    const parts = runs
      .filter((r) => r.end > start && r.start < start + line.length)
      .map((r) => {
        const a = Math.max(r.start, start);
        const b = Math.min(r.end, start + line.length);
        let t = escapeXml(text.slice(a, b));
        // A nested list's indent becomes no-break spaces, which XHTML would otherwise collapse.
        if (a === start) t = t.replace(/^ +/, (spaces) => ' '.repeat(spaces.length));
        const css = [
          ...(r.bold !== !!base.bold ? [`font-weight:${r.bold ? 'bold' : 'normal'}`] : []),
          ...(r.italic !== !!base.italic ? [`font-style:${r.italic ? 'italic' : 'normal'}`] : []),
          ...(r.underline !== !!base.underline || r.strikethrough !== !!base.strikethrough ? [`text-decoration:${[r.underline && 'underline', r.strikethrough && 'line-through'].filter(Boolean).join(' ') || 'none'}`] : []),
          ...(r.color.toLowerCase() !== base.color.toLowerCase() ? [`color:${r.color.toUpperCase()}`] : []),
          ...(r.size !== undefined ? [`font-size:${fmt(r.size)}pt`] : []),
          ...(r.font !== undefined ? [`font-family:'${escapeXml(cssFamilyName(r.font))}'`] : []),
          ...(r.rise ? [`vertical-align:${fmt(r.rise)}pt`] : []),
          ...(r.charSpacing ? [`letter-spacing:${fmt(r.charSpacing)}pt`] : []),
          ...(r.wordSpacing ? [`word-spacing:${fmt(r.wordSpacing)}pt`] : []),
        ];
        return css.length ? `<span style="${css.join('; ')}">${t}</span>` : t;
      });
    return `${paragraphOpenTag(m, pi)}${parts.join('')}</p>`;
  });
}

/** The family rich text names: the installed font's, or the keyword's standard one. */
const cssFamilyName = (family: string | undefined) => (isNamedFont(family) ? family.replace(/'/g, '') : { sans: 'Helvetica', serif: 'Times New Roman', mono: 'Courier' }[fontKeyword(family)]);

/** A text markup's default style (/DS) and rich text (/RC), which Bluebeam and Acrobat lay text out from. */
function richText(m: Markup): { DS: PDFHexString; RC: PDFHexString; NBTextMargin?: number } {
  const s = m.style;
  const family = isNamedFont(s.fontFamily) ? s.fontFamily : cssFamilyName(s.fontFamily);
  const ds = [
    `font: ${family} ${fmt(s.fontSize ?? 12)}pt`,
    `text-align:${s.textAlign ?? 'left'}`,
    ...(s.verticalAlign && s.verticalAlign !== 'top' ? [`text-valign:${s.verticalAlign}`] : []),
    ...(s.textMargin !== undefined ? [`margin:${fmt(Math.max(0, s.textMargin - 1))}pt`] : []),
    ...(s.lineHeight ? [`line-height:${fmt((s.fontSize ?? 12) * s.lineHeight)}pt`] : []),
    `color:${textColor(s).toUpperCase()}`,
    ...(s.bold ? ['font-weight:bold'] : []),
    ...(s.italic ? ['font-style:italic'] : []),
    ...(s.underline || s.strikethrough ? [`text-decoration:${[s.underline && 'underline', s.strikethrough && 'line-through'].filter(Boolean).join(' ')}`] : []),
  ].join('; ');
  // Revu reads a paragraph's alignment from its own style (it writes `<p style="text-align:center">`), not the body's.
  const align = s.textAlign && s.textAlign !== 'left' ? s.textAlign : null;
  const paragraphs = richParagraphs(m).map((p) => (align ? p.replace(/^<p \/>$/, `<p style="text-align:${align}" />`) : p));
  const rc = `<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml" xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/" xfa:APIVersion="Acrobat:11.0.0" xfa:spec="2.0.2" style="${escapeXml(ds)}">${paragraphs.join('')}</body>`;
  // The exact padding rides in a private key: the /DS margin cannot say less than 0, and other readers add a point to it.
  return { DS: pdfText(ds), RC: pdfText(rc), ...(s.textMargin !== undefined ? { NBTextMargin: s.textMargin } : {}) };
}

function pdfDate(ms: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return PDFString.of(`D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`);
}

/** The standard 14 font for a family and weight/slant, so exports need no embedded font files. */
const STANDARD_FONTS: Record<FontKeyword, [StandardFonts, StandardFonts, StandardFonts, StandardFonts]> = {
  sans: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
  serif: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
  mono: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
};

/**
 * Identifies a font in `Ctx.fonts`: a standard font's name, or `named:<family>|<bold><italic>` for an
 * installed font (which maps to its embedded font, or to the nearest standard font if it could not be embedded).
 */
type FontKey = string;
const NAMED_PREFIX = 'named:';

function standardFont(style: MarkupStyle, measure: boolean): FontKey {
  const bold = style.bold ?? measure;
  if (isNamedFont(style.fontFamily)) return `${NAMED_PREFIX}${style.fontFamily}|${bold ? 1 : 0}${style.italic ? 1 : 0}`;
  return STANDARD_FONTS[fontKeyword(style.fontFamily)][(bold ? 1 : 0) + (style.italic ? 2 : 0)]!;
}

/** The nearest standard font to a `named:` key. */
function keywordFontOf(key: FontKey): StandardFonts {
  const [family, variant] = key.slice(NAMED_PREFIX.length).split('|') as [string, string];
  return STANDARD_FONTS[fontKeyword(family)][(variant[0] === '1' ? 1 : 0) + (variant[1] === '1' ? 2 : 0)]!;
}

/** Why an installed font was not embedded: it is not available, forbids embedding, or is not a TrueType-outline font. */
export type FontFallbackReason = 'unavailable' | 'restricted' | 'unsupported';

/** Where export gets installed fonts' files from. */
export interface SystemFontSource {
  /** The font library to register with the PDF document (@pdf-lib/fontkit). */
  fontkit: Parameters<PDFDocument['registerFontkit']>[0];
  /** The font file for a family at a weight and slant, or null where it is not installed. */
  load(family: string, bold: boolean, italic: boolean): Promise<Uint8Array | ArrayBuffer | null>;
}

/** Embeds an installed font (a subset, unless the font forbids subsetting); a reason when it cannot be. */
async function embedInstalled(doc: PDFDocument, source: SystemFontSource, family: string, bold: boolean, italic: boolean): Promise<PDFFont | FontFallbackReason> {
  let data: Uint8Array | ArrayBuffer | null;
  try {
    data = await source.load(family, bold, italic);
  } catch {
    return 'unavailable';
  }
  if (!data) return 'unavailable';
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const permissions = fontPermissions(bytes);
  // Restricted license embedding means the font may not go in a document at all.
  if (!permissions || permissions.embedding === 'restricted' || permissions.bitmapOnly) return permissions ? 'restricted' : 'unsupported';
  if (!isTrueTypeOutline(bytes)) return 'unsupported';
  try {
    doc.registerFontkit(source.fontkit);
    return await doc.embedFont(bytes, { subset: !permissions.noSubsetting });
  } catch {
    return 'unsupported';
  }
}

/** A markup whose installed font could not be embedded, drawn in the nearest keyword font instead. */
function withExportFont(ctx: Ctx, m: Markup): Markup {
  const family = m.style.fontFamily;
  if (!isNamedFont(family) || !ctx.unembedded.has(family)) return m;
  return { ...m, style: { ...m.style, fontFamily: fontKeyword(family) } };
}

/** The standard font a custom line style's text is set in. */
const artStandardFont = (t: Pick<ArtText, 'font' | 'bold' | 'italic'>): StandardFonts => STANDARD_FONTS[t.font][(t.bold ? 1 : 0) + (t.italic ? 2 : 0)]!;

/** The operators for a markup's line ends and corners (see `strokeEnds`). */
function endOps(type: Markup['type']): string {
  const { cap, join } = strokeEnds(type);
  return `${cap === 'round' ? 1 : 0} J ${join === 'round' ? 1 : 0} j ${MITER_LIMIT} M`;
}

/** A custom line style's laid out strokes, fills and text as content stream operators, in the line color. */
function artOps(art: LineArt, ctx: Ctx, color: [number, number, number], fontRefs: Record<string, PDFRef>): string[] {
  const ops: string[] = ['/GSD gs [] 0 d'];
  const [r, g, b] = color;
  if (art.fill.length) ops.push(`${fmt(r)} ${fmt(g)} ${fmt(b)} rg`, pathOps(art.fill), 'f');
  if (art.stroke.length) ops.push(...(art.dots ? ['q 1 J', pathOps(art.stroke), 'S Q'] : [pathOps(art.stroke), 'S']));
  if (art.texts.length) {
    ops.push('/GSD gs', `${fmt(r)} ${fmt(g)} ${fmt(b)} rg`);
    for (const t of art.texts) {
      const name = artStandardFont(t);
      const font = ctx.fonts.get(name);
      if (!font) continue;
      const text = safeText(font, t.text);
      const w = font.widthOfTextAtSize(text, t.size);
      const cos = Math.cos(t.angle);
      const sin = Math.sin(t.angle);
      // Centred on its point along the line and on the line itself; glyphs flipped upright in y-down page space.
      const x = t.x - (w / 2) * cos - t.size * 0.35 * sin;
      const y = t.y - (w / 2) * sin + t.size * 0.35 * cos;
      fontRefs[`FL${name}`] = font.ref;
      ops.push('BT', `/FL${name} ${fmt(t.size)} Tf`, `${[cos, sin, sin, -cos, x, y].map(fmt).join(' ')} Tm`, `${font.encodeText(text).toString()} Tj`, 'ET');
    }
  }
  return ops;
}

/** Encodes text for a standard font, replacing characters WinAnsi cannot represent. */
function safeText(font: PDFFont, s: string): string {
  const supported = new Set(font.getCharacterSet());
  return [...s].map((ch) => (supported.has(ch.codePointAt(0)!) ? ch : '?')).join('');
}

/** Characters outside Latin-1 that the standard fonts' WinAnsi encoding still has. */
const WIN_ANSI_EXTRA = new Set([0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x017d, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x017e, 0x0178]);

/** The words a markup draws as text: its text, stamp lines, table cells, and custom count symbol text. */
function drawnStrings(m: Markup): string[] {
  return [
    m.text,
    ...(m.stamp?.lines ?? []),
    ...(m.stamp?.art?.texts.map((t) => t.text) ?? []),
    ...(m.table?.cells.flat() ?? []),
    ...(m.type === 'count' && m.style.countSymbol?.markups ? m.style.countSymbol.markups.flatMap(drawnStrings) : []),
  ].filter((t): t is string => !!t);
}

/** Whether the standard fonts cannot show every character of the text markups draw. */
function needsUnicodeFont(markups: readonly Markup[]): boolean {
  return markups.some((m) => drawnStrings(m).some((t) => [...t].some((ch) => {
    const cp = ch.codePointAt(0)!;
    return cp >= 0x100 && !WIN_ANSI_EXTRA.has(cp);
  })));
}

/** Like `safeText` for text laid out in paragraphs: its line breaks stay (any kind), and a tab is four spaces. */
function safeParagraphs(font: PDFFont, s: string): string {
  return s
    .split(/\r\n|\r|\n/)
    .map((line) => safeText(font, line.replace(/\t/g, '    ')))
    .join('\n');
}

interface Ctx {
  doc: PDFDocument;
  page: PDFPage;
  matrix: Matrix;
  fonts: Map<FontKey, PDFFont>;
  /** Installed fonts that could not be embedded; their markups are written in the nearest standard font. */
  unembedded: ReadonlySet<string>;
  /** Embedded markup images (signatures) by data URL. */
  images: Map<string, PDFImage>;
  /** Embedded vector Snapshots by their PDF (base64): the page as a form, and its user space → shown space. */
  pictures: Map<string, VectorForm>;
  /** Reusable Form XObjects for vector custom count symbols, keyed by `countSymbolKey`. */
  countSymbols: Map<string, PDFRef>;
  scale: Scale;
  /** Every markup being exported and each page's scale, for legends. */
  all: readonly Markup[];
  scaleFor: (pageIndex: number) => Scale;
  scaleOf: (m: Markup) => Scale;
  /** Every page, for hyperlink destinations. */
  pages: PDFPage[];
  /** Named destination written for each Place, by Place id. */
  placeNames: Map<string, string>;
}

interface VectorForm {
  page: PDFEmbeddedPage;
  toShown: PictureMatrix;
}

/** Embeds a vector Snapshot's one-page PDF as a form; null when it cannot be read. */
async function embedVector(doc: PDFDocument, pdf: string): Promise<VectorForm | null> {
  try {
    const src = await PDFDocument.load(base64ToBytes(pdf), { ignoreEncryption: true, updateMetadata: false });
    const first = src.getPage(0);
    const box = first.getCropBox();
    // An identity /Matrix, so the form draws in the page's own user space.
    const [page] = await doc.embedPages([first], [{ left: box.x, bottom: box.y, right: box.x + box.width, top: box.y + box.height }], [[1, 0, 0, 1, 0, 0]]);
    if (!page) return null;
    return { page, toShown: userToShown({ l: box.x, b: box.y, r: box.x + box.width, t: box.y + box.height }, first.getRotation().angle) };
  } catch {
    return null;
  }
}

/** Embeds a PNG or JPEG data URL; null for anything else. */
async function embedDataUrl(doc: PDFDocument, url: string): Promise<PDFImage | null> {
  const m = /^data:image\/(png|jpe?g);base64,(.*)$/i.exec(url);
  if (!m) return null;
  const bin = atob(m[2]!);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  try {
    return m[1]!.toLowerCase() === 'png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  } catch {
    return null;
  }
}

/** PDF measurement dictionary (rectilinear) so other viewers can re-measure at the same scale. */
function measureDict(scale: Scale): LiteralObject {
  const format = (unit: string, factor: number, extra: LiteralObject = {}) => ({ Type: 'NumberFormat', U: PDFString.of(unit), C: factor, D: 100, ...extra, SS: PDFString.of('') });
  const unitsPerPoint = scale.metersPerPoint / METERS_PER_UNIT[scale.unit];
  const separateY = scale.yMetersPerPoint !== undefined && scale.yMetersPerPoint > 0 && Math.abs(scale.yMetersPerPoint / scale.metersPerPoint - 1) > 1e-9;
  return {
    Type: 'Measure',
    Subtype: 'RL',
    R: PDFString.of(revuScaleText(scale)),
    X: [format(scale.unit, unitsPerPoint)],
    // A separate vertical scale: /Y gives the units per point up the page when it is not /X's.
    ...(separateY ? { Y: [format(scale.unit, scale.yMetersPerPoint! / METERS_PER_UNIT[scale.unit])] } : {}),
    D: [format(scale.unit, 1)],
    A: [format(revuAreaUnit(scale), (METERS_PER_UNIT[scale.unit] / METERS_PER_UNIT[areaUnitOf(scale)]) ** 2, { FD: true })],
    V: [format(revuVolumeUnit(scale), (METERS_PER_UNIT[scale.unit] / METERS_PER_UNIT[volumeUnitOf(scale)]) ** 3, { FD: true })],
    T: [{ Type: 'NumberFormat', U: PDFString.of('\xB0'), C: 1, D: 10 ** (scale.anglePrecision ?? 1), FD: true, PS: PDFString.of(''), SS: PDFString.of('') }],
    // Bluebeam's own key, in every /Measure it writes: one point of paper in /X's unit. Without it
    // Revu does not take the page as scaled, asks for a scale, and recalculates our measurements.
    TargetUnitConversion: PAPER_POINT_M / METERS_PER_UNIT[scale.unit],
  };
}

/** Registers a /Measure dictionary as an indirect object, as Bluebeam Revu writes it. */
function measureRef(doc: PDFDocument, scale: Scale): PDFRef {
  return doc.context.register(doc.context.obj(measureDict(scale)));
}

/** A 16-letter uppercase identifier, the shape Bluebeam Revu uses for /NM on viewports. */
function revuViewportId(): string {
  const letters = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(letters, (n) => String.fromCharCode(65 + (n % 26))).join('');
}

/** Area unit wording as Bluebeam Revu writes /A /U ("sq mm", "sq m", "sf", ...). */
function revuAreaUnit(scale: Scale): string {
  const unit = areaUnitOf(scale);
  if (scale.areaLabel?.unit === unit && !/[²³]/.test(scale.areaLabel.label)) return scale.areaLabel.label;
  return unit === 'ft' ? 'sf' : unit === 'yd' ? 'sy' : `sq ${unit}`;
}

/** Volume unit wording as Bluebeam Revu writes /V /U ("cu mm", "cu m", "cf", ...). */
function revuVolumeUnit(scale: Scale): string {
  const unit = volumeUnitOf(scale);
  if (scale.volumeLabel?.unit === unit && !/[²³]/.test(scale.volumeLabel.label)) return scale.volumeLabel.label;
  return unit === 'ft' ? 'cf' : unit === 'yd' ? 'cy' : `cu ${unit}`;
}

/**
 * The scale as Revu writes /R: paper = real, with units ("1 mm = 100 mm", "1 m = 200 m"). Revu reads
 * the page's scale from it; a label like "1:100" or "Calibrated" leaves the page unscaled there.
 * A label already in that form that still describes the scale in its unit (the imperial presets,
 * `1/4" = 1'-0"`) is kept; any other, such as `1 m = 100 m` left after the unit was reworded to mm,
 * is written afresh from the scale, matching /X's unit.
 */
function revuScaleText(scale: Scale): string {
  if (scale.label.includes('=')) {
    const read = parseScaleText(scale.label);
    if (read && read.unit === scale.unit && Math.abs(read.metersPerPoint / scale.metersPerPoint - 1) < 1e-6) return scale.label;
  }
  const p = scaleParts(scale);
  if (p.realUnit !== scale.unit) {
    if (p.paperUnit === p.realUnit) return `${formatScaleNumber(p.paper)} ${scale.unit} = ${formatScaleNumber(p.real)} ${scale.unit}`;
    const real = (p.real * METERS_PER_UNIT[p.realUnit]) / METERS_PER_UNIT[scale.unit];
    return `${formatScaleNumber(p.paper)} ${p.paperUnit} = ${formatScaleNumber(real)} ${scale.unit}`;
  }
  return `${formatScaleNumber(p.paper)} ${p.paperUnit} = ${formatScaleNumber(p.real)} ${p.realUnit}`;
}

/** One PDF point of paper, in metres. */
const PAPER_POINT_M = 0.0254 / 72;

/**
 * Bluebeam's /MeasurementTypes, as it writes them on its own measurements (counts write their own).
 * A perimeter is left out: Revu's is a polyline (130), ours a polygon, which it would read as an area.
 */
const REVU_MEASUREMENT_TYPES: Partial<Record<MarkupType, number>> = { length: 130, polylength: 130, area: 129, volume: 132, radius: 130, diameter: 384, angle: 1152 };

/**
 * A measurement's caption as Bluebeam keeps it: /Cap shows the value, /DS its font and colour. When
 * Revu redraws the measurement (as it does once the page's scale is set there) it draws only these.
 */
function revuCaption(m: Markup): LiteralObject {
  const size = m.style.fontSize ?? 10;
  return { Cap: m.style.showLabel !== false, DS: pdfText(`font: Helvetica ${fmt(size)}pt; text-align:center; color:${textColor(m.style).toUpperCase()}`) };
}

/** A volume's depth as Bluebeam keeps it (/Depth in /DepthUnit, here the scale's length unit), so Revu recalculates it right. */
function revuDepth(m: Markup, scale: Scale): LiteralObject {
  if (m.type !== 'volume' || !(m.depth && m.depth > 0)) return {};
  return {
    Depth: m.depth / METERS_PER_UNIT[scale.unit],
    DepthUnit: [{ Type: 'NumberFormat', U: PDFString.of(scale.unit), C: scale.metersPerPoint / METERS_PER_UNIT[scale.unit], D: 100 }],
  };
}

const dashOp = (dash: number[]) => `[${dash.map(fmt).join(' ')}] 0 d`;

/**
 * One tiling pattern: the tile clipped to its cell, repeated by XStep and YStep. Uncolored (the
 * painter picks the colour) unless `color` is given, which colours it, as Bluebeam's own are.
 * A pattern lies in the appearance's own space, whatever its content's /cm says, so the tile is
 * turned from page space (y down) into it by `matrix`, and by the markup's `rotation`.
 */
function hatchPatternStream(doc: PDFDocument, draw: HatchDraw, matrix: Matrix, rotation = 0, color?: [number, number, number]) {
  const { lineWidth } = draw.metrics;
  const [a, b, c, d] = matrix;
  const turn = (x: number, y: number): Point => [a * x + c * y, b * x + d * y];
  const cell = turn(draw.metrics.cellW, draw.metrics.cellH);
  const [cellW, cellH] = [Math.abs(cell[0]), Math.abs(cell[1])];
  const place = (x: number, y: number): Point => {
    const p = turn(x, y);
    return [p[0] - Math.min(0, cell[0]), p[1] - Math.min(0, cell[1])];
  };
  const ops = [`0 0 ${fmt(cellW)} ${fmt(cellH)} re W n`, `${fmt(lineWidth)} w`, '0 J 0 j'];
  if (color) ops.push(`${color.map(fmt).join(' ')} RG`, `${color.map(fmt).join(' ')} rg`);
  if (draw.lines.length) {
    for (const l of draw.lines) {
      const [x1, y1] = place(l.x1, l.y1);
      const [x2, y2] = place(l.x2, l.y2);
      ops.push(`${fmt(x1)} ${fmt(y1)} m ${fmt(x2)} ${fmt(y2)} l`);
    }
    ops.push('S');
  }
  // PDF has no arc operator: a dot is four cubic Béziers.
  for (const dot of draw.dots) {
    const [x, y] = place(dot.x, dot.y);
    const { r } = dot;
    const k = r * 0.5522847498;
    ops.push(
      `${fmt(x + r)} ${fmt(y)} m`,
      `${fmt(x + r)} ${fmt(y + k)} ${fmt(x + k)} ${fmt(y + r)} ${fmt(x)} ${fmt(y + r)} c`,
      `${fmt(x - k)} ${fmt(y + r)} ${fmt(x - r)} ${fmt(y + k)} ${fmt(x - r)} ${fmt(y)} c`,
      `${fmt(x - r)} ${fmt(y - k)} ${fmt(x - k)} ${fmt(y - r)} ${fmt(x)} ${fmt(y - r)} c`,
      `${fmt(x + k)} ${fmt(y - r)} ${fmt(x + r)} ${fmt(y - k)} ${fmt(x + r)} ${fmt(y)} c f`,
    );
  }
  return doc.context.flateStream(ops.join('\n'), {
    Type: 'Pattern',
    PatternType: 1,
    PaintType: color ? 1 : 2,
    TilingType: 1,
    BBox: [0, 0, cellW, cellH],
    XStep: cellW,
    YStep: cellH,
    // The markup's turn (clockwise on the page), as this space sees it.
    ...(rotation ? { Matrix: rotationMatrix(rotation * Math.sign(a * d - b * c)) } : {}),
  });
}

function rotationMatrix(degrees: number): number[] {
  const t = (degrees * Math.PI) / 180;
  return [Math.cos(t), Math.sin(t), -Math.sin(t), Math.cos(t), 0, 0];
}

function underlineOps(x: number, y: number, w: number, size: number): string {
  return `${fmt(Math.max(size * 0.06, 0.25))} w 0 J [] 0 d ${fmt(x)} ${fmt(y)} m ${fmt(x + w)} ${fmt(y)} l S`;
}

/** Builds (and caches per document) a Form XObject for a vector custom count symbol around (0, 0). */
function countSymbolForm(ctx: Ctx, sym: CountSymbol): PDFRef | null {
  if (!sym.markups?.length) return null;
  const key = countSymbolKey(sym);
  const cached = ctx.countSymbols.get(key);
  if (cached) return cached;
  const box: [number, number, number, number] = [-20, -20, 20, 20];
  const subCtx: Ctx = { ...ctx, matrix: [1, 0, 0, 1, 0, 0] };
  const xobj: LiteralObject = {};
  const ops: string[] = [];
  sym.markups.forEach((sub, i) => {
    const name = `S${i}`;
    xobj[name] = appearance(subCtx, { ...sub, style: { ...sub.style, showLabel: false } }, box);
    ops.push(`/${name} Do`);
  });
  const ref = ctx.doc.context.register(
    ctx.doc.context.flateStream(ops.join('\n'), {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: box,
      Resources: { XObject: xobj },
    }),
  );
  ctx.countSymbols.set(key, ref);
  return ref;
}

/** Appends drawing ops for a count markup's custom symbol (picture or vector markups) at each point. */
function appendCountSymbolOps(ctx: Ctx, m: Markup, ops: string[], xobjects: LiteralObject, name: string) {
  const sym = m.type === 'count' ? m.style.countSymbol : undefined;
  if (!sym) return;
  const r = markerSize(m);
  if (sym.image) {
    const img = ctx.images.get(sym.image);
    if (!img) return;
    const { w, h } = countSymbolImageBox(sym.aspect ?? img.width / Math.max(1, img.height), r);
    xobjects[name] = img.ref;
    for (const [x, y] of m.points) {
      ops.push('q /GS1 gs', `${fmt(w)} 0 0 ${fmt(-h)} ${fmt(x - w / 2)} ${fmt(y + h / 2)} cm`, `/${name} Do`, 'Q');
    }
  } else if (sym.markups?.length) {
    const form = countSymbolForm(ctx, sym);
    if (!form) return;
    const k = r / COUNT_SYMBOL_REF;
    xobjects[name] = form;
    for (const [x, y] of m.points) {
      ops.push('q /GS1 gs', `${fmt(k)} 0 0 ${fmt(k)} ${fmt(x)} ${fmt(y)} cm`, `/${name} Do`, 'Q');
    }
  }
}

function appearance(ctx: Ctx, m: Markup, rect: [number, number, number, number]): PDFRef {
  const { doc, matrix } = ctx;
  const { style } = m;
  const strokeAlpha = style.opacity * (style.strokeOpacity ?? 1);
  const fillAlpha = style.opacity * (style.fillOpacity ?? 1);
  const [sr, sg, sb] = rgb(style.stroke);
  const [tr, tg, tb] = rgb(textColor(style));
  const dash = style.dashArray ?? dashPattern(style.dash, style.width);
  const ops: string[] = ['q', `${matrix.map(fmt).join(' ')} cm`];
  if (m.rotation) {
    // Turn about the box's centre in page space (clockwise, as y points down).
    const [cx, cy] = rotationCentre(m);
    const a = (m.rotation * Math.PI) / 180;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    ops.push(`${[cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos].map(fmt).join(' ')} cm`);
  }
  ops.push('/GS0 gs', `${fmt(style.width)} w`, endOps(m.type), `${fmt(sr)} ${fmt(sg)} ${fmt(sb)} RG`);
  const dots = hasDots(style);
  const cap = strokeEnds(m.type).cap === 'round' ? 1 : 0;
  let hatchPattern: PDFRef | null = null;
  const artFonts: Record<string, PDFRef> = {};
  const measure = (text: string, family: ArtText['font'], bold: boolean, italic: boolean, size: number) => {
    const font = ctx.fonts.get(artStandardFont({ font: family, bold, italic }));
    return font ? font.widthOfTextAtSize(safeText(font, text), size) : text.length * size * 0.55;
  };
  const fillOnly = blendsFillOnly(m);
  // A line broken around its text is clipped to everything but the text's box.
  const gap = lineGap(m, ctx.scale, (t) => {
    const font = ctx.fonts.get(standardFont(style, isMeasureKind(m.type)))!;
    return font.widthOfTextAtSize(safeText(font, t), style.fontSize ?? 10);
  });
  if (gap) ops.push('q', '-100000 -100000 200000 200000 re', pathOps([...gap.map(([x, y], i): PathCmd => [i ? 'L' : 'M', x, y]), ['Z']]), 'W* n');
  const outline = brokenAroundLabels(
    markupShape(m),
    m,
    ctx.scale,
    (t) => {
      const font = ctx.fonts.get(standardFont(style, true))!;
      return font.widthOfTextAtSize(safeText(font, t), labelStyle(m).size);
    },
    dash.length > 0,
  );
  for (const part of styledParts(outline, style.lineStyle, style.width, measure)) {
    if (part.art) {
      ops.push(...artOps(part.art, ctx, [sr, sg, sb], artFonts));
      continue;
    }
    if (part.hatch && part.clip) {
      const draw = hatchDraw(part.hatch.id, part.hatch.scale, part.hatch.spec);
      if (draw) {
        const [hr, hg, hb] = rgb(part.hatch.color);
        hatchPattern = doc.context.register(hatchPatternStream(doc, draw, matrix, m.rotation));
        ops.push(
          'q',
          pathOps(part.clip),
          part.evenOdd ? 'W* n' : 'W n',
          '/GSH gs',
          '/CsH cs',
          `${fmt(hr)} ${fmt(hg)} ${fmt(hb)} /P0 scn`,
          pathOps(part.clip),
          part.evenOdd ? 'f*' : 'f',
          'Q',
        );
      }
      continue;
    }
    // A filled shape that blends its fill only: the fill on its own (GSF, with the blend mode), then its line.
    if (fillOnly && part.fill && !part.decoration) {
      const [fr, fg, fb] = rgb(part.fill);
      ops.push('q /GSF gs', `${fmt(fr)} ${fmt(fg)} ${fmt(fb)} rg`, pathOps(part.path), part.evenOdd ? 'f*' : 'f', 'Q');
      if (!part.stroke) continue;
      ops.push(`/GS0 gs ${dashOp(dash)}`);
      if (dots) ops.push('1 J');
      ops.push(pathOps(part.path), 'S');
      continue;
    }
    ops.push(part.decoration ? '/GSD gs [] 0 d' : `/GS0 gs ${dashOp(dash)}`);
    if (dots) ops.push(part.decoration ? `${cap} J` : '1 J');
    ops.push(pathOps(part.path));
    if (part.fill) {
      const [fr, fg, fb] = rgb(part.fill);
      ops.push(`${fmt(fr)} ${fmt(fg)} ${fmt(fb)} rg`);
    }
    const star = part.evenOdd ? '*' : '';
    ops.push(part.fill && part.stroke ? `B${star}` : part.fill ? `f${star}` : part.stroke ? 'S' : 'n');
  }
  if (gap) ops.push('Q');
  ops.push('[] 0 d');
  const countXObjects: LiteralObject = {};
  appendCountSymbolOps(ctx, m, ops, countXObjects, 'CS0');

  const blendName = pdfBlendName(m);
  // With the fill alone blending (fillOnly), the lines and text do not: the fill and hatch carry /BM.
  const bm = blendName && !fillOnly ? { BM: blendName } : {};
  const bmExplicit = m.style.blendMode ? bm : {};
  const fillBm = blendName && fillOnly ? { BM: blendName } : {};
  const resources: LiteralObject = {
    ExtGState: {
      GS0: { Type: 'ExtGState', CA: strokeAlpha, ca: fillAlpha, ...bm },
      GSD: { Type: 'ExtGState', CA: strokeAlpha, ca: strokeAlpha, ...bmExplicit },
      GS1: { Type: 'ExtGState', CA: style.opacity, ca: style.opacity, ...bmExplicit },
      GSL: { Type: 'ExtGState', CA: 0.85 * style.opacity, ca: 0.85 * style.opacity },
      GSH: { Type: 'ExtGState', CA: fillAlpha, ca: fillAlpha, ...fillBm },
      GSF: { Type: 'ExtGState', CA: strokeAlpha, ca: fillAlpha, ...fillBm },
    },
  };
  if (hatchPattern) {
    resources.Pattern = { P0: hatchPattern };
    resources.ColorSpace = { CsH: ['Pattern', 'DeviceRGB'] };
  }

  for (const label of drawnLabels(m, ctx.scale)) {
    const font = ctx.fonts.get(standardFont(style, true))!;
    const { size, background } = labelStyle(m);
    const texts = label.lines.map((l) => safeText(font, l));
    const { w, h, ys } = labelBox(texts, size, (t) => font.widthOfTextAtSize(t, size));
    let [x, y] = label.at;
    // A turned label is drawn about its own centre.
    if (label.angle) {
      const [cos, sin] = [Math.cos(label.angle), Math.sin(label.angle)];
      ops.push('q', `${[cos, sin, -sin, cos, x, y].map(fmt).join(' ')} cm`);
      x = y = 0;
    }
    if (label.boxed) {
      // A typed quantity's tag: filled, with a dashed border.
      const [br, bg, bb] = rgb(style.fill ?? '#ffffff');
      const [sr, sg, sb] = rgb(style.stroke);
      const bw = Math.max(0.5, style.width);
      ops.push(
        `/GS1 gs ${fmt(br)} ${fmt(bg)} ${fmt(bb)} rg`,
        `${fmt(x - w / 2)} ${fmt(y - h / 2)} ${fmt(w)} ${fmt(h)} re f`,
        `${fmt(sr)} ${fmt(sg)} ${fmt(sb)} RG ${fmt(bw)} w ${dashOp(dash.length ? dash : [bw * 3, bw * 2])}`,
        `${fmt(x - w / 2)} ${fmt(y - h / 2)} ${fmt(w)} ${fmt(h)} re S`,
        '[] 0 d',
      );
    } else if (background) {
      const [br, bg, bb] = rgb(background);
      ops.push(`/GSL gs ${fmt(br)} ${fmt(bg)} ${fmt(bb)} rg`, `${fmt(x - w / 2)} ${fmt(y - h / 2)} ${fmt(w)} ${fmt(h)} re f`);
    }
    texts.forEach((text, i) => {
      const textW = font.widthOfTextAtSize(text, size);
      const ly = y + ys[i]!;
      ops.push(
        '/GS1 gs',
        `${fmt(tr)} ${fmt(tg)} ${fmt(tb)} rg`,
        'BT',
        `/F0 ${fmt(size)} Tf`,
        // Page space is y-down; flip the text matrix so glyphs stay upright. Baseline sits ~0.35em
        // below the line's vertical center.
        `1 0 0 -1 ${fmt(x - textW / 2)} ${fmt(ly + size * 0.35)} Tm`,
        `${font.encodeText(text).toString()} Tj`,
        'ET',
      );
      if (style.underline) ops.push(`${fmt(tr)} ${fmt(tg)} ${fmt(tb)} RG`, underlineOps(x - textW / 2, ly + size * 0.45, textW, size));
      if (style.strikethrough) ops.push(`${fmt(tr)} ${fmt(tg)} ${fmt(tb)} RG`, underlineOps(x - textW / 2, ly, textW, size));
    });
    if (label.angle) ops.push('Q');
    resources.Font = { F0: font.ref };
  }

  const dim = dimensionText(m);
  if (dim) {
    const font = ctx.fonts.get(standardFont(style, false))!;
    const text = safeText(font, dim.text);
    const w = font.widthOfTextAtSize(text, dim.size);
    const cos = Math.cos(dim.angle);
    const sin = Math.sin(dim.angle);
    // Centred on its point along the line, the baseline just above it; glyphs flipped upright.
    // Inline, `at` is the text's middle: the baseline goes a little below it.
    const drop = dim.inline ? dim.size * 0.35 : 0;
    const x = dim.at[0] - (w / 2) * cos - drop * sin;
    const y = dim.at[1] - (w / 2) * sin + drop * cos;
    ops.push('/GS1 gs', `${fmt(tr)} ${fmt(tg)} ${fmt(tb)} rg`, 'BT', `/F0 ${fmt(dim.size)} Tf`, `${[cos, sin, sin, -cos, x, y].map(fmt).join(' ')} Tm`, `${font.encodeText(text).toString()} Tj`, 'ET');
    resources.Font = { F0: font.ref };
  }

  const flow = connectorLabel(m);
  if (flow) {
    const font = ctx.fonts.get(standardFont(style, false))!;
    const text = safeText(font, flow.text);
    const textW = font.widthOfTextAtSize(text, flow.size);
    const w = textW + flow.size * 0.6;
    const h = flow.size * 1.4;
    const [x, y] = flow.at;
    const background = labelStyle(m).background;
    if (background) {
      const [br, bg, bb] = rgb(background);
      ops.push(`/GS1 gs ${fmt(br)} ${fmt(bg)} ${fmt(bb)} rg`, `${fmt(x - w / 2)} ${fmt(y - h / 2)} ${fmt(w)} ${fmt(h)} re f`);
    }
    ops.push('/GS1 gs', `${fmt(tr)} ${fmt(tg)} ${fmt(tb)} rg`, 'BT', `/F0 ${fmt(flow.size)} Tf`, `1 0 0 -1 ${fmt(x - textW / 2)} ${fmt(y + flow.size * 0.35)} Tm`, `${font.encodeText(text).toString()} Tj`, 'ET');
    resources.Font = { F0: font.ref };
  }

  const vector = hasVector(m) ? ctx.pictures.get(m.vector.pdf) : undefined;
  const image = vector ? undefined : (isImageType(m.type) || m.type === 'attachment') && m.image ? ctx.images.get(m.image) : undefined;
  if (vector && hasVector(m)) {
    // The area's own page as a form: its user space to its shown space, stretched (and flipped)
    // over the picture's rectangle, clipped to the box. Markups that were over it follow as a picture.
    const { clip } = imageFrame(m);
    const place = pictureMatrix(m);
    const cm = multiply(vector.toShown, place);
    ops.push('q /GS1 gs', `${fmt(clip.x)} ${fmt(clip.y)} ${fmt(clip.w)} ${fmt(clip.h)} re W n`, `${cm.map(fmt).join(' ')} cm`, '/Fm0 Do', 'Q');
    const xobjects: LiteralObject = { Fm0: vector.page.ref };
    const overlay = m.vector.overlay ? ctx.images.get(m.vector.overlay) : undefined;
    if (overlay) {
      // Image space is a unit square with y up, laid over the shown space of the area.
      const o = multiply([m.vector.width, 0, 0, -m.vector.height, 0, m.vector.height], place);
      ops.push('q /GS1 gs', `${fmt(clip.x)} ${fmt(clip.y)} ${fmt(clip.w)} ${fmt(clip.h)} re W n`, `${o.map(fmt).join(' ')} cm`, '/Im0 Do', 'Q');
      xobjects.Im0 = overlay.ref;
    }
    resources.XObject = xobjects;
  }
  if (image) {
    const { clip, full } = imageFrame(m);
    // Image space is a unit square with y up; page space is y down. A cropped picture is drawn
    // whole and clipped to its box, so other PDF readers show the same part this app does.
    const clipOps = full === clip ? [] : [`${fmt(clip.x)} ${fmt(clip.y)} ${fmt(clip.w)} ${fmt(clip.h)} re W n`];
    ops.push('q /GS1 gs', ...clipOps, `${fmt(full.w)} 0 0 ${fmt(-full.h)} ${fmt(full.x)} ${fmt(full.y + full.h)} cm`, '/Im0 Do', 'Q');
    resources.XObject = { Im0: image.ref };
  }

  if (isTextType(m.type) && m.text && spansOf(m).length) {
    // Styled parts: each run in the font of its weight and slant, its own colour and decoration.
    const size = style.fontSize ?? 12;
    const b = contentBox(m);
    const names = new Map<FontKey, string>();
    const refs: Record<string, PDFRef> = {};
    const fontOf = (bold: boolean, italic: boolean, family = style.fontFamily) => {
      const key = standardFont({ ...style, bold, italic, fontFamily: family }, false);
      const font = ctx.fonts.get(key)!;
      if (!names.has(key)) {
        names.set(key, `F${names.size}`);
        refs[names.get(key)!] = font.ref;
      }
      return { font, name: names.get(key)! };
    };
    const clean = (font: PDFFont, t: string) => safeText(font, t.replace(/\t/g, '    '));
    const own = fontOf(!!style.bold, !!style.italic).font;
    const lines = textBoxLines(m, (t) => own.widthOfTextAtSize(clean(own, t), size), (t, bold, italic, runSize = size, family) => {
      const { font } = fontOf(bold, italic, family);
      return font.widthOfTextAtSize(clean(font, t), runSize);
    });
    ops.push('/GS1 gs', `${fmt(b.x)} ${fmt(b.y)} ${fmt(b.w)} ${fmt(b.h)} re W n`);
    const decorations: string[] = [];
    for (const line of lines) {
      const baseline = line.y + textBaselineOffset({ ...style, fontSize: line.size ?? size });
      for (const run of line.runs ?? []) {
        if (!run.text) continue;
        const { font, name } = fontOf(run.bold, run.italic, run.font);
        const runSize = run.size ?? size;
        const y = baseline - (run.rise ?? 0);
        const top = y - textBaselineOffset({ ...style, fontSize: runSize });
        const sx = (run.scaleX ?? 100) / 100;
        const tw = (sx !== 1 ? line.gap / sx : line.gap) + (run.wordSpacing ?? 0);
        const [r, g, bl] = rgb(run.color);
        ops.push(
          `${fmt(r)} ${fmt(g)} ${fmt(bl)} rg`,
          'BT',
          `/${name} ${fmt(runSize)} Tf`,
          `1 0 0 -1 ${fmt(run.x)} ${fmt(y)} Tm`,
          `${fmt(run.charSpacing ?? 0)} Tc`,
          `${fmt(tw)} Tw`,
          `${fmt(run.scaleX ?? 100)} Tz`,
          `${font.encodeText(clean(font, run.text)).toString()} Tj`,
          'ET',
        );
        if (/^\s*$/.test(run.text)) continue;
        if (run.underline) decorations.push(`${fmt(r)} ${fmt(g)} ${fmt(bl)} RG`, underlineOps(run.x, top + runSize * 0.98, run.width, runSize));
        if (run.strikethrough) decorations.push(`${fmt(r)} ${fmt(g)} ${fmt(bl)} RG`, underlineOps(run.x, top + runSize * 0.55, run.width, runSize));
      }
    }
    ops.push('0 Tc 0 Tw 100 Tz', ...decorations);
    resources.Font = refs;
  } else if (isTextType(m.type) && m.text) {
    const font = ctx.fonts.get(standardFont(style, false))!;
    const b = contentBox(m);
    const size = style.fontSize ?? 12;
    const lines = textBoxLines({ ...m, text: safeParagraphs(font, m.text) }, (s) => font.widthOfTextAtSize(s, size));
    const ascent = textBaselineOffset({ ...style, fontSize: size });
    ops.push('/GS1 gs', `${fmt(tr)} ${fmt(tg)} ${fmt(tb)} rg`, `${fmt(b.x)} ${fmt(b.y)} ${fmt(b.w)} ${fmt(b.h)} re W n`, 'BT', `/F0 ${fmt(size)} Tf`);
    for (const line of lines) {
      // Page space is y-down; flip the text matrix so glyphs stay upright.
      ops.push(`1 0 0 -1 ${fmt(line.x)} ${fmt(line.y + ascent)} Tm`, `${fmt(line.gap)} Tw`, `${font.encodeText(line.text).toString()} Tj`);
    }
    ops.push('0 Tw', 'ET');
    if (style.underline) {
      ops.push(`${fmt(tr)} ${fmt(tg)} ${fmt(tb)} RG`);
      for (const line of lines) if (line.text) ops.push(underlineOps(line.x, line.y + size * 0.98, line.width, size));
    }
    if (style.strikethrough) {
      ops.push(`${fmt(tr)} ${fmt(tg)} ${fmt(tb)} RG`);
      for (const line of lines) if (line.text) ops.push(underlineOps(line.x, line.y + size * 0.55, line.width, size));
    }
    resources.Font = { F0: font.ref };
  }

  const stampArt = m.type === 'stamp' ? m.stamp?.art : undefined;
  if (stampArt) {
    // A picture with its text over it, the text placed by fractions of the box.
    const b = boundsOf(m.points);
    const picture = ctx.images.get(stampArt.image);
    if (picture) {
      ops.push('q /GS1 gs', `${fmt(b.w)} 0 0 ${fmt(-b.h)} ${fmt(b.x)} ${fmt(b.y + b.h)} cm`, '/Im0 Do', 'Q');
      resources.XObject = { Im0: picture.ref };
    }
    const fonts: Record<string, PDFRef> = {};
    ops.push('/GS1 gs', 'BT');
    for (const t of stampArt.texts) {
      const fontName = t.bold ? (t.italic ? StandardFonts.HelveticaBoldOblique : StandardFonts.HelveticaBold) : t.italic ? StandardFonts.HelveticaOblique : StandardFonts.Helvetica;
      const font = ctx.fonts.get(fontName);
      if (!font) continue;
      fonts[fontName] = font.ref;
      const size = t.size * b.h;
      const text = safeText(font, t.text);
      const w = font.widthOfTextAtSize(text, size);
      // Shrunk to fit the text's box width, as the canvas does.
      const fit = Math.min(1, (t.w * b.w) / Math.max(w, 1e-6));
      const drawn = w * fit;
      const left = b.x + t.x * b.w;
      const x = t.align === 'left' ? left : t.align === 'right' ? left + t.w * b.w - drawn : left + (t.w * b.w - drawn) / 2;
      const [r, g, bl] = rgb(t.color);
      ops.push(`${fmt(r)} ${fmt(g)} ${fmt(bl)} rg`, `/${fontName} ${fmt(size * fit)} Tf`, `1 0 0 -1 ${fmt(x)} ${fmt(b.y + (t.y + t.h / 2) * b.h + size * fit * 0.35)} Tm`, `${font.encodeText(text).toString()} Tj`);
    }
    ops.push('ET');
    resources.Font = fonts;
  } else if (m.type === 'stamp' && m.stamp) {
    const bold = ctx.fonts.get(StandardFonts.HelveticaBold)!;
    const regular = ctx.fonts.get(StandardFonts.Helvetica)!;
    const [sr, sg, sb] = rgb(style.stroke);
    const lines = stampLayout(boundsOf(m.points), m.stamp, (s, b) => (b ? bold : regular).widthOfTextAtSize(safeText(b ? bold : regular, s), 1));
    ops.push('/GS1 gs', `${fmt(sr)} ${fmt(sg)} ${fmt(sb)} rg`, 'BT');
    for (const line of lines) {
      const font = line.bold ? bold : regular;
      const t = safeText(font, line.text);
      const w = font.widthOfTextAtSize(t, line.size);
      // Centred on its point (or starting at it); the baseline sits about a third of the size below the middle.
      const x = line.align === 'left' ? line.x : line.x - w / 2;
      ops.push(`/${line.bold ? 'F1' : 'F0'} ${fmt(line.size)} Tf`, `1 0 0 -1 ${fmt(x)} ${fmt(line.y + line.size * 0.35)} Tm`, `${font.encodeText(t).toString()} Tj`);
    }
    ops.push('ET');
    // Tick boxes, outlined in the stamp's colour.
    const boxes = lines.filter((l) => l.box);
    if (boxes.length) ops.push('q');
    for (const { box } of boxes) {
      if (!box) continue;
      ops.push(`${fmt(sr)} ${fmt(sg)} ${fmt(sb)} RG`, '[] 0 d', `${fmt(box.size * 0.1)} w`, `${fmt(box.x)} ${fmt(box.y)} ${fmt(box.size)} ${fmt(box.size)} re S`);
      if (box.ticked) {
        const [[ax, ay], [bx, by], [cx, cy]] = stampTick(box) as [[number, number], [number, number], [number, number]];
        ops.push(`${fmt(box.size * 0.16)} w`, '1 J 1 j', `${fmt(ax)} ${fmt(ay)} m ${fmt(bx)} ${fmt(by)} l ${fmt(cx)} ${fmt(cy)} l S`, '0 J 0 j');
      }
    }
    if (boxes.length) ops.push('Q');
    resources.Font = { F0: regular.ref, F1: bold.ref };
  }

  if (m.type === 'table') {
    // The grid is drawn with the shape; each cell's text is laid out in its box and clipped to it,
    // in the cell's own font, size and colour. The table's font is F0, any others F1, F2, ...
    const tableFont = ctx.fonts.get(standardFont(style, false))!;
    const fontNames = new Map<FontKey, string>([[standardFont(style, false), 'F0']]);
    const fontRefs: Record<string, PDFRef> = { F0: tableFont.ref };
    for (const cell of tableCells(m)) {
      if (!cell.text) continue;
      const { x, y, w, h } = cell.rect;
      const fontName = standardFont(cell.style, false);
      const font = ctx.fonts.get(fontName)!;
      if (!fontNames.has(fontName)) {
        fontNames.set(fontName, `F${fontNames.size}`);
        fontRefs[fontNames.get(fontName)!] = font.ref;
      }
      const size = cell.style.fontSize ?? 12;
      const ascent = textBaselineOffset({ ...cell.style, fontSize: size });
      const [cr, cg, cb] = rgb(textColor(cell.style));
      const lines = textBoxLines(tableCellText(m, { rect: cell.rect, text: safeParagraphs(font, cell.text), style: cell.style }), (s) => font.widthOfTextAtSize(s, size));
      ops.push('q', '/GS1 gs', `${fmt(cr)} ${fmt(cg)} ${fmt(cb)} rg`, `${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)} re W n`, 'BT', `/${fontNames.get(fontName)} ${fmt(size)} Tf`);
      for (const line of lines) ops.push(`1 0 0 -1 ${fmt(line.x)} ${fmt(line.y + ascent)} Tm`, `${fmt(line.gap)} Tw`, `${font.encodeText(line.text).toString()} Tj`);
      ops.push('ET');
      if (cell.style.underline) {
        ops.push(`${fmt(cr)} ${fmt(cg)} ${fmt(cb)} RG`);
        for (const line of lines) if (line.text) ops.push(underlineOps(line.x, line.y + size * 0.98, line.width, size));
      }
      ops.push('Q');
    }
    resources.Font = fontRefs;
  }

  if (m.type === 'legend') {
    // Title and one band per row: a swatch in the row's colour, its name, quantity and total.
    const font = ctx.fonts.get(standardFont(style, false))!;
    const rows = legendRows(m, ctx.all, ctx.scaleFor, ctx.scaleOf);
    const L = legendLayout(m, Math.max(rows.length, 1));
    const size = L.fontSize;
    const baseline = (y: number, h: number) => y + h / 2 + size * 0.35;
    const text = (s: string, x: number, y: number, align: 'left' | 'right') => {
      const t = safeText(font, s);
      const w = font.widthOfTextAtSize(t, size);
      ops.push(`1 0 0 -1 ${fmt(align === 'right' ? x - w : x)} ${fmt(y)} Tm`, `${font.encodeText(t).toString()} Tj`);
    };
    const bandH = L.rows[0]!.h;
    ops.push('/GS1 gs', `${fmt(L.box.x)} ${fmt(L.box.y)} ${fmt(L.box.w)} ${fmt(L.box.h)} re W n`);
    for (const [i, row] of rows.entries()) {
      const r = L.rows[i]!;
      // A band separator, then the symbol drawn as a small copy of the markup, as on screen.
      const [dr, dg, db] = rgb(style.stroke);
      ops.push('q', `${fmt(dr)} ${fmt(dg)} ${fmt(db)} RG 0.5 w`, `${fmt(L.box.x)} ${fmt(r.y)} m ${fmt(L.box.x + L.box.w)} ${fmt(r.y)} l S`, 'Q');
      const symbol = legendSymbol(row.sample, r.symbol);
      if (symbol.type === 'count' && symbol.style.countSymbol) {
        appendCountSymbolOps(ctx, symbol, ops, countXObjects, `LC${i}`);
      } else {
        const [cr, cg, cb] = rgb(symbol.style.stroke);
        ops.push('q', `${fmt(cr)} ${fmt(cg)} ${fmt(cb)} RG`, `${fmt(symbol.style.width)} w`, endOps(symbol.type), ...(hasDots(symbol.style) ? ['1 J'] : []), dashOp(symbol.style.dashArray ?? dashPattern(symbol.style.dash, symbol.style.width)));
        for (const part of markupShape(symbol)) {
          if (part.hatch && part.clip) continue;
          ops.push(pathOps(part.path));
          if (part.fill) {
            const [fr, fg, fb] = rgb(part.fill);
            ops.push(`${fmt(fr)} ${fmt(fg)} ${fmt(fb)} rg`);
          }
          const star = part.evenOdd ? '*' : '';
          ops.push(part.fill && part.stroke ? `B${star}` : part.fill ? `f${star}` : part.stroke ? 'S' : 'n');
        }
        ops.push('Q');
      }
    }
    ops.push(`${fmt(tr)} ${fmt(tg)} ${fmt(tb)} rg`, 'BT', `/F0 ${fmt(size)} Tf`);
    text('Legend', L.title.x, baseline(L.box.y, bandH), 'left');
    rows.forEach((row, i) => {
      const r = L.rows[i]!;
      text(row.label, r.labelX, baseline(r.y, r.h), 'left');
      text(String(row.count), r.countX, baseline(r.y, r.h), 'right');
      if (row.measure) text(row.measure, r.measureX, baseline(r.y, r.h), 'right');
    });
    ops.push('ET');
    resources.Font = { F0: font.ref };
  }
  ops.push('Q');
  if (Object.keys(artFonts).length) resources.Font = { ...(resources.Font as LiteralObject | undefined), ...artFonts };
  if (Object.keys(countXObjects).length) resources.XObject = { ...(resources.XObject as LiteralObject | undefined), ...countXObjects };

  const stream = doc.context.flateStream(ops.join('\n'), {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: rect,
    Resources: resources,
  });
  return doc.context.register(stream);
}

/** PDF line ending names (ISO 32000 table 176) for each of ours. */
const PDF_LINE_ENDINGS: Record<LineEnding, string> = {
  none: 'None',
  openArrow: 'OpenArrow',
  closedArrow: 'ClosedArrow',
  filledArrow: 'ClosedArrow',
  reverseOpenArrow: 'ROpenArrow',
  reverseClosedArrow: 'RClosedArrow',
  filledReverseArrow: 'RClosedArrow',
  circle: 'Circle',
  filledCircle: 'Circle',
  square: 'Square',
  filledSquare: 'Square',
  diamond: 'Diamond',
  filledDiamond: 'Diamond',
  tick: 'Butt',
  slash: 'Slash',
};

/** A custom line style's pattern as PDF values: its text as literal strings, as Bluebeam writes it. */
function lineStyleValue(v: unknown): unknown {
  if (typeof v === 'string') return /^[ -~]*$/.test(v) ? PDFString.of(v) : PDFHexString.fromText(v);
  return Array.isArray(v) ? v.map(lineStyleValue) : v;
}

/** Bluebeam's cloud intensity (0–2) for a cloud's arc size: about 3 pt per step. */
function cloudEffect(m: Markup): LiteralObject {
  if (m.style.noCloud) return { S: 'S', I: 0 };
  // /Invert is Bluebeam's key for scallops that face inward.
  return { S: 'C', I: Math.max(0, Math.min(2, Math.round((m.style.arcRadius ?? 6) / 3))), ...(m.style.cloudInside ? { Invert: true } : {}) };
}

/**
 * A dimension line's /LL leader length: the offset of the line from its points, positive on the
 * left of the direction in user space (ours is positive the other way in page space, y down).
 */
function leaderLength(m: Markup, matrix: Matrix): LiteralObject {
  const offset = m.style.leader;
  if (!offset || m.points.length < 2) return {};
  const [a, b] = [m.points[0]!, m.points[m.points.length - 1]!];
  const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  // Our offset point in page space, then which side of the user-space line it lands on.
  const p: Point = [(a[0] + b[0]) / 2 - ((b[1] - a[1]) / d) * offset, (a[1] + b[1]) / 2 + ((b[0] - a[0]) / d) * offset];
  const [ua, ub, up] = [a, b, p].map((q) => apply(matrix, q)) as [Point, Point, Point];
  const side = Math.sign((ub[0] - ua[0]) * (up[1] - ua[1]) - (ub[1] - ua[1]) * (up[0] - ua[0]));
  return { LL: side * Math.abs(offset) };
}

/** A markup's bounds with its measurement label and dimension text, which its appearance draws too. */
function boundsWithText(ctx: Ctx, m: Markup): { x: number; y: number; w: number; h: number } {
  let { x, y, w, h } = markupBounds(m);
  let x1 = x + w;
  let y1 = y + h;
  const take = (cx: number, cy: number, rx: number, ry: number) => {
    x = Math.min(x, cx - rx);
    y = Math.min(y, cy - ry);
    x1 = Math.max(x1, cx + rx);
    y1 = Math.max(y1, cy + ry);
  };
  const labelFont = ctx.fonts.get(standardFont(m.style, true));
  if (labelFont) {
    const { size } = labelStyle(m);
    for (const l of drawnLabels(m, ctx.scale)) {
      const box = labelBox(l.lines.map((t) => safeText(labelFont, t)), size, (t) => labelFont.widthOfTextAtSize(t, size));
      const [rx, ry] = [box.w / 2, box.h / 2];
      // A turned label reaches as far as its corners do.
      const [cos, sin] = [Math.abs(Math.cos(l.angle)), Math.abs(Math.sin(l.angle))];
      take(l.at[0], l.at[1], rx * cos + ry * sin, rx * sin + ry * cos);
    }
  }
  const dim = dimensionText(m);
  const dimFont = ctx.fonts.get(standardFont(m.style, false));
  if (dim && dimFont) {
    const r = dimFont.widthOfTextAtSize(safeText(dimFont, dim.text), dim.size) / 2 + dim.size;
    take(dim.at[0], dim.at[1], r, r);
  }
  // A custom line style reaches off the line: symbols, text and parallel lines.
  if (m.style.lineStyle) {
    const reach = lineStyleReach(m.style.lineStyle, m.style.width);
    x -= reach;
    y -= reach;
    x1 += reach;
    y1 += reach;
  }
  return { x, y, w: x1 - x, h: y1 - y };
}

/**
 * Bluebeam's Arc tool writes a Circle annotation (/IT /CircleArc) of the circle the arc is part of.
 * A three-point arc goes out as that, so it is still an arc when Bluebeam edits it, rather than a
 * polyline. Three points in a line have no circle and stay a polyline.
 */
function bluebeamArc(m: Markup): Markup {
  if (m.type !== 'arc' || m.points.length < 3) return m;
  const [a, via, b] = m.points as [Point, Point, Point];
  const circle = circleThrough(a, via, b);
  if (!circle) return m;
  const { cx, cy, r } = circle;
  const angle = (p: Point) => Math.atan2(p[1] - cy, p[0] - cx);
  const turn = (from: number, to: number) => (((to - from) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  // As `arcPoints` sweeps it: positive is clockwise on the page (y down).
  let sweep = turn(angle(a), angle(b));
  if (turn(angle(a), angle(via)) > sweep) sweep -= 2 * Math.PI;
  // An elliptical arc runs counter-clockwise from its first angle to its second, measured as on paper.
  const paper = (p: Point) => ((((-angle(p) * 180) / Math.PI) % 360) + 360) % 360;
  const clockwise = sweep > 0;
  const [startCap, endCap] = lineEnds(m);
  return {
    ...m,
    type: 'ellipticalArc',
    points: [[cx - r, cy - r], [cx + r, cy + r]],
    arcAngles: clockwise ? [paper(b), paper(a)] : [paper(a), paper(b)],
    // Line endings belong to the arc's ends: swapped when it is described from its far end.
    style: { ...m.style, startCap: clockwise ? endCap : startCap, endCap: clockwise ? startCap : endCap },
  };
}

function annotationDict(ctx: Ctx, source: Markup): PDFDict {
  const { doc, matrix } = ctx;
  const m = withExportFont(ctx, bluebeamArc(source));
  const b = boundsWithText(ctx, m);
  const corners = [apply(matrix, [b.x, b.y]), apply(matrix, [b.x + b.w, b.y + b.h])];
  const rect: [number, number, number, number] = [
    Math.min(corners[0]![0], corners[1]![0]),
    Math.min(corners[0]![1], corners[1]![1]),
    Math.max(corners[0]![0], corners[1]![0]),
    Math.max(corners[0]![1], corners[1]![1]),
  ];
  if (m.type === 'callout' && m.points.length >= 4) {
    // A callout's box goes in /RD, whose top and bottom insets Bluebeam reads the other way up from
    // other readers: equal ones (Rect grown to match) mean the same box to all of them. A turned
    // callout's box before its turn may reach past the turned one's bounds: Rect holds both.
    const ub = calloutUserBox(matrix, m);
    rect[0] = Math.min(rect[0], ub[0]);
    rect[2] = Math.max(rect[2], ub[2]);
    const ys = [ub[1], ub[3]];
    const inset = Math.max(rect[3] - Math.max(...ys), Math.min(...ys) - rect[1], 0);
    rect[1] = Math.min(...ys) - inset;
    rect[3] = Math.max(...ys) + inset;
  }
  // A boxless text box has no border for other readers to draw.
  const borderWidth = (m.style.noBox && m.type === 'text') || (m.style.borderless && (m.type === 'text' || m.type === 'callout')) ? 0 : m.style.width;
  // Revu draws a Square or Circle's line half its width inside /Rect less /RD, and writes /RD as that
  // half: /Rect needs a whole width of room outside the middle of the line.
  const boxShape = m.type === 'rect' || m.type === 'ellipse' || m.type === 'ellipticalArc';
  // A turned one's /Rect stays the bounds of the turned shape.
  if (boxShape && !m.rotation) {
    const box = boundsOf(m.points.map((p) => apply(matrix, p)));
    rect[0] = Math.min(rect[0], box.x - borderWidth);
    rect[1] = Math.min(rect[1], box.y - borderWidth);
    rect[2] = Math.max(rect[2], box.x + box.w + borderWidth);
    rect[3] = Math.max(rect[3], box.y + box.h + borderWidth);
  }
  const arcTurn = turnedArc(matrix, m);
  if (arcTurn) {
    // Bluebeam reads a turned arc's ellipse as /Rect less /RD, about the middle of /Rect, before its
    // /Rotation: Rect, centred on the ellipse, holds both that box and the turned arc.
    const [cx, cy] = arcTurn.centre;
    const hx = Math.max(cx - rect[0], rect[2] - cx, arcTurn.rx + borderWidth);
    const hy = Math.max(cy - rect[1], rect[3] - cy, arcTurn.ry + borderWidth);
    rect.splice(0, 4, cx - hx, cy - hy, cx + hx, cy + hy);
  }
  const user = m.points.map((p) => apply(matrix, p));
  const flat = (pts: Point[]) => pts.flatMap(([x, y]) => [x, y]);
  // Curved segments go out as short straight ones (other readers see the shape; ours read NBData).
  const curved = (closed: boolean): Point[] =>
    m.curves?.some(Boolean)
      ? expandCurves(m.points, m.curves, closed).map((p) => apply(matrix, p))
      : m.bulges?.some(Boolean)
        ? expandArcs(m.points, m.bulges, closed).map((p) => apply(matrix, p))
        : user;
  // A curved path as Bluebeam stores it: the corners in /Vertices and each curve's Bézier handles in
  // /Curves. Bluebeam redraws the shape from these, so without /Curves its curves turn straight.
  // Arcs (bulges) become their exact cubic first.
  const revuCurves = (closed: boolean) => {
    const n = m.points.length;
    const curves = m.curves?.some(Boolean)
      ? m.curves
      : m.bulges?.some(Boolean)
        ? m.points.map((p, i) => (m.bulges![i] && (closed || i < n - 1) ? bulgeToCubic(p, m.points[(i + 1) % n]!, m.bulges![i]!) : null))
        : null;
    return curves ? { Curves: bezierHandles(m.points, null, closed, matrix, curves) } : {};
  };
  const color = rgb(m.style.stroke);
  const fill = m.style.fill ? rgb(m.style.fill) : null;
  const dash = m.style.dashArray ?? dashPattern(m.style.dash, m.style.width);
  const [startCap, endCap] = lineEnds(m);
  const le = [PDF_LINE_ENDINGS[startCap], PDF_LINE_ENDINGS[endCap]];
  const filledEnd = [startCap, endCap].some((c) => c.startsWith('filled'));

  const base: LiteralObject = {
    Type: 'Annot',
    Rect: rect,
    // Print (Hidden when hidden, or an AI draft no person has approved yet), and Locked when locked
    F: (m.hidden || isAiDraft(m) ? 2 : 4) | (m.locked ? 128 : 0),
    C: color,
    CA: m.style.opacity,
    ...(pdfBlendName(m) ? { BM: pdfBlendName(m) } : {}),
    BS: dash.length ? { Type: 'Border', W: borderWidth, S: 'D', D: dash } : { Type: 'Border', W: borderWidth, S: 'S' },
    T: pdfText(m.author),
    NM: pdfText(m.id),
    M: pdfDate(m.modifiedAt),
    CreationDate: pdfDate(m.createdAt),
    AP: { N: appearance(ctx, source, rect) },
    // An attachment's bytes live once, in its embedded file, not in the data copy too.
    [APP_DATA_KEY]: pdfText(JSON.stringify(appData(source))),
  };
  if (m.style.lineStyle) {
    base.LineStyle = lineStyleValue(m.style.lineStyle.spec) as never;
    base.LineStyleName = pdfText(m.style.lineStyle.name) as never;
  }
  const label = measurementLabel(m, ctx.scale);
  const signed = m.signature ? `Signed by ${m.signature.signer} on ${new Date(m.signature.signedAt).toLocaleString()}${m.signature.reason ? ` (${m.signature.reason})` : ''}` : null;
  const contents = isTextType(m.type) || m.type === 'dimension' || m.type === 'replaceText' || m.type === 'connector' ? [m.text, m.type === 'replaceText' ? m.comment : null].filter(Boolean).join(' — ') : [signed, label?.text, m.comment].filter(Boolean).join(' — ');
  // Bluebeam's Markups List names and groups markups by subject: without one they sit under a blank group.
  base.Subj = pdfText(m.subject || defaultSubject(m));
  // Bluebeam's Label: its own key, and above the value in a measurement's /Contents ("label\r4").
  // Written empty on measurements and counts too, as Bluebeam does, so clearing a label clears the original's.
  if (markupLabel(m) || label || m.type === 'count') base.Label = pdfText(markupLabel(m));
  if (contents) base.Contents = pdfText(label && markupLabel(m) ? `${markupLabel(m)}\r${contents}` : contents);
  if (fill) base.IC = fill;
  // Bluebeam keeps a shape's hatch as a pattern, its name and its colour; a shape without them is
  // redrawn with no hatch as soon as it is edited. (Our appearance already draws it.)
  const hatch = styleCapabilities(m.type).hatch ? resolveHatch(m.style.hatch, m.style.hatchSpec) : null;
  const hatched = hatch ? hatchDraw(m.style.hatch, m.style.hatchScale, m.style.hatchSpec) : null;
  if (hatch && hatched) {
    const hatchColor = rgb(m.style.hatchColor ?? m.style.stroke);
    base.Pattern = doc.context.register(hatchPatternStream(doc, hatched, ctx.matrix, m.rotation, hatchColor));
    base.PatternName = plainText(hatchName(m.style.hatch!, hatch.id));
    base.PatternColor = hatchColor;
  }

  const ub = boundsOf(user);
  // Rect is padded for stroke width and decorations; RD (left, top, right, bottom) tells editors
  // where the shape's own box sits inside it (for a Square or Circle, its border's outer edge).
  const outer = boxShape ? borderWidth / 2 : 0;
  const rd = [ub.x - rect[0], rect[3] - (ub.y + ub.h), rect[2] - (ub.x + ub.w), ub.y - rect[1]].map((v) => v - outer);
  let specific: LiteralObject;
  switch (m.type) {
    case 'line':
    case 'arrow':
      specific = {
        Subtype: 'Line',
        L: flat(user.slice(0, 2)),
        LE: le,
        ...(filledEnd ? { IC: color } : {}),
      };
      break;
    case 'polyline':
    case 'connector':
      specific = { Subtype: 'PolyLine', Vertices: flat(user), ...revuCurves(false), LE: le, ...(filledEnd ? { IC: color } : {}) };
      break;
    case 'flowShape': {
      // Other tools see the shape's outline, with its text in /Contents; ours come back as the shape from NBData.
      const outline = flatten(markupShape(m)[0]?.path ?? [])[0] ?? m.points;
      const turned = m.rotation ? outline.map((p) => rotatePoint(p, rotationCentre(m), m.rotation!)) : outline;
      specific = { Subtype: 'Polygon', Vertices: flat(turned.map((p) => apply(matrix, p))) };
      break;
    }
    case 'arc':
      // PDF has no arc annotation; a polyline along the curve keeps its look in other viewers.
      specific = { Subtype: 'PolyLine', Vertices: flat(arcPoints(m.points, 24).map((p) => apply(matrix, p))), LE: le, ...(filledEnd ? { IC: color } : {}) };
      break;
    case 'polygon':
      specific = { Subtype: 'Polygon', Vertices: flat(user), ...revuCurves(true) };
      break;
    case 'note':
      // A sticky note: /Contents holds the comment; the icon is our appearance stream.
      specific = { Subtype: 'Text', Name: 'Comment', ...(fill ? { C: fill } : {}) };
      break;
    case 'image':
      specific = { Subtype: 'Stamp', Name: 'Image' };
      break;
    case 'rect':
      specific = { Subtype: 'Square', RD: rd };
      break;
    case 'ellipse':
      specific = { Subtype: 'Circle', RD: rd };
      break;
    case 'cloud': {
      // Other PDF markup tools model clouds as polygons with a cloudy border effect.
      const box = boundsOf(m.points);
      const verts = [
        [box.x, box.y],
        [box.x + box.w, box.y],
        [box.x + box.w, box.y + box.h],
        [box.x, box.y + box.h],
      ].map((p) => apply(matrix, p as Point));
      specific = { Subtype: 'Polygon', Vertices: flat(verts), BE: cloudEffect(m), IT: 'PolygonCloud' };
      break;
    }
    case 'polygonCloud':
      specific = { Subtype: 'Polygon', Vertices: flat(user), BE: cloudEffect(m), IT: 'PolygonCloud' };
      break;
    case 'ellipticalArc': {
      // Bluebeam's arc: a Circle annotation's ellipse, between two angles (counter-clockwise from
      // east in user space, so turned with the page).
      const box = boundsOf(m.points);
      const c = apply(matrix, [box.x + box.w / 2, box.y + box.h / 2]);
      const corner = apply(matrix, [box.x + box.w, box.y + box.h]);
      // The ellipse's half axes in user space (a turned page swaps them).
      const ux = Math.abs(corner[0] - c[0]) || 1;
      const uy = Math.abs(corner[1] - c[1]) || 1;
      const [a1, a2] = m.arcAngles ?? [0, 180];
      const at = (deg: number): Point => {
        const t = (deg * Math.PI) / 180;
        return apply(matrix, [box.x + box.w / 2 + (box.w / 2) * Math.cos(t), box.y + box.h / 2 - (box.h / 2) * Math.sin(t)]);
      };
      // Angles on the ellipse (its parameter), as Bluebeam reads them.
      const angle = (p: Point) => ((((Math.atan2((p[1] - c[1]) / uy, (p[0] - c[0]) / ux) * 180) / Math.PI) % 360) + 360) % 360;
      if (arcTurn) {
        const { rx, ry } = arcTurn;
        const ins = [rect[2] - rect[0] - 2 * rx, rect[3] - rect[1] - 2 * ry].map((v) => Math.max(0, v / 2 - outer));
        specific = { Subtype: 'Circle', IT: 'CircleArc', RD: [ins[0]!, ins[1]!, ins[0]!, ins[1]!], ...(arcTurn.rotation ? { Rotation: arcTurn.rotation } : {}), Angle1: arcTurn.angle(a1), Angle2: arcTurn.angle(a2), LE: le };
        break;
      }
      specific = { Subtype: 'Circle', IT: 'CircleArc', RD: rd, Angle1: angle(at(a1)), Angle2: angle(at(a2)), LE: le };
      break;
    }
    case 'pen':
    case 'highlighter':
      specific = { Subtype: 'Ink', InkList: [flat(user)] };
      break;
    case 'textHighlight':
    case 'underline':
    case 'strikeout':
    case 'squiggly': {
      // One quadrilateral per line: upper left, upper right, lower left, lower right.
      const quads = markupLines(m.points).flatMap((r) =>
        flat([[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]].map((p) => apply(matrix, p as Point))),
      );
      const subtype = { textHighlight: 'Highlight', underline: 'Underline', strikeout: 'StrikeOut', squiggly: 'Squiggly' }[m.type];
      specific = { Subtype: subtype, QuadPoints: quads };
      break;
    }
    case 'length':
      specific = { Subtype: 'Line', L: flat(user.slice(0, 2)), LE: le, IT: 'LineDimension', Measure: measureRef(doc, ctx.scale), MeasurementTypes: REVU_MEASUREMENT_TYPES.length!, ...revuCaption(m), ...leaderLength(m, matrix) };
      break;
    case 'dimension':
      // Bluebeam's unscaled dimension is a line dimension without a /Measure.
      specific = { Subtype: 'Line', L: flat(user.slice(0, 2)), LE: le, IT: 'LineDimension', Cap: true, ...(filledEnd ? { IC: color } : {}), ...leaderLength(m, matrix) };
      break;
    case 'replaceText': {
      const quads = markupLines(m.points).flatMap((r) =>
        flat([[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]].map((p) => apply(matrix, p as Point))),
      );
      specific = { Subtype: 'StrikeOut', QuadPoints: quads, IT: 'StrikeOutTextEdit' };
      break;
    }
    case 'flag':
      specific = { Subtype: 'Text', Name: 'Flag', ...(fill ? { C: fill } : {}) };
      break;
    case 'attachment': {
      const a = m.attachment;
      specific = { Subtype: 'FileAttachment', Name: 'Paperclip' };
      if (a) {
        const bin = atob(a.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const file = doc.context.register(doc.context.flateStream(bytes, { Type: 'EmbeddedFile', Subtype: a.mime || 'application/octet-stream', Params: { Size: bytes.length } }));
        specific.FS = doc.context.obj({ Type: 'Filespec', F: pdfText(a.name), UF: pdfText(a.name), Desc: pdfText(a.name), EF: { F: file } });
      }
      break;
    }
    case 'polylength':
    case 'angle':
      specific = {
        Subtype: 'PolyLine',
        Vertices: flat(curved(false)),
        Measure: measureRef(doc, ctx.scale),
        // Revu tells a polylength from a perimeter by its rise and drop.
        ...(m.type === 'polylength' ? { IT: 'PolyLineDimension', LE: le, RiseDrop: 0 } : { IT: 'PolyLineAngle' }),
        MeasurementTypes: REVU_MEASUREMENT_TYPES[m.type]!,
        ...revuCaption(m),
        // Total turned off: Revu's Show Caption with no value ticked (128) shows only the segment values.
        ...(m.type === 'polylength' && !totalShown(m) ? { MeasurementTypes: 128, Segments: m.style.showSegmentLabels !== false } : {}),
      };
      break;
    case 'area':
    case 'perimeter':
    case 'volume': {
      const holes = (m.holes ?? []).filter((h) => h.length > 2);
      specific = {
        Subtype: 'Polygon',
        Vertices: flat(curved(true)),
        IT: m.type === 'volume' ? 'PolygonVolume' : 'PolygonDimension',
        Measure: measureRef(doc, ctx.scale),
        ...(REVU_MEASUREMENT_TYPES[m.type] ? { MeasurementTypes: REVU_MEASUREMENT_TYPES[m.type] } : {}),
        ...revuCaption(m),
        // Total turned off: no value ticked (128); Show Segment Values as its side/edge lengths are.
        ...((m.type === 'area' || m.type === 'perimeter') && !totalShown(m) ? { MeasurementTypes: 128, Segments: m.style.showSegmentLabels === true } : {}),
        ...revuDepth(m, ctx.scale),
        // Cutouts as Bluebeam records them, so it measures them too.
        ...(holes.length ? { Cutouts: holes.map((h) => flat(h.map((p) => apply(matrix, p)))) } : {}),
        // Curved cutout edges as Bluebeam's Bézier handles.
        ...(holes.length && m.holeBulges?.some((b) => b?.some(Boolean))
          ? { CutoutsCurves: holes.map((h) => { const b = m.holeBulges?.[(m.holes ?? []).indexOf(h)]; return b && b.length === h.length ? bezierHandles(h, b, true, matrix) : []; }) }
          : {}),
      };
      break;
    }
    case 'redaction':
      // A standard redaction mark: other tools can apply it too. IC is the colour it leaves.
      specific = { Subtype: 'Redact', QuadPoints: [rect[0], rect[3], rect[2], rect[3], rect[0], rect[1], rect[2], rect[1]], IC: fill ?? [0, 0, 0] };
      break;
    case 'space':
      specific = { Subtype: 'Polygon', Vertices: flat(user) };
      base.Contents = pdfText(`Space: ${m.subject || 'Space'}`);
      break;
    case 'diameter':
      // Other tools see the circle; ours come back as the measurement from NBData.
      specific = { Subtype: 'Circle', RD: rd, Measure: measureRef(doc, ctx.scale), IT: 'CircleDimension', MeasurementTypes: REVU_MEASUREMENT_TYPES.diameter!, ...revuCaption(m) };
      break;
    case 'radius': {
      // Bluebeam's radius is a three-vertex polygon: a point on the circle, the centre, the arc's end
      // (the same point again for a whole circle). Its handles sit on those, not on a box.
      const [centre, edge, end] = user as [Point, Point, Point | undefined];
      const arcEnd = end ?? edge;
      specific = { Subtype: 'Polygon', Vertices: flat([edge, centre, arcEnd]), IT: 'PolygonRadius', Measure: measureRef(doc, ctx.scale), MeasurementTypes: REVU_MEASUREMENT_TYPES.radius!, ...revuCaption(m) };
      break;
    }
    case 'arcLength':
      specific = { Subtype: 'PolyLine', Vertices: flat(arcPoints(m.points).map((p) => apply(matrix, p))), IT: 'PolyLineDimension', Measure: measureRef(doc, ctx.scale), LE: le };
      break;
    case 'count': {
      // Bluebeam's count is one polygon per item, drawn as its marker (the caller writes the rest and groups them).
      const [cx, cy] = m.points[0] ?? [0, 0];
      const shape = m.style.countShape ?? 'circle';
      specific = {
        Subtype: 'Polygon',
        Vertices: flat(countMarkerOutline(m.style.countSymbol ? 'circle' : shape, cx, cy, markerSize(m), m.markerRotation).map((p) => apply(matrix, p))),
        IT: 'PolygonCount',
        CountStyle: m.style.countSymbol ? 'Custom' : COUNT_STYLE_TO_PDF[shape],
        MeasurementTypes: 128,
        BBMeasure: measureDict(ctx.scale),
      };
      break;
    }
    case 'elevation':
    case 'manual': {
      // Other viewers see the tag as a text box; ours comes back as the measurement from NBData.
      const [r, g, bl] = rgb(textColor(m.style));
      specific = {
        Subtype: 'FreeText',
        RD: rd,
        DA: PDFString.of(`/${daFontName(m.style.fontFamily)} ${m.style.fontSize ?? 10} Tf ${fmt(r)} ${fmt(g)} ${fmt(bl)} rg`),
        Q: 1,
        C: fill ?? [],
      };
      delete base.IC;
      break;
    }
    case 'signature':
      specific = { Subtype: 'Stamp', Name: 'Signature' };
      break;
    case 'text':
    case 'flagLabel':
    case 'typewriter': {
      const [r, g, bl] = rgb(textColor(m.style));
      const font = daFontName(m.style.fontFamily);
      specific = {
        Subtype: 'FreeText',
        RD: rd,
        DA: PDFString.of(`/${font} ${m.style.fontSize ?? 12} Tf ${fmt(r)} ${fmt(g)} ${fmt(bl)} rg`),
        Q: m.style.textAlign === 'center' ? 1 : m.style.textAlign === 'right' ? 2 : 0,
        ...richText(m),
        // A FreeText's /C is its background, not its border.
        C: fill && m.type === 'text' ? fill : [],
        ...(fill && m.style.fillOpacity !== undefined && m.style.fillOpacity < 1 ? { FillOpacity: m.style.fillOpacity } : {}),
        ...(m.type === 'typewriter' ? { IT: 'FreeTextTypeWriter' } : {}),
        // As Revu keeps text on a turned sheet: its own /Rotate is the sheet's turn (the box set upright
        // there), and /Rotation, Bluebeam's key for a turned text box, is clockwise degrees on top of
        // that, so the turn as shown (its /Rect is the turned box's bounds; /Rect less /RD the box before
        // turning). A flag's /RD holds its point, not that box, so a turned flag keeps no /Rotation.
        ...(sheetTurn(matrix) % 360 ? { Rotate: sheetTurn(matrix) } : {}),
        ...(m.type !== 'flagLabel' && m.rotation && ((m.rotation % 360) + 360) % 360 !== 0 ? { Rotation: Math.round((((m.rotation % 360) + 360) % 360) * 100) / 100 } : {}),
      };
      if (m.type === 'flagLabel') {
        // Its box reaches the flag's point; the text sits right of it (RD's left inset).
        const box = contentBox(m);
        const corners = [apply(matrix, [box.x, box.y]), apply(matrix, [box.x + box.w, box.y + box.h])];
        specific.RD = [Math.min(corners[0]![0], corners[1]![0]) - rect[0], rd[1]!, rd[2]!, rd[3]!];
        specific.C = fill ?? [];
      }
      delete base.IC;
      break;
    }
    case 'stamp':
      specific = { Subtype: 'Stamp', Name: (m.stamp?.lines[0] ?? 'Stamp').replace(/[^A-Za-z0-9]+/g, '') || 'Stamp' };
      base.Contents = pdfText([...(m.stamp?.lines ?? []), m.comment].filter(Boolean).join('\n'));
      break;
    case 'hyperlink': {
      // A standard link; ours come back as the markup (with its action) from NBData.
      specific = { Subtype: 'Link', H: 'I', Border: [0, 0, m.style.width] };
      const a = m.link;
      if (a?.kind === 'url') specific.A = { S: 'URI', URI: PDFString.of(a.url) };
      // Another file, next to this one: page numbers count from 0 in a remote destination.
      else if (a?.kind === 'file') specific.A = { S: 'GoToR', F: PDFString.of(a.name), D: [a.pageIndex, 'Fit'], NewWindow: false };
      else if (a?.kind === 'place') {
        const name = ctx.placeNames.get(a.placeId);
        if (name) specific.Dest = PDFName.of(name);
      } else if (a?.kind === 'page') {
        const dest = destArray(ctx.pages, a.pageIndex, a.rect);
        if (dest) specific.Dest = dest;
      }
      break;
    }
    case 'legend': {
      // Other tools see a stamp, not a text box: they redraw a FreeText from its text when it is
      // resized (losing the symbols and bands), but only scale a stamp's appearance. The rows are
      // in /Contents for lists and search; ours come back as a live legend.
      const rows = legendRows(m, ctx.all, ctx.scaleFor, ctx.scaleOf);
      base.Contents = pdfText(['Legend', ...rows.map((r) => `${r.label}: ${r.count}${r.measure ? ` (${r.measure})` : ''}`)].join('\n'));
      // Bluebeam's own legend is a snapshot stamp with its keys and totals in /BSILegend, which it
      // keeps current as markups change.
      specific = { Subtype: 'Stamp', IT: 'StampSnapshot', BSILegend: textValues(bsiLegendValue(m, ctx.all, ctx.pages.length, ctx.scaleFor, ctx.scaleOf)) as never };
      // Bluebeam's turn for a turned legend (its /Rect holds the turned box): unlike a text box's,
      // a legend's /Rotation is its turn as shown, the sheet's turn included.
      const shown = Math.round((((m.rotation ?? 0) % 360) + 360) % 360 * 100) / 100;
      if (shown % 360 !== 0) specific.Rotation = shown;
      break;
    }
    case 'table': {
      // Other tools see a stamp too (a text box would be redrawn from its text, losing the grid); the
      // cells are in /Contents for lists and search, and ours come back as a live table.
      base.Contents = pdfText(tableSummary(m));
      specific = { Subtype: 'Stamp', Name: 'Table' };
      break;
    }
    case 'callout': {
      const [r, g, bl] = rgb(textColor(m.style));
      const font = daFontName(m.style.fontFamily);
      const box = contentBox(m);
      const bx = calloutUserBox(matrix, m);
      // A turned callout's leaders as the page shows them: running to the turned box's side.
      const c = rotationCentre(m);
      const paths = (m.points.length >= 4
        ? calloutLeaders(m.points).map(([tip, knee]) => {
            const land = calloutLanding(knee, box, boxShapeOf(m));
            return [tip, land.knee, land.attach];
          })
        : [m.points.slice(0, 2)]
      ).map((path) => path.map((p) => apply(matrix, m.rotation ? rotatePoint(p, c, m.rotation) : p)));
      const [leader, ...others] = paths as [Point[], ...Point[][]];
      // As Bluebeam keeps more leaders: their arrow tips in /CLEx, and every leader whole in
      // /BsiCLAux unless they all leave from the first one's knee.
      const shared = others.every((p) => [1, 2].every((i) => Math.hypot(p[i]![0] - leader[i]![0], p[i]![1] - leader[i]![1]) < 0.01));
      const turn = userRotation(matrix, m);
      specific = {
        Subtype: 'FreeText',
        IT: 'FreeTextCallout',
        // The text box inside Rect (left, top, right, bottom insets); the leader fills the rest.
        RD: [bx[0] - rect[0], rect[3] - bx[3], rect[2] - bx[2], bx[1] - rect[1]],
        CL: flat(leader),
        ...(others.length ? { CLEx: flat(others.map((p) => p[0]!)) } : {}),
        ...(shared ? {} : { BsiCLAux: paths.map(flat) }),
        LE: PDF_LINE_ENDINGS[startCap],
        DA: PDFString.of(`/${font} ${m.style.fontSize ?? 12} Tf ${fmt(r)} ${fmt(g)} ${fmt(bl)} rg`),
        Q: m.style.textAlign === 'center' ? 1 : m.style.textAlign === 'right' ? 2 : 0,
        ...richText(m),
        C: fill ? fill : [],
        ...(m.rotation && turn !== null ? { Rotation: turn } : {}),
      };
      delete base.IC;
      break;
    }
  }
  // context.obj converts plain strings to PDF names (Subtype, LE, ...), arrays and numbers as-is.
  return doc.context.obj({ ...base, ...specific });
}

/**
 * A reply as other PDF tools write one: a Text annotation "in reply to" its markup, with no icon
 * of its own. Our own data key marks it so re-opening the file does not make it a sticky note.
 */
function replyDict(doc: PDFDocument, parent: PDFRef, m: Markup, r: Reply): PDFDict {
  const rect = [0, 0, 0, 0];
  const empty = doc.context.register(doc.context.flateStream('', { Type: 'XObject', Subtype: 'Form', BBox: rect }));
  return doc.context.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: rect,
    F: 4 | 8 | 16, // Print, NoZoom, NoRotate: shown only in comment lists
    IRT: parent,
    RT: 'R',
    T: pdfText(r.author),
    Contents: pdfText(r.text),
    NM: pdfText(r.id),
    M: pdfDate(r.createdAt),
    CreationDate: pdfDate(r.createdAt),
    AP: { N: empty },
    [APP_DATA_KEY]: pdfText(JSON.stringify({ replyTo: m.id })),
  });
}

/**
 * New replies, parents before the replies that answer them, each pointing at the annotation it
 * answers (a reply, or the markup). Replies already in `known` are left as they are.
 */
function placeReplies(doc: PDFDocument, markupRef: PDFRef, m: Markup, known: Map<string, PDFRef>): PDFRef[] {
  const made: PDFRef[] = [];
  for (const { reply } of threadReplies((m.replies ?? []).filter((r) => !known.has(r.id)))) {
    const irt = (reply.parentId && known.get(reply.parentId)) || markupRef;
    const ref = doc.context.register(replyDict(doc, irt, m, reply));
    known.set(reply.id, ref);
    made.push(ref);
  }
  return made;
}

/**
 * A markup's pop-up window: the one it already owns gets the markup's place and open state, or a
 * new /Popup annotation is made (returned, for the page's /Annots). Without `popup` nothing changes.
 */
function writePopup(doc: PDFDocument, matrix: Matrix, m: Markup, parentRef: PDFRef, parent: PDFDict, owned: readonly PDFObject[]): PDFRef | null {
  if (!m.popup) return null;
  const rect = userRect(matrix, m.popup.rect);
  const existing = owned.find((o) => {
    const d = doc.context.lookup(o);
    return d instanceof PDFDict && nameValue(d, 'Subtype') === 'Popup';
  });
  const dict = existing ? doc.context.lookup(existing) : null;
  if (dict instanceof PDFDict) {
    dict.set(PDFName.of('Rect'), doc.context.obj(rect));
    dict.set(PDFName.of('Open'), doc.context.obj(m.popup.open));
    return null;
  }
  // Print, NoZoom and NoRotate, as Acrobat and Revu write their pop-ups.
  const ref = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Popup', Rect: rect, Parent: parentRef, Open: m.popup.open, F: 28 }));
  parent.set(PDFName.of('Popup'), ref);
  return ref;
}

/** Page-space rect → [left, bottom, right, top] in the page's user space. */
function userRect(matrix: Matrix, r: { x: number; y: number; w: number; h: number }): [number, number, number, number] {
  const a = apply(matrix, [r.x, r.y]);
  const b = apply(matrix, [r.x + r.w, r.y + r.h]);
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
}

/** An explicit destination: an area (FitR), a top-left point (XYZ), or the whole page (Fit). */
function destArray(pages: PDFPage[], pageIndex: number, rect: { x: number; y: number; w: number; h: number } | null, zoom?: number | null): PDFObject[] | null {
  const page = pages[pageIndex];
  if (!page) return null;
  const m = pageMatrix(page);
  if (rect && rect.w > 0 && rect.h > 0) return [page.ref, PDFName.of('FitR'), ...userRect(m, rect).map((n) => PDFNumber.of(n))];
  if (rect) {
    const [x, y] = apply(m, [rect.x, rect.y]);
    return [page.ref, PDFName.of('XYZ'), PDFNumber.of(x), PDFNumber.of(y), zoom ? PDFNumber.of(zoom) : PDFNull];
  }
  return [page.ref, PDFName.of('Fit')];
}

/**
 * Places as named destinations in the catalog's /Dests dictionary (kept alongside any the file
 * already has). Returns the name written for each Place id.
 */
function addPlaces(doc: PDFDocument, pages: PDFPage[], places: readonly Place[]): Map<string, string> {
  const names = new Map<string, string>();
  if (!places.length) return names;
  const existing = doc.catalog.lookupMaybe(PDFName.of('Dests'), PDFDict);
  const dests = existing ?? doc.context.obj({});
  const used = new Set<string>();
  for (const p of places) {
    const dest = destArray(pages, p.pageIndex, p.rect);
    if (!dest) continue;
    let name = p.name.trim() || 'Place';
    for (let i = 2; used.has(name); i++) name = `${p.name.trim() || 'Place'} (${i})`;
    used.add(name);
    names.set(p.id, name);
    dests.set(PDFName.of(name), doc.context.obj(dest));
  }
  if (!existing) doc.catalog.set(PDFName.of('Dests'), doc.context.register(dests));
  return names;
}

/** Page labels as the catalog's /PageLabels number tree: one entry per page. */
export function writePageLabels(doc: PDFDocument, labels: readonly (string | null)[]) {
  const nums: PDFObject[] = [];
  labels.forEach((label, i) => {
    nums.push(PDFNumber.of(i));
    // A labelled page is all prefix; others keep their page number (decimal, starting at i + 1).
    nums.push(label ? doc.context.obj({ P: pdfText(label) }) : doc.context.obj({ S: 'D', St: i + 1 }));
  });
  doc.catalog.set(PDFName.of('PageLabels'), doc.context.obj({ Nums: nums }));
}

/** Bookmarks as the document outline (/Outlines), replacing any the file had. */
function writeOutline(doc: PDFDocument, pages: PDFPage[], bookmarks: readonly Bookmark[], placeNames: Map<string, string>) {
  if (!bookmarks.length) {
    doc.catalog.delete(PDFName.of('Outlines'));
    return;
  }
  const root = doc.context.nextRef();
  // Writes a level of items under `parent`; returns their refs and how many items are open below.
  const level = (items: readonly Bookmark[], parent: PDFRef): { refs: PDFRef[]; count: number } => {
    const refs = items.map(() => doc.context.nextRef());
    let count = 0;
    items.forEach((b, i) => {
      const kids = level(b.children, refs[i]!);
      const dict: Record<string, PDFObject> = { Title: pdfText(b.title), Parent: parent };
      const a = b.action;
      if (a?.kind === 'url') dict.A = doc.context.obj({ S: 'URI', URI: PDFString.of(a.url) });
      else if (a?.kind === 'file') dict.A = doc.context.obj({ S: 'GoToR', F: PDFString.of(a.name), D: [a.pageIndex, 'Fit'], NewWindow: false });
      else if (a?.kind === 'place' && placeNames.get(a.placeId)) dict.Dest = PDFName.of(placeNames.get(a.placeId)!);
      else {
        const dest = destArray(pages, b.pageIndex, b.rect, b.zoom);
        if (dest) dict.Dest = doc.context.obj(dest);
      }
      // Text colour and style (PDF 32000 12.3.3): /C in DeviceRGB, /F bit 1 italic, bit 2 bold.
      if (b.color) dict.C = doc.context.obj(rgb(b.color));
      if (b.bold || b.italic) dict.F = PDFNumber.of((b.italic ? 1 : 0) | (b.bold ? 2 : 0));
      if (i > 0) dict.Prev = refs[i - 1]!;
      if (i < items.length - 1) dict.Next = refs[i + 1]!;
      if (kids.refs.length) {
        dict.First = kids.refs[0]!;
        dict.Last = kids.refs.at(-1)!;
        // Negative: closed, so new bookmark trees start collapsed.
        dict.Count = PDFNumber.of(-kids.refs.length);
      }
      doc.context.assign(refs[i]!, doc.context.obj(dict));
      count += 1;
    });
    return { refs, count };
  };
  const top = level(bookmarks, root);
  doc.context.assign(root, doc.context.obj({ Type: 'Outlines', First: top.refs[0]!, Last: top.refs.at(-1)!, Count: top.count }));
  doc.catalog.set(PDFName.of('Outlines'), root);
}

/**
 * Hyperlinks as standard /Link annotations with explicit destinations: zoomed to the referenced
 * detail when it was located, otherwise the whole target sheet.
 */
function addLinks(doc: PDFDocument, pages: PDFPage[], links: readonly StoredLink[]) {
  for (const link of links) {
    const page = pages[link.pageIndex];
    const target = pages[link.targetPage];
    if (!page || !target || link.status === 'rejected') continue;
    // A match of a taught mark is only a suggestion until a person keeps it.
    if (link.status === 'review' && (link.id.startsWith('mark-') || link.id.startsWith('ai-'))) continue;
    const dest = link.targetRect ? [target.ref, 'FitR', ...userRect(pageMatrix(target), link.targetRect)] : [target.ref, 'Fit'];
    const annot = doc.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: userRect(pageMatrix(page), link.rect),
      Border: [0, 0, 0],
      NM: pdfText(link.id),
      Dest: dest,
      // A /Link can only say where it goes. What it is (a section cut, a match line) and how it
      // reads come back through our own key; other readers ignore it.
      [APP_DATA_KEY]: pdfText(JSON.stringify({ link: { kind: link.kind, detail: link.detail, label: link.label } })),
    });
    page.node.addAnnot(doc.context.register(annot));
  }
}

/** A count annotation's /Contents: the group's total, under its label as Bluebeam shows it. */
const countContents = (m: Markup, total: number) => (markupLabel(m) ? `${markupLabel(m)}\r${total}` : String(total));

/** Keys an edited markup's annotation keeps from the original even when its kind of annotation changes. */
const KEEP_ALWAYS = new Set(['P', 'Subj', 'T', 'NM', 'CreationDate', 'BSIColumnData', 'OC', 'IRT', 'RT', 'GroupNesting', 'Popup', 'StructParent', 'ITEx']);
/** Keys of the original an edited markup's annotation drops: they describe the old look or shape. */
const STALE = new Set(['AP', 'AS', 'RC', 'Rotation', 'Curves', 'Cutouts', 'CutoutsCurves', 'LineStyle', 'LineStyleName', 'CLEx', 'BsiCLAux', APP_DATA_KEY]);
/** Keys where the original's value wins over ours: identity, and the other tool's own kind of markup. */
const PREFER_ORIGINAL = new Set(['NM', 'CreationDate', 'IT']);
/** Annotation flags we set (Invisible, Hidden, Print, NoView, Locked); others the original had stay. */
const OUR_FLAGS = 1 | 2 | 4 | 32 | 128;

const nameValue = (d: PDFDict, key: string) => d.lookupMaybe(PDFName.of(key), PDFName)?.decodeText() ?? null;
const numbers = (d: PDFDict, key: string): number[] =>
  d
    .lookupMaybe(PDFName.of(key), PDFArray)
    ?.asArray()
    .flatMap((x) => {
      const v = d.context.lookup(x);
      return v instanceof PDFNumber ? [v.asNumber()] : [];
    }) ?? [];

/**
 * Where an edited markup that came from another tool keeps that tool's form of annotation, the
 * values that rebuild it from the markup (a Bluebeam count keeps its marker shape, an arc its
 * /Angle1-/Angle2 circle, a radius its three points). Null when ours is used as is.
 */
function nativeForm(orig: PDFDict, m: Markup, matrix: Matrix): LiteralObject | null {
  const subtype = nameValue(orig, 'Subtype');
  const intent = nameValue(orig, 'IT');
  // Whether the markup still shows the picture taken of the original's appearance, at an opacity
  // that appearance already has: unfaded, or (as earlier imports stored it) the original's /CA.
  const ca = orig.lookupMaybe(PDFName.of('CA'), PDFNumber);
  const stillPictured = (image: string | undefined) =>
    !!image && !!m.pdfAnnot?.image && markupDigest({ image } as Markup) === m.pdfAnnot.image && (m.style.opacity === 1 || Math.abs(m.style.opacity - (ca?.asNumber() ?? 1)) < 0.005);
  const kept = { [KEEP_APPEARANCE]: true, ...(ca ? { CA: ca as never } : {}) };
  if (m.type === 'count' && subtype === 'Polygon' && intent === 'PolygonCount' && m.points.length === 1) {
    // Only reuse the imported polygon vertices when shape, custom symbol and marker size are unchanged.
    const pictured = stillPictured(m.style.countSymbol?.image);
    if (m.style.countSymbol && !pictured) return null;
    const origShape = COUNT_STYLE_FROM_PDF[nameValue(orig, 'CountStyle') ?? ''] ?? 'circle';
    if (!pictured && (m.style.countShape ?? 'circle') !== origShape) return null;
    const v = numbers(orig, 'Vertices');
    if (v.length < 2) return null;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i + 1 < v.length; i += 2) {
      x0 = Math.min(x0, v[i]!);
      x1 = Math.max(x1, v[i]!);
      y0 = Math.min(y0, v[i + 1]!);
      y1 = Math.max(y1, v[i + 1]!);
    }
    const rect = numbers(orig, 'Rect');
    // A pictured symbol was sized from its /Rect, which its appearance fills.
    const origR = pictured && rect.length === 4 ? Math.max(Math.abs(rect[2]! - rect[0]!), Math.abs(rect[3]! - rect[1]!)) / 2 : Math.max(x1 - x0, y1 - y0) / 2;
    const wantR = Math.hypot(matrix[0] * markerSize(m), matrix[1] * markerSize(m));
    if (Math.abs(origR - wantR) > 0.5) return null;
    const [cx, cy] = apply(matrix, m.points[0]!);
    const dx = cx - (x0 + x1) / 2;
    const dy = cy - (y0 + y1) / 2;
    const contents = orig.get(PDFName.of('Contents'));
    return {
      Subtype: 'Polygon',
      // Bluebeam's count shows the group's total, not this item's.
      ...(contents ? { Contents: contents as never } : {}),
      Vertices: v.map((n, i) => n + (i % 2 ? dy : dx)),
      ...(rect.length === 4 ? { Rect: [rect[0]! + dx, rect[1]! + dy, rect[2]! + dx, rect[3]! + dy] } : {}),
      ...(pictured ? { ...kept, CountStyle: 'Custom' } : {}),
    };
  }
  if (m.type === 'radius' && subtype === 'Polygon' && intent === 'PolygonRadius' && m.points.length >= 2) {
    const [c, p, end] = m.points.map((q) => apply(matrix, q)) as [Point, Point, Point | undefined];
    const e = end ?? p;
    return { Subtype: 'Polygon', Vertices: [p[0], p[1], c[0], c[1], e[0], e[1]] };
  }
  if ((m.type === 'area' || m.type === 'volume' || m.type === 'polylength' || m.type === 'perimeter' || m.type === 'polyline' || m.type === 'polygon') && orig.has(PDFName.of('Curves')) && (m.curves?.some(Boolean) || m.bulges?.some(Boolean))) {
    // Bluebeam draws curved edges from its /Curves handles: the vertices stay the corners.
    const closed = m.type !== 'polylength' && m.type !== 'polyline';
    return { Vertices: m.points.flatMap((p) => apply(matrix, p)), Curves: bezierHandles(m.points, m.bulges, closed, matrix, m.curves) };
  }
  if (m.type === 'image' && subtype === 'Square' && orig.has(PDFName.of('Image'))) return { Subtype: 'Square' };
  if (m.type === 'image' && subtype === 'Stamp' && stillPictured(m.image)) {
    // Another tool's stamp, moved or resized only: its own (vector) appearance, fitted to the new box.
    const name = orig.get(PDFName.of('Name'));
    return { Subtype: 'Stamp', ...kept, ...(name ? { Name: name as never } : {}) };
  }
  if (m.type === 'attachment' && subtype === 'FileAttachment' && stillPictured(m.image)) {
    // Another tool's attachment, moved or resized only: its own appearance, fitted to the new box.
    return kept;
  }
  if ((m.type === 'note' || m.type === 'flag') && subtype === 'Text') {
    const name = nameValue(orig, 'Name');
    return name ? { Name: name } : null;
  }
  return null;
}

/**
 * Bluebeam's /Curves for a path with arc segments: per vertex on a curve, its index and two Bézier
 * handles (before it, after it), each arc drawn as one cubic.
 */
function bezierHandles(pts: readonly Point[], bulges: readonly number[] | null | undefined, closed: boolean, matrix: Matrix, curves?: readonly (CubicCurve | null)[] | null): number[] {
  const before = pts.map((p) => p);
  const after = pts.map((p) => p);
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const c = curves?.[i];
    if (c) {
      after[i] = c[0];
      before[(i + 1) % pts.length] = c[1];
      continue;
    }
    const b = bulges?.[i] ?? 0;
    if (!b) continue;
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    const arc = expandArcs([p, q], [b]);
    if (arc.length < 3) continue;
    const chord = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const theta = 4 * Math.atan(Math.abs(b));
    const radius = chord / (2 * Math.sin(theta / 2));
    const h = (4 / 3) * Math.tan(theta / 4) * radius;
    const unit = (a: readonly number[], c: readonly number[]): Point => {
      const d = Math.hypot(c[0]! - a[0]!, c[1]! - a[1]!) || 1;
      return [(c[0]! - a[0]!) / d, (c[1]! - a[1]!) / d];
    };
    const t0 = unit(arc[0]!, arc[1]!);
    const t1 = unit(arc[arc.length - 2]!, arc[arc.length - 1]!);
    after[i] = [p[0] + t0[0] * h, p[1] + t0[1] * h];
    before[(i + 1) % pts.length] = [q[0] - t1[0] * h, q[1] - t1[1] * h];
  }
  const out: number[] = [];
  pts.forEach((p, k) => {
    if (before[k] === p && after[k] === p) return;
    out.push(k, ...apply(matrix, before[k]!), ...apply(matrix, after[k]!));
  });
  return out;
}

/** A native form's flag: keep the original annotation's appearance stream rather than ours. */
const KEEP_APPEARANCE = '__keepAppearance';

function circleThroughPoints(a: Point, b: Point, c: Point): { cx: number; cy: number; r: number } | null {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return null;
  const sq = (p: Point) => p[0] * p[0] + p[1] * p[1];
  const cx = (sq(a) * (b[1] - c[1]) + sq(b) * (c[1] - a[1]) + sq(c) * (a[1] - b[1])) / d;
  const cy = (sq(a) * (c[0] - b[0]) + sq(b) * (a[0] - c[0]) + sq(c) * (b[0] - a[0])) / d;
  return { cx, cy, r: Math.hypot(a[0] - cx, a[1] - cy) };
}

/** Whether an annotation has a hatch that import reads. */
function readableHatch(doc: PDFDocument, orig: PDFDict): boolean {
  const values = toPdfDict(doc.context, orig);
  const tile = readPatternTile(doc.context, orig);
  return !!values && !!importHatch(tile ? { ...values, [PATTERN_TILE]: tile } : values, (x, y) => [x, -y]);
}

/**
 * An edited markup written over its original annotation: ours, plus every key of the original we
 * have no equivalent for (another tool's measurement data, custom column values, reply links).
 */
function mergeAnnotation(doc: PDFDocument, orig: PDFDict, ours: PDFDict, native: LiteralObject | null, m: Markup): PDFDict {
  const keepAppearance = !!native?.[KEEP_APPEARANCE];
  if (native) {
    const changesKind = !!native.Subtype && native.Subtype !== nameValue(ours, 'Subtype');
    for (const [k, v] of Object.entries(native)) if (k !== KEEP_APPEARANCE) ours.set(PDFName.of(k), doc.context.obj(v as LiteralObject));
    // Our ink circles or polyline mean nothing on the other tool's own form of the markup.
    if (changesKind) for (const k of ['InkList', 'Vertices', 'L', 'LE']) if (!(k in native)) ours.delete(PDFName.of(k));
  }
  const same = nameValue(orig, 'Subtype') === nameValue(ours, 'Subtype');
  const out = doc.context.obj({});
  for (const [k, v] of orig.entries()) {
    const key = k.decodeText();
    if (STALE.has(key) || (!same && !KEEP_ALWAYS.has(key))) continue;
    out.set(k, v);
  }
  for (const [k, v] of ours.entries()) {
    const key = k.decodeText();
    if (PREFER_ORIGINAL.has(key) && out.has(k) && (key !== 'IT' || same)) continue;
    out.set(k, v);
  }
  // A hatch we read that the markup no longer has was removed here; one we could not read stays.
  if (styleCapabilities(m.type).hatch && !ours.has(PDFName.of('PatternName')) && readableHatch(doc, orig)) {
    for (const k of ['Pattern', 'PatternName', 'PatternColor']) out.delete(PDFName.of(k));
  }
  const f = (d: PDFDict) => d.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0;
  out.set(PDFName.of('F'), PDFNumber.of((f(orig) & ~OUR_FLAGS) | f(ours)));
  // Viewers fit the appearance's BBox to /Rect; ours is drawn in absolute coordinates, so a Rect
  // the other tool's form moved needs the same box, or the drawing is stretched.
  const rect = out.lookupMaybe(PDFName.of('Rect'), PDFArray);
  const normal = out.lookupMaybe(PDFName.of('AP'), PDFDict)?.lookupMaybe(PDFName.of('N'), PDFStream);
  if (native?.Rect && rect && normal) normal.dict.set(PDFName.of('BBox'), rect);
  if (keepAppearance && orig.has(PDFName.of('AP'))) out.set(PDFName.of('AP'), orig.get(PDFName.of('AP'))!);
  // Rich text the original had says what /Contents now says, in the original's default style.
  if (orig.has(PDFName.of('RC')) && !out.has(PDFName.of('RC'))) refreshRichText(out, true);
  return out;
}

/** An annotation's /RC rewritten from its /Contents, in its /DS style (only where it has rich text, unless `always`). */
function refreshRichText(d: PDFDict, always = false) {
  if (!always && !d.has(PDFName.of('RC'))) return;
  const text = d.lookupMaybe(PDFName.of('Contents'), PDFString, PDFHexString)?.decodeText() ?? '';
  const ds = d.lookupMaybe(PDFName.of('DS'), PDFString, PDFHexString)?.decodeText();
  const body = text.split(/\r\n?|\n/).map(richParagraph).join('');
  d.set(PDFName.of('RC'), pdfText(`<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml" xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/" xfa:APIVersion="Acrobat:11.0.0" xfa:spec="2.0.2"${ds ? ` style="${escapeXml(ds)}"` : ''}>${body}</body>`));
}

/**
 * A review-state annotation as Bluebeam and Acrobat write one: a status set on the markup, by
 * `change.author` at `change.at` (the markup's author, now, without one).
 */
function stateDict(doc: PDFDocument, parent: PDFRef, m: Markup, state: string, model = 'Review', change?: StatusChange, n = 0): PDFDict {
  const at = change?.at ?? Date.now();
  const author = change ? change.author : m.author;
  return doc.context.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [0, 0, 0, 0],
    F: 2 | 4 | 8 | 16, // Hidden, Print, NoZoom, NoRotate: listed with the markup, never drawn
    Name: 'Note',
    IRT: parent,
    StateModel: pdfText(model),
    State: pdfText(state),
    Subj: pdfText(model === 'Marked' ? (state === 'Marked' ? 'Checked' : 'Unchecked') : `Set to ${state}`),
    // As Bluebeam words it in the status history.
    ...(model === 'Marked' ? {} : { Contents: pdfText(author ? `${state} set by ${author}` : state) }),
    T: pdfText(author),
    NM: pdfText(`${m.id}-state-${at}${n ? `-${n}` : ''}`),
    M: pdfDate(at),
    CreationDate: pdfDate(at),
  });
}

/**
 * The status changes to write for a markup: those of its history not yet in the file (all of them
 * for a markup new to the file). A status set before histories were kept is one change, by the
 * markup's author, when it differs from the status in the file.
 */
function statesToWrite(m: Markup, inFile: boolean, statuses: readonly MarkupStatusDef[]): { state: string; model: string; change?: StatusChange }[] {
  const history = (m.statusHistory ?? []).filter((c) => !inFile || !c.nm);
  if (history.length) return history.map((c) => ({ state: c.state, model: c.model, change: c }));
  const was = inFile ? (m.pdfAnnot?.status ?? 'none') : 'none';
  if (m.status === was || (!inFile && m.status === 'none')) return [];
  return [{ state: stateName(m.status, statuses), model: stateModel(m.status, statuses) }];
}

/** A status id's name for a review state: its definition's, else the id capitalised. */
function stateName(id: string, statuses: readonly MarkupStatusDef[]): string {
  return statuses.find((s) => s.id === id)?.name || (id === 'none' ? 'None' : id.charAt(0).toUpperCase() + id.slice(1));
}

/** The state model a status is set in: its custom status set's, else Review. */
function stateModel(id: string, statuses: readonly MarkupStatusDef[]): string {
  return statuses.find((s) => s.id === id)?.model || 'Review';
}

// ---- Bluebeam custom columns --------------------------------------------------------------------

const BB_COLUMN_TYPES: Record<CustomColumn['type'], string> = {
  text: 'Text',
  multiline: 'Text',
  choice: 'Choice',
  number: 'Number',
  date: 'Date',
  checkmark: 'Checkmark',
  formula: 'Formula',
};

interface ColumnLayout {
  /**
   * The columns in the order their values are stored. Null is a column deleted in Bluebeam: it
   * stays in the file, hidden, keeping its place and the values stored for it.
   */
  columns: (CustomColumn | null)[];
  /** For each column, its position in the file's original list (-1 for a new one). */
  from: number[];
  /** Stored values changed position (a column was removed or reordered): every annotation's values are realigned. */
  moved: boolean;
}

/**
 * Writes the document's custom columns as Bluebeam's /BSIAnnotColumns (columns the file had keep
 * their own settings, and their place) and says where each column's values sit. Null when there are
 * none to write.
 */
function writeColumns(doc: PDFDocument, columns: readonly CustomColumn[], used: boolean): ColumnLayout | null {
  const existing = doc.catalog.lookupMaybe(PDFName.of('BSIAnnotColumns'), PDFArray);
  if (!columns.length || (!existing && !used)) return null;
  const original = (existing?.asArray() ?? []).map((x) => doc.context.lookup(x)).map((d) => (d instanceof PDFDict ? d : null));
  const nameOfColumn = (d: PDFDict | null) => d?.lookupMaybe(PDFName.of('Name'), PDFString, PDFHexString)?.decodeText().trim() ?? '';
  const deleted = (d: PDFDict | null) => d?.lookupMaybe(PDFName.of('Deleted'), PDFBool)?.asBoolean() === true;
  // A deleted column can share its name with a live one ("Priority" removed, then added again).
  const at = (c: CustomColumn) => original.findIndex((d) => !deleted(d) && nameOfColumn(d) === c.name.trim());
  // Columns the file had, in the file's order (deleted ones kept as they are), then new ones.
  const slots: { c: CustomColumn | null; from: number }[] = [];
  original.forEach((d, i) => {
    if (deleted(d)) slots.push({ c: null, from: i });
    else for (const c of columns) if (at(c) === i) slots.push({ c, from: i });
  });
  for (const c of columns) if (at(c) < 0) slots.push({ c, from: -1 });
  const ordered = slots.map((s) => s.c);
  const from = slots.map((s) => s.from);
  const moved = from.some((f, i) => f >= 0 && f !== i) || original.length > from.filter((f) => f >= 0).length;
  const display = new Map(columns.map((c, i) => [c.id, i]));
  const entries = ordered.map((c, i) => {
    const d = from[i]! >= 0 ? (original[from[i]!]!.clone(doc.context) as PDFDict) : doc.context.obj({});
    if (!c) return d;
    const type = BB_COLUMN_TYPES[c.type];
    if (nameValue(d, 'Subtype') !== type) d.set(PDFName.of('Subtype'), PDFName.of(type));
    if (d.lookupMaybe(PDFName.of('DisplayOrder'), PDFNumber)?.asNumber() !== (display.get(c.id) ?? i)) d.set(PDFName.of('DisplayOrder'), PDFNumber.of(display.get(c.id) ?? i));
    // Text values are only replaced when they differ, so an unchanged column stays byte for byte.
    const setText = (key: string, value: string) => {
      if (d.lookupMaybe(PDFName.of(key), PDFString, PDFHexString)?.decodeText() !== value) d.set(PDFName.of(key), pdfText(value));
    };
    setText('Name', c.name);
    if (c.type === 'multiline' && d.lookupMaybe(PDFName.of('Multiline'), PDFBool)?.asBoolean() !== true) d.set(PDFName.of('Multiline'), PDFBool.True);
    if (c.defaultValue !== undefined) setText('DefaultValue', c.type === 'checkmark' ? (c.defaultValue === 'true' ? 'True' : 'False') : c.defaultValue);
    if (c.type === 'number' || c.type === 'formula') {
      if (!d.has(PDFName.of('Format'))) d.set(PDFName.of('Format'), PDFName.of('Normal'));
      if (c.decimals !== undefined && d.lookupMaybe(PDFName.of('Precision'), PDFNumber)?.asNumber() !== c.decimals) d.set(PDFName.of('Precision'), PDFNumber.of(c.decimals));
      // How the column is totalled is ours (Bluebeam has no such setting): a private key, written only once set.
      if (c.total && nameValue(d, 'NBTotal') !== c.total) d.set(PDFName.of('NBTotal'), PDFName.of(c.total));
    }
    if (c.type === 'formula' && c.formula) setText('Expression', c.formula);
    if (c.type === 'date' && !d.has(PDFName.of('Format'))) d.set(PDFName.of('Format'), pdfText('MM/dd/yyyy'));
    if (c.type === 'choice') {
      const items = d.lookupMaybe(PDFName.of('Items'), PDFArray)?.asArray().map((x) => (doc.context.lookup(x) as PDFString | PDFHexString | undefined)?.decodeText?.() ?? null);
      const options = c.options ?? [];
      if (!items || items.length !== options.length || items.some((x, i) => x !== options[i])) d.set(PDFName.of('Items'), doc.context.obj(options.map((o) => pdfText(o))));
    }
    return d;
  });
  const unchanged =
    existing &&
    !moved &&
    entries.length === original.length &&
    entries.every((d, i) => original[i] && d.toString() === original[i]!.toString());
  // Bluebeam ignores the columns when the catalog holds the array itself: it must be an indirect object, as Bluebeam writes it.
  if (!unchanged) doc.catalog.set(PDFName.of('BSIAnnotColumns'), doc.context.register(doc.context.obj(entries)));
  return { columns: ordered, from, moved };
}

/**
 * A markup's custom column values as Bluebeam's /BSIColumnData. Deleted columns keep the values
 * `old` (the annotation's own /BSIColumnData) had for them.
 */
function columnData(doc: PDFDocument, m: Markup, layout: ColumnLayout, old?: PDFArray): PDFArray {
  const values = layout.columns.map((c, i) => {
    if (!c) {
      const f = layout.from[i]!;
      const v = f >= 0 && old && f < old.size() ? old.lookup(f) : undefined;
      return v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : '';
    }
    const v = m.fields?.[c.id] ?? '';
    // Bluebeam works calculations out itself.
    if (c.type === 'formula') return '';
    if (c.type === 'checkmark') return v === 'true' ? 'True' : v === 'false' ? 'False' : '';
    if (c.type === 'date') {
      const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
      return d ? `D:${d[1]}${d[2]}${d[3]}000000` : v;
    }
    return v;
  });
  return doc.context.obj(values.map((v) => pdfText(v)));
}

/** An untouched annotation's column values moved to where the columns now sit. */
function realignColumnData(doc: PDFDocument, annot: PDFDict, layout: ColumnLayout) {
  const old = annot.lookupMaybe(PDFName.of('BSIColumnData'), PDFArray);
  if (!old) return;
  const values = old.asArray();
  annot.set(PDFName.of('BSIColumnData'), doc.context.obj(layout.from.map((f) => (f >= 0 && values[f] ? values[f]! : pdfText('')))));
}

// ---- Bluebeam Spaces and viewports ----------------------------------------------------------------

/** Writes the page's Bluebeam Spaces back: unchanged ones as they were, edited ones updated, deleted ones gone. */
function writeSpaces(doc: PDFDocument, page: PDFPage, matrix: Matrix, spaces: readonly Markup[], imported: readonly number[]) {
  const list = page.node.lookupMaybe(PDFName.of('BSISpaces'), PDFArray);
  if (!list) return;
  const byIndex = new Map(spaces.map((m) => [m.pdfAnnot!.index, m]));
  const keep: PDFObject[] = [];
  list.asArray().forEach((entry, i) => {
    if (!imported.includes(i)) {
      keep.push(entry);
      return;
    }
    const m = byIndex.get(i);
    if (!m) return;
    if (unchangedSinceImport(m)) {
      keep.push(entry);
      return;
    }
    const orig = doc.context.lookup(entry);
    const d = orig instanceof PDFDict ? (orig.clone(doc.context) as PDFDict) : doc.context.obj({ Type: 'Space' });
    d.set(PDFName.of('Title'), pdfText(m.subject || 'Space'));
    d.set(PDFName.of('Path'), doc.context.obj(m.points.map((p) => apply(matrix, p))));
    d.set(PDFName.of('C'), doc.context.obj(rgb(m.style.fill ?? m.style.stroke)));
    d.set(PDFName.of('CA'), PDFNumber.of(m.style.fillOpacity ?? 0.1));
    d.set(PDFName.of(APP_DATA_KEY), pdfText(JSON.stringify(appData(m))));
    keep.push(entry instanceof PDFRef ? (doc.context.assign(entry, d), entry) : d);
  });
  if (keep.length) page.node.set(PDFName.of('BSISpaces'), doc.context.obj(keep));
  else page.node.delete(PDFName.of('BSISpaces'));
}

/**
 * An annotation's /NM as a PDF name: its UTF-8 bytes, each one outside printable ASCII, and every
 * '#', written as #XX. pdf-lib's PDFName.of reads "#XX" in its input as an escape and writes a
 * character above 0xFF as a broken escape, so the bytes are handed to it with '#' already escaped.
 */
function nmName(nm: string): PDFName {
  let bytes = '';
  for (const b of new TextEncoder().encode(nm)) bytes += String.fromCharCode(b);
  return PDFName.of(bytes.replace(/#/g, '#23'));
}

/**
 * A group's /GroupNesting as Bluebeam writes it: the title as a plain string, then each member's
 * /NM as a name, the leader first. Bluebeam Revu 20 crashes opening a group listed as text strings.
 */
function groupNesting(doc: PDFDocument, title: string | PDFObject, nms: readonly string[]): PDFArray {
  return doc.context.obj([typeof title === 'string' ? PDFString.of(title) : title, ...nms.map(nmName)]);
}

/**
 * Files saved by earlier versions list groups as text strings ("Cloud+", "/<NM>", ...), which crash
 * Revu 20. Our own annotations (those with our app data) listed that way are rewritten in Revu's
 * form; any other program's lists are left as they are. Members no longer on the page are left
 * out, so no name points at nothing, and a list left with only its leader is removed: that markup
 * is no longer grouped. With `only`, just those annotations are repaired (a signed file, where an
 * annotation this save does not otherwise change stays exactly as it was).
 */
function repairGroupNesting(doc: PDFDocument, only?: ReadonlySet<PDFDict>) {
  const nmOf = (d: PDFDict) => d.lookupMaybe(PDFName.of('NM'), PDFString, PDFHexString)?.decodeText();
  for (const page of doc.getPages()) {
    const dicts = (page.node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.asArray() ?? []).map((entry) => doc.context.lookup(entry)).filter((d): d is PDFDict => d instanceof PDFDict);
    let onPage: Set<string> | null = null;
    for (const dict of dicts) {
      if ((only && !only.has(dict)) || !dict.has(PDFName.of(APP_DATA_KEY))) continue;
      const nesting = dict.lookupMaybe(PDFName.of('GroupNesting'), PDFArray)?.asArray();
      const members = nesting?.slice(1);
      if (!nesting?.length || !members!.every((e) => (e instanceof PDFString || e instanceof PDFHexString) && e.decodeText().startsWith('/'))) continue;
      onPage ??= new Set(dicts.flatMap((d) => nmOf(d) ?? []));
      const title = nesting[0]!;
      const text = title instanceof PDFHexString || title instanceof PDFString ? title.decodeText() : null;
      const nms = members!.map((e) => (e as PDFString | PDFHexString).decodeText().slice(1)).filter((nm) => onPage!.has(nm));
      if (nms.length < 2) dict.delete(PDFName.of('GroupNesting'));
      else dict.set(PDFName.of('GroupNesting'), groupNesting(doc, text !== null && /^[ -~]*$/.test(text) ? text : title, nms));
    }
  }
}

/** The annotation leading the group `dict` is in (/IRT with /RT /Group), or itself when it leads one; null for none. */
function groupLead(dict: PDFDict, entry: PDFObject): string | null {
  if (dict.lookupMaybe(PDFName.of('RT'), PDFName)?.decodeText() === 'Group') {
    const irt = dict.get(PDFName.of('IRT'));
    return irt instanceof PDFRef ? irt.toString() : null;
  }
  return dict.has(PDFName.of('GroupNesting')) && entry instanceof PDFRef ? entry.toString() : null;
}

/**
 * The markups to group for Bluebeam (`writeGroups`): the new ones, and the imported ones rewritten
 * here whose group changed. An edited annotation keeps the original's group links, so a markup no
 * longer in a group, or in another one, has them taken off first (a reply's /IRT, with no /RT
 * /Group, stays). A group left as it was (its members only moved or restyled) keeps its own links
 * and Bluebeam's name for it.
 *
 * A group changed only in part is written whole: its members left as they were in the file
 * (`kept`) join it, so no /GroupNesting lists a member that left, none omits one that stayed, and
 * no /IRT points at a leader that no longer lists it. The group keeps the title the file gave it,
 * and the annotation that led it keeps leading. `titles` has those titles, for `writeGroups`.
 */
function regrouped(list: readonly Markup[], made: ReadonlyMap<Markup, { dict: PDFDict; ref: PDFRef }>, rewritten: ReadonlyMap<Markup, { dict: PDFDict; ref: PDFRef }>, fileGroup: ReadonlyMap<Markup, string>, kept: ReadonlyMap<Markup, { dict: PDFDict; ref: PDFRef }>) {
  const out = new Map(made);
  const titles = new Map<PDFDict, PDFObject>();
  // A member's group links off, with the Cloud+ name and intent only a Cloud+ carries.
  const unlink = (dict: PDFDict) => {
    const nesting = dict.lookupMaybe(PDFName.of('GroupNesting'), PDFArray);
    if (nesting?.size()) titles.set(dict, nesting.get(0));
    if (dict.lookupMaybe(PDFName.of('RT'), PDFName)?.decodeText() === 'Group') {
      dict.delete(PDFName.of('IRT'));
      dict.delete(PDFName.of('RT'));
    }
    dict.delete(PDFName.of('GroupNesting'));
    if (dict.lookupMaybe(PDFName.of('Subj'), PDFString, PDFHexString)?.decodeText() === 'Cloud+') dict.delete(PDFName.of('Subj'));
    if (dict.lookupMaybe(PDFName.of('ITEx'), PDFName)?.decodeText() === 'PolyText') dict.delete(PDFName.of('ITEx'));
  };
  // The groups of the file that a markup left or joined here.
  const changedGroups = new Set<string>();
  for (const [m, at] of rewritten) {
    const was = fileGroup.get(m);
    const members = m.groupId ? list.filter((o) => o.groupId === m.groupId) : [];
    const inFile = was ? [...fileGroup.values()].filter((g) => g === was).length : 0;
    const asItWas = !!was && members.length > 1 && members.every((o) => fileGroup.get(o) === was) && inFile === members.length;
    if (asItWas || (!was && members.length < 2)) continue;
    if (was) changedGroups.add(was);
    unlink(at.dict);
    if (members.length > 1) out.set(m, at);
  }
  // The members left as they were join the groups written again, or are cleaned of a group they are no longer part of.
  const ids = new Set([...out.keys()].flatMap((m) => m.groupId ?? []));
  for (const [m, at] of kept) {
    const was = fileGroup.get(m);
    if (!m.groupId || out.has(m) || !(ids.has(m.groupId) || (was && changedGroups.has(was)))) continue;
    unlink(at.dict);
    ids.add(m.groupId);
    out.set(m, at);
  }
  // The annotation that led a group in the file leads it still, then the others from the file, then new ones.
  const leads = (m: Markup) => (out.get(m)!.ref.toString() === fileGroup.get(m) ? 0 : fileGroup.has(m) ? 1 : 2);
  return { grouped: new Map([...out].sort(([a], [b]) => leads(a) - leads(b))), titles };
}

/**
 * Markups grouped here are grouped for Bluebeam too: one annotation leads (it lists the members in
 * /GroupNesting) and the rest point at it with /IRT and /RT /Group. A Cloud+ (a cloud with its
 * callout) leads with the callout and carries the Cloud+ name and PolyText intent, as Bluebeam's does.
 */
function writeGroups(doc: PDFDocument, made: ReadonlyMap<Markup, { dict: PDFDict; ref: PDFRef }>, titles: ReadonlyMap<PDFDict, PDFObject> = new Map()) {
  const groups = new Map<string, Markup[]>();
  for (const m of made.keys()) {
    if (!m.groupId) continue;
    if (!groups.has(m.groupId)) groups.set(m.groupId, []);
    groups.get(m.groupId)!.push(m);
  }
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const cloud = members.find((m) => m.type === 'cloud' || m.type === 'polygonCloud');
    const callout = members.find((m) => m.type === 'callout');
    const cloudPlus = members.length === 2 && !!cloud && !!callout;
    const leader = (cloudPlus ? callout : members[0])!;
    const name = cloudPlus ? 'Cloud+' : 'Group';
    const lead = made.get(leader)!;
    // Members are listed by their annotation's /NM (an imported one keeps the file's, not the markup's id).
    // A group rewritten in part keeps the title the file gave it (not a stale Cloud+).
    const given = cloudPlus ? undefined : members.map((m) => titles.get(made.get(m)!.dict)).find((t) => t !== undefined && !(t instanceof PDFString || t instanceof PDFHexString ? t.decodeText() === 'Cloud+' : false));
    lead.dict.set(PDFName.of('GroupNesting'), groupNesting(doc, given ?? name, [leader, ...members.filter((m) => m !== leader)].map((m) => made.get(m)!.dict.lookupMaybe(PDFName.of('NM'), PDFString, PDFHexString)?.decodeText() ?? m.id)));
    for (const m of members) {
      const { dict } = made.get(m)!;
      if (m !== leader) {
        dict.set(PDFName.of('IRT'), lead.ref);
        dict.set(PDFName.of('RT'), PDFName.of('Group'));
      }
      if (cloudPlus) {
        dict.set(PDFName.of('Subj'), pdfText(name));
        dict.set(PDFName.of('ITEx'), PDFName.of('PolyText'));
      }
    }
  }
}

/** The document's assemblies as JSON in the catalog (other tools ignore the key); none removes it. */
function writeAssemblies(doc: PDFDocument, assemblies: readonly Assembly[]) {
  const key = PDFName.of(ASSEMBLIES_KEY);
  if (!assemblies.length) {
    doc.catalog.delete(key);
    return;
  }
  const json = JSON.stringify(assemblies);
  if (doc.catalog.lookupMaybe(key, PDFString, PDFHexString)?.decodeText() !== json) doc.catalog.set(key, pdfText(json));
}

/** The document's portals as JSON in the catalog (other tools ignore the key); none removes it. */
function writePortals(doc: PDFDocument, portals: readonly Portal[]) {
  const key = PDFName.of(PORTALS_KEY);
  if (!portals.length) {
    doc.catalog.delete(key);
    return;
  }
  const json = JSON.stringify(portals);
  if (doc.catalog.lookupMaybe(key, PDFString, PDFHexString)?.decodeText() !== json) doc.catalog.set(key, pdfText(json));
}

/** AI proposals waiting for review as JSON in the catalog (other tools ignore the key); none removes it. */
function writeAiReview(doc: PDFDocument, review: AiReviewData) {
  const key = PDFName.of(AI_REVIEW_KEY);
  if (isEmptyAiReview(review)) {
    doc.catalog.delete(key);
    return;
  }
  const json = JSON.stringify(review);
  if (doc.catalog.lookupMaybe(key, PDFString, PDFHexString)?.decodeText() !== json) doc.catalog.set(key, pdfText(json));
}

/** The document's items, product lists and templates as JSON in the catalog; none of any removes it. */
function writeEstimating(doc: PDFDocument, est: Estimating) {
  const key = PDFName.of(ESTIMATING_KEY);
  if (!est.items.length && !est.productLists.length && !est.templates.length) {
    doc.catalog.delete(key);
    return;
  }
  const json = JSON.stringify({ items: est.items, productLists: est.productLists, templates: est.templates });
  if (doc.catalog.lookupMaybe(key, PDFString, PDFHexString)?.decodeText() !== json) doc.catalog.set(key, pdfText(json));
}

/** A new Space in its page's /BSISpaces, the entry Bluebeam's Spaces panel lists. */
function addSpace(doc: PDFDocument, page: PDFPage, matrix: Matrix, m: Markup) {
  const entry = doc.context.obj({
    Type: 'Space',
    Title: pdfText(m.subject || 'Space'),
    Path: m.points.map((p) => apply(matrix, p)),
    C: rgb(m.style.fill ?? m.style.stroke),
    CA: m.style.fillOpacity ?? 0.1,
    // What Bluebeam has no place for (comments, fields, hatching): ours come back whole from here.
    [APP_DATA_KEY]: pdfText(JSON.stringify(appData(m))),
  });
  const key = PDFName.of('BSISpaces');
  const list = page.node.lookupMaybe(key, PDFArray);
  if (list) list.push(entry);
  else page.node.set(key, doc.context.obj([entry]));
}

/** Takes a deleted annotation's /Flag out of the catalog's /BSIFlags, so the Flags panel does not list it. */
function dropFlag(doc: PDFDocument, annot: PDFObject | undefined) {
  if (!(annot instanceof PDFDict)) return;
  const flag = annot.get(PDFName.of('Flag'));
  const list = doc.catalog.lookupMaybe(PDFName.of('BSIFlags'), PDFArray);
  if (!flag || !list) return;
  const at = list.asArray().findIndex((e) => e === flag);
  if (at >= 0) list.remove(at);
}

/**
 * Makes a flag label one of Bluebeam's Flags: the annotation points at a /Flag dictionary (whose
 * parent is the annotation), and the catalog's /BSIFlags lists them for the Flags panel.
 */
function addFlag(doc: PDFDocument, annot: PDFDict, ref: PDFRef) {
  const flag = doc.context.register(doc.context.obj({ Type: 'Flag', Parent: ref }));
  annot.set(PDFName.of('Flag'), flag);
  const key = PDFName.of('BSIFlags');
  const list = doc.catalog.lookupMaybe(key, PDFArray);
  if (list) list.push(flag);
  else doc.catalog.set(key, doc.context.obj([flag]));
}

const yOf = (s: Scale) => s.yMetersPerPoint ?? s.metersPerPoint;
const sameScale = (a: Scale | null, b: Scale | null) =>
  a === b ||
  (!!a && !!b && a.unit === b.unit && a.feetInches === b.feetInches && Math.abs(a.metersPerPoint / b.metersPerPoint - 1) < 1e-6 && Math.abs(yOf(a) / yOf(b) - 1) < 1e-6);

const hasKeys = (d: PDFDict, required: readonly string[], optional: readonly string[] = []) =>
  required.every((k) => d.has(PDFName.of(k))) && d.keys().every((k) => [...required, ...optional].some((name) => PDFName.of(name) === k));

/** The only number format of a /Measure list, if it has just the keys redcolumn writes in one. */
function ownFormat(measure: PDFDict, key: string): { unit: string; factor: number; precision: number } | null {
  const list = measure.lookup(PDFName.of(key));
  const f = list instanceof PDFArray && list.size() === 1 ? list.lookup(0) : null;
  if (!(f instanceof PDFDict) || !hasKeys(f, ['Type', 'U', 'C', 'D']) || f.lookup(PDFName.of('Type')) !== PDFName.of('NumberFormat')) return null;
  const [u, c, d] = [f.lookup(PDFName.of('U')), f.lookup(PDFName.of('C')), f.lookup(PDFName.of('D'))];
  if (!(u instanceof PDFString || u instanceof PDFHexString) || !(c instanceof PDFNumber) || !(d instanceof PDFNumber)) return null;
  return { unit: u.decodeText(), factor: c.asNumber(), precision: d.asNumber() };
}

/**
 * Redcolumn up to 0.2.2 wrote viewports with the scale's label as /R ("1:100") and without
 * /TargetUnitConversion, so Revu takes them as unscaled. Adds what is missing to a /VP entry that
 * is as redcolumn wrote it: its keys and no others, one number format in each list, all to two
 * places, and the angle in degrees. Anything else is left alone, including every record with
 * /TargetUnitConversion, as Revu's have.
 */
function upgradeViewport(viewport: PDFObject | undefined) {
  if (!(viewport instanceof PDFDict) || !hasKeys(viewport, ['Type', 'BBox', 'Measure'], ['Name'])) return;
  const measure = viewport.lookup(PDFName.of('Measure'));
  if (!(measure instanceof PDFDict) || !hasKeys(measure, ['Type', 'Subtype', 'R', 'X', 'D', 'A', 'V', 'T'], ['Y'])) return;
  if (viewport.lookup(PDFName.of('Type')) !== PDFName.of('Viewport') || measure.lookup(PDFName.of('Type')) !== PDFName.of('Measure') || measure.lookup(PDFName.of('Subtype')) !== PDFName.of('RL')) return;
  const [x, d, a, v, t] = ['X', 'D', 'A', 'V', 'T'].map((key) => ownFormat(measure, key));
  const y = measure.has(PDFName.of('Y')) ? ownFormat(measure, 'Y') : x;
  if (!x || !y || !d || !a || !v || !t || [x, y, d, a, v].some((f) => f!.precision !== 100) || d.unit !== x.unit || d.factor !== 1 || t.unit !== '°' || t.factor !== 1) return;
  const unit = unitOf(x.unit);
  const label = measure.lookup(PDFName.of('R'));
  if (!unit || !(x.factor > 0) || !(label instanceof PDFString || label instanceof PDFHexString)) return;
  const scale: Scale = { metersPerPoint: x.factor * METERS_PER_UNIT[unit], unit, feetInches: false, precision: 2, label: label.decodeText() };
  measure.set(PDFName.of('R'), PDFString.of(revuScaleText(scale)));
  measure.set(PDFName.of('TargetUnitConversion'), PDFNumber.of(PAPER_POINT_M / METERS_PER_UNIT[unit]));
}

/**
 * Writes the page's scale and viewports as Bluebeam's /VP when they differ from what the file
 * already says, so Bluebeam measures at the same scale. A /VP that already says it is kept, with
 * what an older redcolumn left out of its own entries added, unless the save appends (`appending`,
 * a signed file): there a change nobody made could break a certification or stop the save.
 */
function writeViewports(doc: PDFDocument, page: PDFPage, pageIndex: number, scale: Scale | null, viewports: readonly Viewport[], geoRegions: readonly GeoRegion[] | null = null, appending = false) {
  const matrix = pageMatrix(page);
  const existing = page.node.lookupMaybe(PDFName.of('VP'), PDFArray);
  // Map registrations (geospatial PDFs) are not scales: they stay as the file has them, unless
  // the page was registered in the app, which replaces the file's.
  const geo = geoRegions ? geoRegions.map((r) => geoViewport(doc, matrix, r)) : (existing?.asArray().filter((v) => isGeoViewport(toPdfDict(doc.context, v))) ?? []);
  const crop = page.getCropBox();
  const turned = page.getRotation().angle % 180 !== 0;
  if (existing) {
    const current = importViewports(pageIndex, {
      matrix,
      width: turned ? crop.height : crop.width,
      height: turned ? crop.width : crop.height,
      annots: [],
      objectNumbers: [],
      viewports: existing.asArray().flatMap((v) => {
        const d = toPdfDict(doc.context, v);
        return d ? [d] : [];
      }),
      spaces: [],
    });
    const near = (x: number, y: number) => Math.abs(x - y) < 0.5;
    const same =
      sameScale(current.scale, scale) &&
      current.viewports.length === viewports.length &&
      viewports.every((v) => current.viewports.some((c) => sameScale(c.scale, v.scale) && near(c.rect.x, v.rect.x) && near(c.rect.y, v.rect.y) && near(c.rect.w, v.rect.w) && near(c.rect.h, v.rect.h)));
    if (same && !geoRegions) {
      if (!appending) for (let i = 0; i < existing.size(); i++) upgradeViewport(existing.lookup(i));
      return;
    }
  } else if (!scale && !viewports.length && !geo.length) return;
  // Bluebeam writes the page-scale viewport's BBox from (0, 0) in the displayed orientation
  // (width/height swapped on 90°/270° rotated pages, and origin-normalised on non-zero CropBox
  // pages such as Revit exports), with /VP, each /Viewport and its /Measure as indirect objects and /NM.
  const pageBox = turned ? [0, 0, crop.height, crop.width] : [0, 0, crop.width, crop.height];
  const entries = [
    ...(scale ? [doc.context.register(doc.context.obj({ Type: 'Viewport', BBox: pageBox, Measure: measureRef(doc, scale), NM: PDFString.of(revuViewportId()) }))] : []),
    ...viewports.map((v) => doc.context.register(doc.context.obj({ Type: 'Viewport', BBox: userRect(matrix, v.rect), Name: pdfText(v.name), Measure: measureRef(doc, v.scale), NM: PDFString.of(revuViewportId()) }))),
    ...geo,
  ];
  if (entries.length) page.node.set(PDFName.of('VP'), doc.context.register(doc.context.obj(entries)));
  else page.node.delete(PDFName.of('VP'));
}

/**
 * A map registration as a geospatial viewport (ISO 32000-2 §12.10): its box is the region's
 * extent, and /LPTS and /Bounds lie in the unit square over that box, from its lower-left corner.
 */
function geoViewport(doc: PDFDocument, matrix: Matrix, region: GeoRegion): PDFObject {
  const user = (p: readonly [number, number]) => apply(matrix, [p[0], p[1]]);
  const corners = region.bounds.map(user);
  const xs = corners.map((p) => p[0]);
  const ys = corners.map((p) => p[1]);
  const [x0, y0, x1, y1] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  const w = x1 - x0 || 1;
  const h = y1 - y0 || 1;
  const unit = (p: readonly [number, number]) => {
    const [x, y] = user(p);
    return [(x - x0) / w, (y - y0) / h];
  };
  const gcs: LiteralObject = { Type: region.projection.kind === 'geographic' ? 'GEOGCS' : 'PROJCS' };
  if (region.epsg) gcs.EPSG = region.epsg;
  if (region.wkt) gcs.WKT = PDFString.of(region.wkt);
  return doc.context.obj({
    Type: 'Viewport',
    BBox: [x0, y0, x1, y1],
    Name: pdfText(region.name),
    Measure: {
      Type: 'Measure',
      Subtype: 'GEO',
      Bounds: region.bounds.flatMap(unit),
      GPTS: region.points.flatMap((q) => [q.lat, q.lon]),
      LPTS: region.points.flatMap((q) => unit(q.at)),
      GCS: gcs,
      PDU: [PDFName.of('M'), PDFName.of('SQM'), PDFName.of('DEG')],
    },
  });
}

export interface ExportOptions {
  /** Drawing scale per page, for measurement labels and /Measure dictionaries. */
  scaleFor?: (pageIndex: number) => Scale;
  /** Viewports: regions of pages with their own scale, which measurements inside them use. */
  viewports?: readonly Viewport[];
  /** Sheet hyperlinks to write as /Link annotations (rejected links are skipped). */
  links?: readonly StoredLink[];
  /** Named views that hyperlinks jump to, written as named destinations. */
  places?: readonly Place[];
  /**
   * A label per page (e.g. its sheet number), written as the /PageLabels tree so other readers show
   * it; null keeps that page's plain number. Leave unset to keep the file's own labels.
   */
  pageLabels?: readonly (string | null)[];
  /** The bookmark tree, written as the outline; leave unset to keep the file's own. */
  bookmarks?: readonly Bookmark[];
  /** The PDF's own annotations that were imported (by page, /Annots index): replaced, not duplicated. */
  imported?: Record<number, number[]>;
  /** The PDF's own Bluebeam Spaces that were imported (by page, /BSISpaces index). */
  importedSpaces?: Record<number, number[]>;
  /**
   * Pages' own scales (only those set), written as Bluebeam's /VP with `viewports` where they differ
   * from the file's, so other tools measure at the same scale.
   */
  pageScales?: Readonly<Record<number, Scale>>;
  /**
   * Map registrations made in the app, by page: they replace the page's own geospatial viewports
   * (an empty list takes them out). Pages left out keep what the file has.
   */
  geo?: Readonly<Record<number, readonly GeoRegion[]>>;
  /** The document's custom columns, written as Bluebeam's columns and each markup's values. */
  columns?: readonly CustomColumn[];
  /** The document's statuses, for the names of review states. */
  statuses?: readonly MarkupStatusDef[];
  /** The document's assemblies, kept in the catalog's /NBAssemblies; unset leaves the file's own as they are. */
  assemblies?: readonly Assembly[];
  /** The document's catalog items, product lists and takeoff templates, kept in /NBEstimating; unset leaves the file's own. */
  estimating?: Estimating;
  /** The document's portals (Experimental), kept in /NBPortals; unset leaves the file's own. Their copies are ordinary annotations on each page. */
  portals?: readonly Portal[];
  /** AI proposals waiting for review, kept in /NBAIReview; unset leaves the file's own. */
  aiReview?: AiReviewData;
  /**
   * Embeds a font file in place of a standard 14 font (which is only named, and which PDF/A does
   * not allow): e.g. a TrueType font with the same widths. Unset, the standard fonts are used.
   */
  embedFont?: (doc: PDFDocument, name: StandardFonts) => Promise<PDFFont>;
  /**
   * Used in place of the standard fonts (even without `embedFont`) when some markup text has
   * characters they cannot show (Greek, Cyrillic), which would otherwise be drawn as question marks.
   */
  fallbackFont?: (doc: PDFDocument, name: StandardFonts, text: string) => Promise<PDFFont>;
  /**
   * Where the files of installed fonts come from. Markups whose `fontFamily` is an installed font's
   * name get that font embedded (a subset), unless its license forbids embedding (OS/2 fsType
   * "restricted"), it is not TrueType-outlined, or it cannot be loaded: then they are written in the
   * nearest standard font and `onFontFallback` is told. Unset, every named font falls back.
   */
  systemFonts?: SystemFontSource;
  /** Called once per installed font that was not embedded, with why. */
  onFontFallback?: (family: string, reason: FontFallbackReason) => void;
  /**
   * Loads the PDF and later saves it, in place of a plain load and rewrite: e.g. to append the
   * changes as an incremental update, which keeps a signed file's signatures valid.
   */
  open?: (original: ArrayBuffer) => Promise<{ doc: PDFDocument; save: () => Promise<Uint8Array> }>;
}

/**
 * An optional-content group (PDF layer) for each markup layer, added to the document's own
 * layers (a layer the file already has with that name is reused).
 */
function addMarkupLayers(doc: PDFDocument, markups: readonly Markup[]): Map<string, PDFRef> {
  const names = [...new Set(markups.flatMap((m) => (m.layer ? [m.layer] : [])))];
  const out = new Map<string, PDFRef>();
  if (!names.length) return out;
  let props = doc.catalog.lookupMaybe(PDFName.of('OCProperties'), PDFDict);
  if (!props) {
    props = doc.context.obj({ OCGs: [], D: { Order: [], ON: [], OFF: [] } });
    doc.catalog.set(PDFName.of('OCProperties'), props);
  }
  let ocgs = props.lookupMaybe(PDFName.of('OCGs'), PDFArray);
  if (!ocgs) {
    ocgs = doc.context.obj([]);
    props.set(PDFName.of('OCGs'), ocgs);
  }
  let d = props.lookupMaybe(PDFName.of('D'), PDFDict);
  if (!d) {
    d = doc.context.obj({});
    props.set(PDFName.of('D'), d);
  }
  let order = d.lookupMaybe(PDFName.of('Order'), PDFArray);
  if (!order) {
    order = doc.context.obj([]);
    d.set(PDFName.of('Order'), order);
  }
  const existing = new Map<string, PDFRef>();
  for (const x of ocgs.asArray()) {
    if (!(x instanceof PDFRef)) continue;
    const name = doc.context.lookupMaybe(x, PDFDict)?.lookupMaybe(PDFName.of('Name'), PDFString, PDFHexString)?.decodeText();
    if (name) existing.set(name, x);
  }
  for (const name of names) {
    let ref = existing.get(name);
    if (!ref) {
      ref = doc.context.register(doc.context.obj({ Type: 'OCG', Name: pdfText(name) }));
      ocgs.push(ref);
      order.push(ref);
    }
    out.set(name, ref);
  }
  return out;
}

/**
 * Returns a copy of `original` with `markups` written as standard PDF annotations, each with an
 * appearance stream so every viewer draws them identically, plus any hyperlinks.
 */
export async function exportWithAnnotations(original: ArrayBuffer, markups: readonly Markup[], options: ExportOptions = {}): Promise<Uint8Array> {
  const scaleFor = options.scaleFor ?? (() => DEFAULT_SCALE);
  const scaleOf = (m: Markup) => scaleOfMarkup(m, scaleFor(m.pageIndex), options.viewports ?? []);
  const opened = options.open ? await options.open(original) : null;
  const doc = opened?.doc ?? (await PDFDocument.load(original, { updateMetadata: false }));
  const pages = doc.getPages();
  // Imported annotations this save writes over: in a file saved by appending, only these are repaired.
  const rewritten = new Set<PDFDict>();
  const statuses = options.statuses ?? [];

  // Imported markups stand for annotations already in the file (or Bluebeam Spaces): unchanged ones
  // leave them exactly as they are, changed ones are written over them in place.
  const importedSet = (p: number) => new Set(options.imported?.[p] ?? []);
  const linkedTo = (m: Markup): 'annot' | 'space' | null => {
    const l = m.pdfAnnot;
    if (!l || (l.id ?? m.id) !== m.id) return null;
    if (l.space) return options.importedSpaces?.[m.pageIndex]?.includes(l.index) ? 'space' : null;
    return importedSet(m.pageIndex).has(l.index) ? 'annot' : null;
  };
  // Only one markup may stand for each annotation part (a copy keeps the link but is a new markup).
  const claimed = new Set<string>();
  const link = new Map<Markup, 'annot' | 'space'>();
  for (const m of [...markups].sort((a, b) => a.createdAt - b.createdAt)) {
    const kind = linkedTo(m);
    const key = kind && `${kind}:${m.pageIndex}:${m.pdfAnnot!.index}:${m.pdfAnnot!.part ?? 0}`;
    if (!kind || claimed.has(key!)) continue;
    claimed.add(key!);
    link.set(m, kind);
  }
  const changed = (m: Markup) => !link.has(m) || !unchangedSinceImport(m);
  // A new Space belongs in the page's /BSISpaces, where Bluebeam keeps them, not among its annotations.
  const isNewSpace = (m: Markup) => m.type === 'space' && !link.has(m);
  // What gets an annotation written from it: new and changed markups, never Bluebeam Spaces.
  const written = markups.filter((m) => link.get(m) !== 'space' && !isNewSpace(m) && changed(m));

  // Embed only the fonts some written markup's text or label uses.
  const fonts = new Map<FontKey, PDFFont>();
  const namedKeys = new Set<FontKey>();
  // `fallbackFont` is told every character the markups draw, so it can pick a font that has them all (CJK).
  const unicode = options.fallbackFont && needsUnicodeFont(written) ? [...new Set(written.flatMap(drawnStrings).join(''))].join('') : null;
  const embedder = unicode !== null ? (d: PDFDocument, n: StandardFonts) => options.fallbackFont!(d, n, unicode) : options.embedFont;
  const embedStandard = (name: StandardFonts) => (embedder ? embedder(doc, name) : doc.embedFont(name));
  const allDrawn = written.flatMap((m) => (m.type === 'count' && m.style.countSymbol?.markups?.length ? [m, ...m.style.countSymbol.markups] : [m]));
  for (const m of allDrawn) {
    // Stamps always letter in Helvetica, the headline bold.
    const names = [
      ...(m.type === 'stamp'
        ? [StandardFonts.HelveticaBold, StandardFonts.Helvetica, ...(m.stamp?.art ? [StandardFonts.HelveticaBoldOblique, StandardFonts.HelveticaOblique] : [])]
        : styleCapabilities(m.type).font ? [standardFont(m.style, isMeasureKind(m.type))] : []),
      // Styled parts of a text markup letter in the weights and slants they use.
      ...(isTextType(m.type) ? styleRuns(m.text ?? '', spansOf(m), baseTextStyle(m)).map((r) => standardFont({ ...m.style, bold: r.bold, italic: r.italic, fontFamily: r.font ?? m.style.fontFamily }, false)) : []),
      // A table's cells can each have a font of their own.
      ...(m.type === 'table' ? tableCells(m).map((c) => standardFont(c.style, false)) : []),
      ...(m.style.lineStyle ? lineStyleFonts(m.style.lineStyle).map(artStandardFont) : []),
    ];
    for (const name of names) {
      if (fonts.has(name)) continue;
      if (name.startsWith(NAMED_PREFIX)) namedKeys.add(name);
      else fonts.set(name, await embedStandard(name as StandardFonts));
    }
  }
  // Installed fonts: all the variants of a family that markups use are embedded, or none are (so a
  // family never mixes its own look with a standard font's).
  const unembedded = new Set<string>();
  const byFamily = new Map<string, FontKey[]>();
  for (const key of namedKeys) {
    const family = key.slice(NAMED_PREFIX.length).split('|')[0]!;
    byFamily.set(family, [...(byFamily.get(family) ?? []), key]);
  }
  for (const [family, keys] of byFamily) {
    const loaded = new Map<FontKey, PDFFont>();
    let failure: FontFallbackReason | null = options.systemFonts ? null : 'unavailable';
    for (const key of keys) {
      if (failure) break;
      const variant = key.split('|')[1]!;
      const result = await embedInstalled(doc, options.systemFonts!, family, variant[0] === '1', variant[1] === '1');
      if (typeof result === 'string') failure = result;
      else loaded.set(key, result);
    }
    if (failure) {
      unembedded.add(family);
      options.onFontFallback?.(family, failure);
      for (const key of keys) {
        const std = keywordFontOf(key);
        if (!fonts.has(std)) fonts.set(std, await embedStandard(std));
        fonts.set(key, fonts.get(std)!);
      }
    } else for (const [key, font] of loaded) fonts.set(key, font);
  }
  const images = new Map<string, PDFImage>();
  for (const m of allDrawn) {
    const src = isImageType(m.type) || m.type === 'attachment' ? m.image : m.type === 'stamp' ? m.stamp?.art?.image : m.type === 'count' ? m.style.countSymbol?.image : undefined;
    if (!src || images.has(src)) continue;
    const img = await embedDataUrl(doc, src);
    if (img) images.set(src, img);
  }
  const pictures = new Map<string, VectorForm>();
  for (const m of allDrawn) {
    if (!hasVector(m) || pictures.has(m.vector.pdf)) continue;
    const form = await embedVector(doc, m.vector.pdf);
    if (form) pictures.set(m.vector.pdf, form);
    const overlay = m.vector.overlay;
    if (form && overlay && !images.has(overlay)) {
      const img = await embedDataUrl(doc, overlay);
      if (img) images.set(overlay, img);
    }
  }
  const placeNames = addPlaces(doc, pages, options.places ?? []);
  if (options.bookmarks) writeOutline(doc, pages, options.bookmarks, placeNames);
  if (options.pageLabels?.some((l) => l)) writePageLabels(doc, options.pageLabels);
  const columns = writeColumns(doc, options.columns ?? [], markups.some((m) => m.fields && Object.keys(m.fields).length));
  if (options.assemblies) writeAssemblies(doc, options.assemblies);
  if (options.estimating) writeEstimating(doc, options.estimating);
  if (options.portals) writePortals(doc, options.portals);
  if (options.aiReview) writeAiReview(doc, options.aiReview);
  if (options.pageScales || options.viewports?.length || (options.geo && Object.keys(options.geo).length)) {
    pages.forEach((page, i) => writeViewports(doc, page, i, options.pageScales?.[i] ?? null, (options.viewports ?? []).filter((v) => v.pageIndex === i), options.geo?.[i] ?? null, !!options.open));
  }
  const layerRefs = addMarkupLayers(doc, written);

  const byPage = new Map<number, Markup[]>();
  for (const m of markups) {
    if (!byPage.has(m.pageIndex)) byPage.set(m.pageIndex, []);
    byPage.get(m.pageIndex)!.push(m);
  }
  const countSymbols = new Map<string, PDFRef>();
  const pageIndexes = new Set([...byPage.keys(), ...Object.keys(options.imported ?? {}).map(Number), ...Object.keys(options.importedSpaces ?? {}).map(Number)]);
  for (const pageIndex of [...pageIndexes].sort((a, b) => a - b)) {
    const page = pages[pageIndex];
    if (!page) continue;
    const list = (byPage.get(pageIndex) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    const ctx: Ctx = { doc, page, matrix: pageMatrix(page), fonts, images, pictures, countSymbols, scale: scaleFor(pageIndex), all: markups, scaleFor, scaleOf, pages, placeNames, unembedded };
    const build = (m: Markup, orig?: PDFDict) => {
      const dict = annotationDict({ ...ctx, scale: scaleOf(m) }, m);
      // Markups on a layer show and hide with it in other viewers too.
      const oc = m.layer ? layerRefs.get(m.layer) : undefined;
      if (oc) dict.set(PDFName.of('OC'), oc);
      if (columns && (m.fields || dict.has(PDFName.of('BSIColumnData')))) dict.set(PDFName.of('BSIColumnData'), columnData(doc, m, columns, orig?.lookupMaybe(PDFName.of('BSIColumnData'), PDFArray)));
      return dict;
    };

    // The page's imported annotations, by /Annots index, with the markups standing for them.
    const annots = page.node.Annots();
    const imported = importedSet(pageIndex);
    const parts = new Map<number, Markup[]>();
    for (const m of list) {
      if (link.get(m) !== 'annot') continue;
      const i = m.pdfAnnot!.index;
      if (!parts.has(i)) parts.set(i, []);
      parts.get(i)!.push(m);
    }
    // Annotations saved with another's markup: popups, replies, states, and a count's other items.
    const owned = new Set([...parts.values()].flat().flatMap((m) => [...(m.pdfAnnot?.owned ?? []), ...(m.pdfAnnot?.members?.slice(1) ?? [])]));
    const remove = new Set<number>();
    const added: PDFRef[] = [];
    // Each imported markup's group as the file has it (the annotation leading it), and the imported
    // markups rewritten here, so a group changed here (ungrouped, regrouped) is saved as it now is.
    const fileGroup = new Map<Markup, string>();
    const rewrittenHere = new Map<Markup, { dict: PDFDict; ref: PDFRef }>();
    // The imported markups left as they were, for a group changed in part.
    const keptHere = new Map<Markup, { dict: PDFDict; ref: PDFRef }>();
    if (annots) {
      for (const index of imported) {
        if (index >= annots.size()) continue;
        const entry = annots.get(index);
        const orig = doc.context.lookup(entry);
        const ms = (parts.get(index) ?? []).sort((a, b) => (a.pdfAnnot!.part ?? 0) - (b.pdfAnnot!.part ?? 0));
        if (!ms.length) {
          // Its markup was deleted (a popup, reply or state goes with the markup it belongs to).
          if (!owned.has(index)) remove.add(index);
          continue;
        }
        if (!(orig instanceof PDFDict)) continue;
        const lead = groupLead(orig, entry);
        if (lead) for (const m of ms) fileGroup.set(m, lead);
        const inkPaths = orig.lookupMaybe(PDFName.of('InkList'), PDFArray)?.size();
        const allParts = ms[0]!.pdfAnnot!.part === undefined || ms.length === inkPaths;
        if (allParts && ms.every((m) => !changed(m))) {
          if (columns?.moved) realignColumnData(doc, orig, columns);
          if (entry instanceof PDFRef && ms[0]!.type !== 'count') keptHere.set(ms[0]!, { dict: orig, ref: entry });
          continue;
        }
        const main = ms[0]!;
        // A count is one annotation per item: each is written over its own.
        const items = main.type === 'count' && main.points.length ? main.points.map((p) => ({ ...main, points: [p], style: { ...main.style, showLabel: false } })) : null;
        const first = items?.[0] ?? main;
        const ours = build(first, orig);
        // Ink strokes split into several markups go back as one annotation.
        if (ms.length > 1 && (main.type === 'pen' || main.type === 'highlighter')) ours.set(PDFName.of('InkList'), doc.context.obj(ms.map((m) => m.points.flatMap((p) => apply(ctx.matrix, p)))));
        const merged = mergeAnnotation(doc, orig, ours, nativeForm(orig, first, ctx.matrix), first);
        rewritten.add(merged);
        if (columns?.moved && !merged.has(PDFName.of('BSIColumnData'))) realignColumnData(doc, merged, columns);
        // Written over the same object, so anything pointing at it (popups, replies, groups) still does.
        let parentRef: PDFRef;
        if (entry instanceof PDFRef) {
          doc.context.assign(entry, merged);
          parentRef = entry;
        } else {
          parentRef = doc.context.register(merged);
          annots.set(index, parentRef);
        }
        // A count's items are grouped by the count itself.
        if (main.type !== 'count') rewrittenHere.set(main, { dict: merged, ref: parentRef });

        // Replies and review states: those still here stay, removed ones go, new ones are added.
        const replies = new Map((main.replies ?? []).map((r) => [r.id, r]));
        const known = new Map<string, PDFRef>();
        for (const i of main.pdfAnnot!.owned ?? []) {
          const entryI = annots.get(i);
          const o = doc.context.lookup(entryI);
          if (!(o instanceof PDFDict) || nameValue(o, 'Subtype') !== 'Text' || o.has(PDFName.of('StateModel'))) continue;
          const id = o.lookupMaybe(PDFName.of('NM'), PDFString, PDFHexString)?.decodeText() ?? `pdf-${pageIndex}-${i}`;
          const reply = replies.get(id);
          if (!reply) {
            remove.add(i);
            continue;
          }
          if (entryI instanceof PDFRef) known.set(id, entryI);
          if ((o.lookupMaybe(PDFName.of('Contents'), PDFString, PDFHexString)?.decodeText() ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '') !== reply.text) {
            o.set(PDFName.of('Contents'), pdfText(reply.text));
            o.delete(PDFName.of('RC'));
          }
          replies.delete(id);
        }
        added.push(...placeReplies(doc, parentRef, main, known));
        const pop = writePopup(doc, ctx.matrix, main, parentRef, merged, (main.pdfAnnot!.owned ?? []).map((i) => annots.get(i)));
        if (pop) added.push(pop);
        statesToWrite(main, true, statuses).forEach((s, n) => added.push(doc.context.register(stateDict(doc, parentRef, main, s.state, s.model, s.change, n))));
        if (!!main.checked !== !!main.pdfAnnot!.checked) added.push(doc.context.register(stateDict(doc, parentRef, main, main.checked ? 'Marked' : 'Unmarked', 'Marked')));
        if (items) {
          const members = main.pdfAnnot!.members ?? [index];
          const names: string[] = [];
          items.forEach((item, k) => {
            const at = members[k];
            const entryK = k === 0 ? entry : at !== undefined && at < annots.size() ? annots.get(at) : null;
            const origK = entryK ? doc.context.lookup(entryK) : null;
            const own = origK instanceof PDFDict ? origK : orig;
            const dict = k === 0 ? merged : mergeAnnotation(doc, own, build(item), nativeForm(own, item, ctx.matrix), item);
            // As for a new count, only the first carries our data, with every item's point.
            dict.set(PDFName.of(APP_DATA_KEY), pdfText(JSON.stringify(k ? { replyTo: main.id } : appData(main))));
            // Every item says the count's total.
            dict.set(PDFName.of('NumCounts'), PDFNumber.of(items.length));
            dict.set(PDFName.of('Contents'), pdfText(countContents(main, items.length)));
            refreshRichText(dict);
            if (k > 0 && !(origK instanceof PDFDict)) {
              // A new item: the first item's form, in its group.
              dict.set(PDFName.of('NM'), pdfText(`${main.id}-${k}`));
              dict.set(PDFName.of('IRT'), parentRef);
              dict.set(PDFName.of('RT'), PDFName.of('Group'));
              dict.delete(PDFName.of('GroupNesting'));
              added.push(doc.context.register(dict));
            } else if (k > 0 && entryK instanceof PDFRef) doc.context.assign(entryK, dict);
            names.push(dict.lookupMaybe(PDFName.of('NM'), PDFString, PDFHexString)?.decodeText() ?? '');
          });
          // Items deleted here go; the group lists those left.
          for (const at of members.slice(items.length)) remove.add(at);
          const nesting = merged.lookupMaybe(PDFName.of('GroupNesting'), PDFArray);
          if (nesting) {
            // A count of one annotation may lead a group with other markups: those stay listed.
            const list = members.length > 1 ? groupNesting(doc, nesting.get(0), names) : nesting;
            if (members.length === 1) for (const nm of names.slice(1)) list.push(nmName(nm));
            merged.set(PDFName.of('GroupNesting'), list);
          } else if (names.length > 1 && !merged.has(PDFName.of('IRT'))) merged.set(PDFName.of('GroupNesting'), groupNesting(doc, 'Count Measurement', names));
        }
        // Further strokes than the annotation had are new annotations.
        if (!(main.type === 'pen' || main.type === 'highlighter')) for (const extra of ms.slice(1)) added.push(doc.context.register(build(extra)));
      }
      // Annotations that were not imported keep their column values where the columns now are.
      if (columns?.moved) {
        annots.asArray().forEach((entry, i) => {
          if (imported.has(i)) return;
          const d = doc.context.lookup(entry);
          if (d instanceof PDFDict) realignColumnData(doc, d, columns);
        });
      }
      for (const i of [...remove].sort((a, b) => b - a)) {
        dropFlag(doc, doc.context.lookup(annots.get(i)));
        annots.remove(i);
      }
    }
    for (const ref of added) page.node.addAnnot(ref);

    // Bluebeam Spaces stay in /BSISpaces.
    const importedSpaces = options.importedSpaces?.[pageIndex];
    if (importedSpaces?.length) writeSpaces(doc, page, ctx.matrix, list.filter((m) => link.get(m) === 'space'), importedSpaces);

    // New markups, and imported ones whose annotation is gone, are added.
    const made = new Map<Markup, { dict: PDFDict; ref: PDFRef }>();
    for (const m of list) {
      if (link.has(m)) continue;
      if (isNewSpace(m)) {
        addSpace(doc, page, ctx.matrix, m);
        continue;
      }
      // A count is one annotation per item, grouped, each saying the group's total (and only the first carries our data).
      const items = m.type === 'count' && m.points.length ? m.points.map((p, i) => ({ ...m, id: i ? `${m.id}~${i}` : m.id, points: [p], style: { ...m.style, showLabel: false } })) : [m];
      const dict = build(items[0]!);
      if (m.type === 'count') {
        dict.set(PDFName.of(APP_DATA_KEY), pdfText(JSON.stringify(appData(m))));
        dict.set(PDFName.of('NumCounts'), PDFNumber.of(items.length));
        dict.set(PDFName.of('Contents'), pdfText(countContents(m, items.length)));
      }
      const ref = doc.context.register(dict);
      page.node.addAnnot(ref);
      made.set(m, { dict, ref });
      const pop = writePopup(doc, ctx.matrix, m, ref, dict, []);
      if (pop) page.node.addAnnot(pop);
      if (m.type === 'count' && items.length > 1) {
        const others = items.slice(1).map((item) => {
          const d = build(item);
          d.set(PDFName.of(APP_DATA_KEY), pdfText(JSON.stringify({ replyTo: m.id })));
          d.set(PDFName.of('NumCounts'), PDFNumber.of(items.length));
          d.set(PDFName.of('Contents'), pdfText(countContents(m, items.length)));
          d.set(PDFName.of('IRT'), ref);
          d.set(PDFName.of('RT'), PDFName.of('Group'));
          page.node.addAnnot(doc.context.register(d));
          return item.id;
        });
        dict.set(PDFName.of('GroupNesting'), groupNesting(doc, 'Count Measurement', [m.id, ...others]));
      }
      if (m.type === 'flagLabel') addFlag(doc, dict, ref);
      for (const replyRef of placeReplies(doc, ref, m, new Map())) page.node.addAnnot(replyRef);
      statesToWrite(m, false, statuses).forEach((s, n) => page.node.addAnnot(doc.context.register(stateDict(doc, ref, m, s.state, s.model, s.change, n))));
      if (m.checked) page.node.addAnnot(doc.context.register(stateDict(doc, ref, m, 'Marked', 'Marked')));
    }
    const { grouped, titles } = regrouped(list, made, rewrittenHere, fileGroup, keptHere);
    writeGroups(doc, grouped, titles);
    // A member left as it was that is written again counts as rewritten (a signed file repairs just those).
    for (const [m, at] of grouped) if (keptHere.has(m)) rewritten.add(at.dict);
  }
  // Appending (a signed file): an annotation this save does not otherwise change is left as it was,
  // so saving without edits adds nothing after the signatures.
  repairGroupNesting(doc, opened ? rewritten : undefined);
  if (options.links) addLinks(doc, pages, options.links);
  return opened ? opened.save() : doc.save();
}
