import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, StandardFonts, type PDFFont, type PDFObject } from 'pdf-lib';
import { decodePdfStream } from './inflateBounded';
import { arr, dict, nameOf, num, PdfName, refNum, str, type PdfDictValue, type PdfExtras, type PdfPageExtras, type PdfValue } from './bluebeam';
import { toPdfValue } from './pdfValue';
import { PATTERN_TILE, readPatternTile } from './bluebeamHatch';
import { readAppearance, type Matrix } from './measureAppearance';
import { parseToUnicodeCMap, readFreeTextRuns, type ToUnicodeMap } from './richText';
import { AI_REVIEW_KEY, ASSEMBLIES_KEY, ESTIMATING_KEY, PORTALS_KEY, pageMatrix } from './export';
import { isEmptyAiReview, sanitizeAiReview, type AiReviewData } from './aiReview';
import { sanitizePortals, type Portal } from './portals';
import { sanitizeAssemblies, type Assembly } from './assemblies';
import { sanitizeEstimating, type Estimating } from './estimating';

/** Above this size the raw read is skipped (PDFium's view of the annotations still applies). */
const MAX_BYTES = 400 * 1024 * 1024;

/**
 * Reads what PDFium cannot report about a PDF's annotations: their dictionaries as plain values,
 * Bluebeam's per-page viewports and Spaces, custom columns, layer names and image markups'
 * pictures. Everything is copied out, so `bytes` may be handed elsewhere afterwards. Null when the
 * file is too large or cannot be parsed.
 */
export async function readPdfExtras(bytes: ArrayBuffer | Uint8Array): Promise<PdfExtras | null> {
  if (bytes.byteLength > MAX_BYTES) return null;
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch {
    return null;
  }
  const ctx = doc.context;

  const value = (obj: PDFObject | undefined, key: string | null, depth: number): PdfValue => toPdfValue(ctx, obj, key, depth);
  const dictValue = (obj: PDFObject | undefined): PdfDictValue | null => dict(value(obj, null, 0));

  // Measures the text a measurement's appearance draws (Revu's is Helvetica).
  let helvetica: PDFFont | null = null;
  const images = new Map<number, string>();
  const pages: PdfPageExtras[] = [];
  for (const page of doc.getPages()) {
    const annots: (PdfDictValue | null)[] = [];
    const objectNumbers: number[] = [];
    for (const entry of page.node.Annots()?.asArray() ?? []) {
      objectNumbers.push(entry instanceof PDFRef ? entry.objectNumber : 0);
      let a = dictValue(entry);
      // A turned text box (Bluebeam /Rotation): its /Rect is the turned bounds, the unturned box is its appearance's /BBox.
      if (a && a.Rotation !== undefined && entry) {
        const box = apNumbers(ctx, entry, 'BBox', 4);
        if (box) a = { ...a, APBBox: box };
        const matrix = apNumbers(ctx, entry, 'Matrix', 6);
        if (matrix) a = { ...a, APMatrix: matrix };
      }
      // A stamp/snapshot whose blend mode lives in its appearance's ExtGState rather than /BM.
      if (a && a.BM === undefined && entry && nameOf(a.Subtype) === 'Stamp') {
        const bm = apBlendMode(ctx, entry);
        if (bm) a = { ...a, APBlendMode: new PdfName(bm) };
      }
      // A hatched shape: its tile is a stream, which the plain values only point at.
      if (a && a.Pattern !== undefined) {
        const tile = readPatternTile(ctx, entry);
        if (tile) a = { ...a, [PATTERN_TILE]: tile };
      }
      if (a && entry && /Dimension$|SketchToScale$|^PolyLineAngle$|^PolygonVolume$|^PolygonRadius$/.test(nameOf(a.IT) ?? '')) {
        helvetica ??= await doc.embedFont(StandardFonts.Helvetica);
        const drawn = apDraw(ctx, entry, helvetica);
        if (drawn) a = { ...a, APDraw: drawn };
      }
      // A FreeText whose appearance uses mixed sizes or text rise (e.g. Bluebeam Revu subscript).
      if (a && entry && nameOf(a.Subtype) === 'FreeText') {
        const runs = apTextRuns(ctx, entry);
        if (runs) a = { ...a, APTextRuns: runs };
      }
      const image = refNum(a?.Image);
      if (a && image !== null && entry) {
        const axes = apImageAxes(ctx, entry);
        if (axes) a = { ...a, APImageAxes: axes };
      }
      annots.push(a);
      if (image !== null && !images.has(image)) {
        const url = await imageDataUrl(ctx.lookup(PDFRef.of(image)));
        if (url) images.set(image, url);
      }
    }
    const list = (key: string) => arr(value(page.node.get(PDFName.of(key)), key, 0)).flatMap((v) => (dict(v) ? [dict(v)!] : []));
    const turned = page.getRotation().angle % 180 !== 0;
    const crop = page.getCropBox();
    pages.push({
      matrix: pageMatrix(page),
      width: turned ? crop.height : crop.width,
      height: turned ? crop.width : crop.height,
      annots,
      objectNumbers,
      viewports: list('VP'),
      spaces: list('BSISpaces'),
    });
  }

  const ocgNames = new Map<number, string>();
  const props = doc.catalog.lookupMaybe(PDFName.of('OCProperties'), PDFDict);
  for (const ref of props?.lookupMaybe(PDFName.of('OCGs'), PDFArray)?.asArray() ?? []) {
    if (!(ref instanceof PDFRef)) continue;
    const name = str(dictValue(ref)?.Name);
    if (name) ocgNames.set(ref.objectNumber, name);
  }

  const columns = arr(value(doc.catalog.get(PDFName.of('BSIAnnotColumns')), 'BSIAnnotColumns', 0)).flatMap((c) => (dict(c) ? [dict(c)!] : []));
  const statusDefs = arr(value(doc.catalog.get(PDFName.of('BSIStatus')), 'BSIStatus', 0)).flatMap((c) => (dict(c) ? [dict(c)!] : []));
  const assemblies = readAssemblies(str(value(doc.catalog.get(PDFName.of(ASSEMBLIES_KEY)), ASSEMBLIES_KEY, 0)));
  const estimating = readEstimating(str(value(doc.catalog.get(PDFName.of(ESTIMATING_KEY)), ESTIMATING_KEY, 0)));
  const portals = readPortals(str(value(doc.catalog.get(PDFName.of(PORTALS_KEY)), PORTALS_KEY, 0)), pages.length);
  const aiReview = readAiReview(str(value(doc.catalog.get(PDFName.of(AI_REVIEW_KEY)), AI_REVIEW_KEY, 0)), pages.length);
  return { pages, ocgNames, columns, statusDefs, images, ...(assemblies.length ? { assemblies } : {}), ...(estimating ? { estimating } : {}), ...(portals.length ? { portals } : {}), ...(aiReview ? { aiReview } : {}) };
}

/** Non-normal /BM name from an annotation's normal appearance /Resources/ExtGState, if any. */
function apBlendMode(ctx: PDFDocument['context'], entry: PDFObject): string | null {
  try {
    const annot = entry instanceof PDFRef ? ctx.lookup(entry) : entry;
    if (!(annot instanceof PDFDict)) return null;
    const n = annot.lookupMaybe(PDFName.of('AP'), PDFDict)?.lookup(PDFName.of('N'));
    if (!(n instanceof PDFRawStream)) return null;
    const gs = n.dict.lookupMaybe(PDFName.of('Resources'), PDFDict)?.lookupMaybe(PDFName.of('ExtGState'), PDFDict);
    if (!gs) return null;
    for (const [, val] of gs.entries()) {
      const d = ctx.lookup(val);
      if (!(d instanceof PDFDict)) continue;
      const bm = d.lookup(PDFName.of('BM'));
      if (bm instanceof PDFName) {
        const name = bm.decodeText();
        if (name && name !== 'Normal' && name !== 'Compatible') return name;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Which way an image markup's appearance draws its picture: the user-space directions of the
 * picture's right and top ([rx, ry, tx, ty]), from the matrix in force where the stream paints an
 * image. Null when it paints none directly.
 */
function apImageAxes(ctx: PDFDocument['context'], entry: PDFObject): number[] | null {
  try {
    const annot = entry instanceof PDFRef ? ctx.lookup(entry) : entry;
    if (!(annot instanceof PDFDict)) return null;
    const ap = annot.lookup(PDFName.of('AP'));
    if (!(ap instanceof PDFDict)) return null;
    const n = ap.lookup(PDFName.of('N'));
    if (!(n instanceof PDFRawStream)) return null;
    const xobjects = n.dict.lookupMaybe(PDFName.of('Resources'), PDFDict)?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    const bytes = decodePdfStream(n);
    // An image markup's appearance is a few operators; anything long is something else.
    if (!xobjects || bytes.length > 100_000) return null;
    const matrix = n.dict.lookupMaybe(PDFName.of('Matrix'), PDFArray)?.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : NaN));
    // Only the turning part of each matrix matters here: [a, b, c, d].
    const then = (m: number[], [a, b, c, d]: number[]) => [m[0]! * a! + m[1]! * c!, m[0]! * b! + m[1]! * d!, m[2]! * a! + m[3]! * c!, m[2]! * b! + m[3]! * d!];
    let ctm = [1, 0, 0, 1];
    const saved: number[][] = [];
    const words = String.fromCharCode(...bytes).split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      if (words[i] === 'q') saved.push(ctm);
      else if (words[i] === 'Q') ctm = saved.pop() ?? ctm;
      else if (words[i] === 'cm' && i >= 6) ctm = then(words.slice(i - 6, i - 2).map(Number), ctm);
      else if (words[i] === 'Do' && words[i - 1]?.startsWith('/')) {
        const x = xobjects.lookup(PDFName.of(words[i - 1]!.slice(1)));
        if (!(x instanceof PDFRawStream) || x.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;
        const out = matrix?.length === 6 ? then(ctm, matrix.slice(0, 4)) : ctm;
        return out.every(Number.isFinite) ? out : null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** What an annotation's normal appearance draws (see `readAppearance`), in user space; null if it cannot be read. */
function apDraw(ctx: PDFDocument['context'], entry: PDFObject, font: PDFFont): PdfDictValue | null {
  try {
    const annot = entry instanceof PDFRef ? ctx.lookup(entry) : entry;
    if (!(annot instanceof PDFDict)) return null;
    const n = annot.lookupMaybe(PDFName.of('AP'), PDFDict)?.lookup(PDFName.of('N'));
    if (!(n instanceof PDFRawStream)) return null;
    const numbers = (d: PDFDict, key: string) => d.lookupMaybe(PDFName.of(key), PDFArray)?.asArray().map((x) => (ctx.lookup(x) as PDFNumber).asNumber());
    const rect = numbers(annot, 'Rect');
    const box = numbers(n.dict, 'BBox');
    if (rect?.length !== 4 || box?.length !== 4) return null;
    const [a, b, c, d, e, f] = (numbers(n.dict, 'Matrix') ?? [1, 0, 0, 1, 0, 0]) as Matrix;
    // The appearance's box, through its /Matrix, is fitted to /Rect.
    const corners = [[box[0]!, box[1]!], [box[2]!, box[1]!], [box[2]!, box[3]!], [box[0]!, box[3]!]].map(([x, y]) => [a * x! + c * y! + e, b * x! + d * y! + f] as const);
    const xs = corners.map((p) => p[0]);
    const ys = corners.map((p) => p[1]);
    const sx = Math.abs(rect[2]! - rect[0]!) / (Math.max(...xs) - Math.min(...xs) || 1);
    const sy = Math.abs(rect[3]! - rect[1]!) / (Math.max(...ys) - Math.min(...ys) || 1);
    const place: Matrix = [a * sx, b * sy, c * sx, d * sy, (e - Math.min(...xs)) * sx + Math.min(rect[0]!, rect[2]!), (f - Math.min(...ys)) * sy + Math.min(rect[1]!, rect[3]!)];
    const drawn = readAppearance(new TextDecoder('latin1').decode(decodePdfStream(n)), place, (text, size) => {
      try {
        return font.widthOfTextAtSize(text, size);
      } catch {
        return text.length * size * 0.55;
      }
    });
    if (!drawn) return null;
    return {
      Texts: drawn.texts.map((t) => [t.text, ...t.at, ...t.dir]),
      Arrows: drawn.arrows.map((h) => [...h]),
      Curves: drawn.curves.map((p) => [...p]),
    };
  } catch {
    return null;
  }
}

/** Per-run `[text, size, rise, charSpacing, wordSpacing, scaleX]` from a FreeText's normal appearance stream. */
function apTextRuns(ctx: PDFDocument['context'], entry: PDFObject): [string, number, number, number, number, number][] | null {
  try {
    const annot = entry instanceof PDFRef ? ctx.lookup(entry) : entry;
    if (!(annot instanceof PDFDict)) return null;
    const n = annot.lookupMaybe(PDFName.of('AP'), PDFDict)?.lookup(PDFName.of('N'));
    if (!(n instanceof PDFRawStream)) return null;
    const bytes = decodePdfStream(n);
    if (bytes.length > 200_000) return null;
    const numbers = (d: PDFDict, key: string) => d.lookupMaybe(PDFName.of(key), PDFArray)?.asArray().map((x) => (ctx.lookup(x) instanceof PDFNumber ? (ctx.lookup(x) as PDFNumber).asNumber() : NaN));
    let scale = 1;
    const rect = numbers(annot, 'Rect');
    const box = numbers(n.dict, 'BBox');
    if (rect?.length === 4 && box?.length === 4 && rect.every(Number.isFinite) && box.every(Number.isFinite)) {
      const [a, b, c, d] = numbers(n.dict, 'Matrix') ?? [1, 0, 0, 1, 0, 0];
      const corners = [[box[0]!, box[1]!], [box[2]!, box[1]!], [box[2]!, box[3]!], [box[0]!, box[3]!]].map(([x, y]) => [a! * x! + c! * y!, b! * x! + d! * y!] as const);
      const ys = corners.map((p) => p[1]);
      const h = Math.max(...ys) - Math.min(...ys);
      const sy = h > 1e-4 ? Math.abs(rect[3]! - rect[1]!) / h : 1;
      const mScale = Math.hypot(c!, d!);
      if (Number.isFinite(sy * mScale) && sy * mScale > 0) scale = sy * mScale;
    }
    const fontMaps = new Map<string, ToUnicodeMap>();
    const fonts = n.dict.lookupMaybe(PDFName.of('Resources'), PDFDict)?.lookupMaybe(PDFName.of('Font'), PDFDict);
    if (fonts) {
      for (const [fKey, fVal] of fonts.entries()) {
        const fontDict = ctx.lookup(fVal);
        if (!(fontDict instanceof PDFDict)) continue;
        const tu = fontDict.lookup(PDFName.of('ToUnicode'));
        if (!(tu instanceof PDFRawStream)) continue;
        const tuBytes = decodePdfStream(tu);
        if (tuBytes.length > 200_000) continue;
        const parsed = parseToUnicodeCMap(new TextDecoder('latin1').decode(tuBytes));
        if (parsed) fontMaps.set(fKey.decodeText(), parsed);
      }
    }
    const runs = readFreeTextRuns(new TextDecoder('latin1').decode(bytes), scale, fontMaps.size ? fontMaps : undefined);
    return runs ? runs.map((r) => [r.text, r.size, r.rise, r.charSpacing ?? 0, r.wordSpacing ?? 0, r.scaleX ?? 100]) : null;
  } catch {
    return null;
  }
}

/** A list of `length` numbers (/BBox, /Matrix) of an annotation's normal appearance stream, or null. */
function apNumbers(ctx: PDFDocument['context'], entry: PDFObject, key: string, length: number): number[] | null {
  try {
    const annot = entry instanceof PDFRef ? ctx.lookup(entry) : entry;
    if (!(annot instanceof PDFDict)) return null;
    const ap = annot.lookup(PDFName.of('AP'));
    if (!(ap instanceof PDFDict)) return null;
    const n = ap.lookup(PDFName.of('N'));
    const d = n instanceof PDFRawStream ? n.dict : null;
    const bb = d?.lookup(PDFName.of(key));
    if (!(bb instanceof PDFArray)) return null;
    const v = bb.asArray().map((x) => (ctx.lookup(x) instanceof PDFNumber ? (ctx.lookup(x) as PDFNumber).asNumber() : NaN));
    return v.length === length && v.every(Number.isFinite) ? v : null;
  } catch {
    return null;
  }
}

function readEstimating(json: string | null): Estimating | null {
  if (!json) return null;
  try {
    const out = sanitizeEstimating(JSON.parse(json));
    return out.items.length || out.productLists.length || out.templates.length ? out : null;
  } catch {
    return null;
  }
}

function readAiReview(json: string | null, pageCount: number): AiReviewData | null {
  if (!json) return null;
  try {
    const out = sanitizeAiReview(JSON.parse(json), pageCount);
    return isEmptyAiReview(out) ? null : out;
  } catch {
    return null;
  }
}

function readPortals(json: string | null, pageCount: number): Portal[] {
  if (!json) return [];
  try {
    return sanitizePortals(JSON.parse(json), pageCount);
  } catch {
    return [];
  }
}

function readAssemblies(json: string | null): Assembly[] {
  if (!json) return [];
  try {
    return sanitizeAssemblies(JSON.parse(json));
  } catch {
    return [];
  }
}

/** An image XObject as a PNG (or, for JPEG data, JPEG) data URL; null if it cannot be decoded here. */
export async function imageDataUrl(obj: PDFObject | undefined): Promise<string | null> {
  if (!(obj instanceof PDFRawStream)) return null;
  const d = obj.dict;
  const filters = [d.lookup(PDFName.of('Filter'))].flatMap((f) => (f instanceof PDFArray ? f.asArray() : f ? [f] : [])).map((f) => (f instanceof PDFName ? f.decodeText() : ''));
  try {
    if (filters.length === 1 && filters[0] === 'DCTDecode') return `data:image/jpeg;base64,${base64(obj.contents)}`;
    if (filters.includes('DCTDecode') || filters.includes('JPXDecode') || filters.includes('JBIG2Decode') || filters.includes('CCITTFaxDecode')) return null;
    const width = num(simple(d.lookup(PDFName.of('Width'))));
    const height = num(simple(d.lookup(PDFName.of('Height'))));
    const bpc = num(simple(d.lookup(PDFName.of('BitsPerComponent')))) ?? 8;
    if (!width || !height || bpc !== 8) return null;
    const components = colorComponents(d.lookup(PDFName.of('ColorSpace')));
    if (!components) return null;
    const data = unpredict(decodePdfStream(obj), d.lookup(PDFName.of('DecodeParms')), width, components);
    let alpha: Uint8Array | null = null;
    const smask = d.lookup(PDFName.of('SMask'));
    if (smask instanceof PDFRawStream) {
      const sw = num(simple(smask.dict.lookup(PDFName.of('Width'))));
      const sh = num(simple(smask.dict.lookup(PDFName.of('Height'))));
      if (sw === width && sh === height) alpha = unpredict(decodePdfStream(smask), smask.dict.lookup(PDFName.of('DecodeParms')), width, 1);
    }
    const rgba = samplesToRgba(width, height, components, data, alpha);
    return rgba ? rgbaToPngDataUrl(width, height, rgba) : null;
  } catch {
    return null;
  }
}

/**
 * Undoes a Flate stream's /Predictor (PNG row filters, or TIFF predictor 2), which pdf-lib's
 * decoder leaves in place. 8 bits per component only.
 */
function unpredict(data: Uint8Array, parms: PDFObject | undefined, width: number, components: number): Uint8Array {
  const p = parms instanceof PDFArray ? parms.lookup(0) : parms;
  if (!(p instanceof PDFDict)) return data;
  const predictor = num(simple(p.lookup(PDFName.of('Predictor')))) ?? 1;
  const colors = num(simple(p.lookup(PDFName.of('Colors')))) ?? components;
  const columns = num(simple(p.lookup(PDFName.of('Columns')))) ?? width;
  return removePredictor(data, predictor, columns, colors);
}

/**
 * Undoes a Flate image's predictor. `data` is the inflated samples; `predictor` below 2 means they
 * are already plain pixels. 8 bits per component only.
 */
export function removePredictor(data: Uint8Array, predictor: number, columns: number, colors: number): Uint8Array {
  if (predictor < 2) return data;
  const bpp = colors;
  const row = columns * colors;
  if (predictor === 2) {
    const out = data.slice();
    for (let y = 0; y * row < out.length; y++) for (let x = bpp; x < row; x++) out[y * row + x] = (out[y * row + x]! + out[y * row + x - bpp]!) & 255;
    return out;
  }
  const rows = Math.floor(data.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let y = 0; y < rows; y++) {
    const type = data[y * (row + 1)]!;
    const src = y * (row + 1) + 1;
    const dst = y * row;
    for (let x = 0; x < row; x++) {
      const raw = data[src + x]!;
      const left = x >= bpp ? out[dst + x - bpp]! : 0;
      const up = y > 0 ? out[dst - row + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? out[dst - row + x - bpp]! : 0;
      let v: number;
      if (type === 1) v = raw + left;
      else if (type === 2) v = raw + up;
      else if (type === 3) v = raw + ((left + up) >> 1);
      else if (type === 4) {
        const pa = Math.abs(up - upLeft);
        const pb = Math.abs(left - upLeft);
        const pc = Math.abs(left + up - 2 * upLeft);
        v = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      } else v = raw;
      out[dst + x] = v & 255;
    }
  }
  return out;
}

/** 8-bit image samples (predictor already removed) as straight RGBA. Null when the buffer is short. */
export function samplesToRgba(width: number, height: number, components: number, data: Uint8Array, alpha: Uint8Array | null): Uint8Array | null {
  if (!width || !height || data.length < width * height * components) return null;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * components;
    let r: number, g: number, b: number;
    if (components === 1) r = g = b = data[s]!;
    else if (components === 3) [r, g, b] = [data[s]!, data[s + 1]!, data[s + 2]!];
    else {
      const k = 1 - data[s + 3]! / 255;
      [r, g, b] = [0, 1, 2].map((j) => Math.round((255 - data[s + j]!) * k)) as [number, number, number];
    }
    rgba.set([r, g, b, alpha && alpha.length > i ? (alpha[i] ?? 255) : 255], i * 4);
  }
  return rgba;
}

/** An 8-bit RGBA image as a PNG data URL. */
export async function rgbaToPngDataUrl(width: number, height: number, rgba: Uint8Array): Promise<string> {
  return `data:image/png;base64,${base64(await encodePng(width, height, rgba))}`;
}

/** A number or name, for reading image dictionaries. */
function simple(obj: PDFObject | undefined): PdfValue {
  if (obj instanceof PDFNumber) return obj.asNumber();
  if (obj instanceof PDFName) return new PdfName(obj.decodeText());
  return null;
}

/** Components per pixel of a colour space; null for ones not handled (Indexed, Lab, ...). */
function colorComponents(cs: PDFObject | undefined): number | null {
  if (cs instanceof PDFName) return ({ DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4, CalGray: 1, CalRGB: 3 } as Record<string, number>)[cs.decodeText()] ?? null;
  if (cs instanceof PDFArray) {
    const kind = nameOf(simple(cs.lookup(0)));
    if (kind === 'ICCBased') {
      const icc = cs.lookup(1);
      const n = icc instanceof PDFRawStream ? num(simple(icc.dict.lookup(PDFName.of('N')))) : null;
      return n === 1 || n === 3 || n === 4 ? n : null;
    }
    if (kind === 'CalRGB') return 3;
    if (kind === 'CalGray') return 1;
  }
  return null;
}

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** An 8-bit RGBA PNG. */
export async function encodePng(width: number, height: number, rgba: Uint8Array): Promise<Uint8Array> {
  const raw = new Uint8Array(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', await deflate(raw)), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
