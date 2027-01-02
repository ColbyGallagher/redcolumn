// Changes the colours of a vector Snapshot's one-page PDF where they are written: the colour
// operators of its content (and nested forms) and the pixels of its pictures, so it stays vector.
// The change is the same function of RGBA pixels the raster path runs (Change Colours, Adjust
// Image), so a line follows the same rule as the pixels of the picture beside it.
import { decodePdfStream } from '@nb/markup/inflate';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, type PDFContext, type PDFObject } from 'pdf-lib';
import { Scanner } from '../documents/renderCopy/content';

/** Alters RGBA pixels in place; alpha under half means see-through. */
export type PixelChange = (data: Uint8ClampedArray) => void;

export interface VectorRecolourOptions {
  change: PixelChange;
  /** #rrggbb painted behind everything. */
  background?: string;
  /** Decodes a JPEG held in the PDF to RGBA, `width` × `height`. Unset, such a picture cannot be changed. */
  decodeJpeg?: (bytes: Uint8Array, width: number, height: number) => Promise<Uint8ClampedArray>;
}

/** The drawing has something that cannot be recoloured as vector content. */
export class CannotRecolour extends Error {}

const cannot = (what: string): never => {
  throw new CannotRecolour(what);
};

/** Deepest forms inside forms, and most pixels in one picture. */
const MAX_DEPTH = 24;
const MAX_IMAGE_PIXELS = 40_000_000;
/** A fill this light is taken to be paper: a wipeout that hides what is under it. */
const PAPER = 240;

type Rgb = [number, number, number];

/** The colour space `sc` works in: its name in the content and component count; null when it cannot be told. */
type Space = { name: string; n: 1 | 3 | 4 } | null;

interface State {
  fill: Space;
  stroke: Space;
  /** The colour was made see-through: what would paint with it is left out. */
  fillClear: boolean;
  strokeClear: boolean;
  /** The fill colour, as it was, is close to white. */
  fillPaper: boolean;
  /** Text render mode. */
  tr: number;
}

const GRAY: Space = { name: 'DeviceGray', n: 1 };

const fmt = (v: number) => String(Math.round(v * 10000) / 10000);

const latin1 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return s;
};
const latin1Bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

const decodeName = (raw: string) => PDFName.of(raw.replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))));

/** Device components (0..1) as RGB bytes. */
function toRgb(c: readonly number[]): Rgb {
  const byte = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255);
  if (c.length === 1) return [byte(c[0]!), byte(c[0]!), byte(c[0]!)];
  if (c.length === 3) return [byte(c[0]!), byte(c[1]!), byte(c[2]!)];
  const k = 1 - c[3]!;
  return [byte((1 - c[0]!) * k), byte((1 - c[1]!) * k), byte((1 - c[2]!) * k)];
}

/** What `rgb` becomes: the same array when unchanged, null when see-through. */
function mapColour(rgb: Rgb, change: PixelChange): Rgb | null {
  const px = new Uint8ClampedArray([...rgb, 255]);
  change(px);
  if (px[3]! < 128) return null;
  return px[0] === rgb[0] && px[1] === rgb[1] && px[2] === rgb[2] ? rgb : [px[0]!, px[1]!, px[2]!];
}

const setRgb = (rgb: Rgb, stroke: boolean) => `${rgb.map((v) => fmt(v / 255)).join(' ')} ${stroke ? 'RG' : 'rg'}`;

interface Job {
  doc: PDFDocument;
  ctx: PDFContext;
  options: VectorRecolourOptions;
  /** Something visible has been painted so far, so leaving out a white fill would uncover it. */
  painted: boolean;
  /** Rewritten forms and pictures, by the original and the state that reached it. */
  done: Map<string, PDFRef>;
}

const lookup = (job: Job, o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? job.ctx.lookup(o) : o);

const dictIn = (job: Job, res: PDFDict | undefined, key: string): PDFDict | undefined => {
  const d = lookup(job, res?.get(PDFName.of(key)));
  return d instanceof PDFDict ? d : undefined;
};

const numberIn = (job: Job, d: PDFDict, key: string): number | undefined => {
  const n = lookup(job, d.get(PDFName.of(key)));
  return n instanceof PDFNumber ? n.asNumber() : undefined;
};

/** The component count of a colour space that maps straight onto device colours; null for any other. */
function components(job: Job, space: PDFObject | undefined): 1 | 3 | 4 | null {
  const s = lookup(job, space);
  if (s instanceof PDFName) {
    const n = s.decodeText();
    return n === 'DeviceGray' ? 1 : n === 'DeviceRGB' ? 3 : n === 'DeviceCMYK' ? 4 : null;
  }
  if (!(s instanceof PDFArray)) return null;
  const kind = lookup(job, s.get(0));
  if (!(kind instanceof PDFName)) return null;
  if (kind.decodeText() === 'CalGray') return 1;
  if (kind.decodeText() === 'CalRGB') return 3;
  if (kind.decodeText() !== 'ICCBased') return null;
  const profile = lookup(job, s.get(1));
  const n = profile instanceof PDFStream ? numberIn(job, profile.dict, 'N') : undefined;
  return n === 1 || n === 3 || n === 4 ? n : null;
}

async function rewrite(job: Job, data: Uint8Array, res: PDFDict | undefined, state: State, depth: number): Promise<{ bytes: Uint8Array; xobjects: Map<string, PDFRef> }> {
  if (depth > MAX_DEPTH) cannot('forms nested too deeply');
  const { change } = job.options;
  const sc = new Scanner(data);
  const out: string[] = [];
  const xobjects = new Map<string, PDFRef>();
  const names = new Map<PDFRef, string>();
  const stack: State[] = [];
  let s = { ...state };
  let copied = 0;
  const replace = (start: number, end: number, text: string) => {
    out.push(latin1(data.subarray(copied, start)), text);
    copied = end;
  };
  const paint = (fill: boolean, stroke: boolean) => {
    if (fill && s.fillClear && s.fillPaper && job.painted) cannot('a white fill covers other content');
    if ((fill && !s.fillClear) || (stroke && !s.strokeClear)) job.painted = true;
  };
  // `lead` goes before a new colour; `kept` is written when the colour stays or is see-through.
  const setColour = (values: number[], stroke: boolean, kept: string, lead = '') => {
    const rgb = toRgb(values);
    const to = mapColour(rgb, change);
    if (stroke) s.strokeClear = !to;
    else {
      s.fillClear = !to;
      s.fillPaper = Math.min(...rgb) >= PAPER;
    }
    replace(sc.start, sc.end, to && to !== rgb ? lead + setRgb(to, stroke) : kept);
  };

  while (sc.next()) {
    const op = sc.op;
    const original = () => latin1(data.subarray(sc.start, sc.end));
    switch (op) {
      case 'q':
        stack.push({ ...s });
        break;
      case 'Q':
        s = stack.pop() ?? s;
        break;
      case 'g':
      case 'G':
      case 'rg':
      case 'RG':
      case 'k':
      case 'K': {
        const stroke = op === op.toUpperCase();
        const n = op.toLowerCase() === 'g' ? 1 : op.toLowerCase() === 'rg' ? 3 : 4;
        if (sc.numCount !== n) cannot('a malformed colour');
        const space: Space = { name: n === 1 ? 'DeviceGray' : n === 3 ? 'DeviceRGB' : 'DeviceCMYK', n };
        if (stroke) s.stroke = space;
        else s.fill = space;
        setColour([...sc.nums.subarray(0, n)], stroke, original());
        break;
      }
      case 'cs':
      case 'CS': {
        const stroke = op === 'CS';
        const n = components(job, dictIn(job, res, 'ColorSpace')?.get(decodeName(sc.name)) ?? decodeName(sc.name));
        if (!n) cannot(`the ${sc.name} colour space`);
        const space: Space = { name: sc.name, n: n! };
        if (stroke) s.stroke = space;
        else s.fill = space;
        // A new space starts at black.
        const black = n === 4 ? [0, 0, 0, 1] : new Array<number>(n!).fill(0);
        setColour(black, stroke, original(), `${original()} `);
        break;
      }
      case 'sc':
      case 'SC':
      case 'scn':
      case 'SCN': {
        const stroke = op.startsWith('S');
        const space = stroke ? s.stroke : s.fill;
        if (!space || sc.numCount !== space.n || sc.operands !== space.n) cannot('a pattern or unknown colour space');
        // An unchanged `sc` names its space again, as an earlier colour may have been rewritten in another.
        setColour([...sc.nums.subarray(0, space!.n)], stroke, `/${space!.name} ${stroke ? 'CS' : 'cs'} ${original()}`);
        break;
      }
      case 'f':
      case 'F':
      case 'f*':
        paint(true, false);
        if (s.fillClear) replace(sc.opStart, sc.end, 'n');
        break;
      case 'S':
      case 's':
        paint(false, true);
        if (s.strokeClear) replace(sc.opStart, sc.end, 'n');
        break;
      case 'B':
      case 'B*':
      case 'b':
      case 'b*': {
        paint(true, true);
        if (!s.fillClear && !s.strokeClear) break;
        const close = op.startsWith('b') ? 'h ' : '';
        const rest = s.fillClear && s.strokeClear ? 'n' : s.fillClear ? `${close}S` : `${close}${op.endsWith('*') ? 'f*' : 'f'}`;
        replace(sc.opStart, sc.end, rest);
        break;
      }
      case 'Tr':
        s.tr = sc.numCount === 1 ? sc.nums[0]! : cannot('a malformed text mode');
        break;
      case 'Tf': {
        const font = dictIn(job, dictIn(job, res, 'Font'), decodeName(sc.name).decodeText());
        if (font && lookup(job, font.get(PDFName.of('Subtype'))) === PDFName.of('Type3')) cannot('a Type 3 font');
        break;
      }
      case 'Tj':
      case 'TJ':
      case "'":
      case '"': {
        const mode = s.tr & 3;
        const fills = mode === 0 || mode === 2;
        const strokes = mode === 1 || mode === 2;
        paint(fills, strokes);
        const f = fills && !s.fillClear;
        const t = strokes && !s.strokeClear;
        const next = (f && t ? 2 : f ? 0 : t ? 1 : 3) + (s.tr & 4);
        if (next !== s.tr) replace(sc.start, sc.end, `${next} Tr ${original()} ${s.tr} Tr`);
        break;
      }
      case 'sh':
        cannot('a shading');
        break;
      case 'BI': {
        const head = latin1(data.subarray(sc.opStart, Math.min(sc.end, sc.opStart + 200))).split(/\sID\s/)[0]!;
        if (!/\/(IM|ImageMask)\s+true/.test(head)) cannot('an inline picture');
        paint(true, false);
        if (s.fillClear) replace(sc.opStart, sc.end, '');
        break;
      }
      case 'Do': {
        const xo = dictIn(job, res, 'XObject')?.get(decodeName(sc.name));
        const stream = lookup(job, xo);
        if (!(xo instanceof PDFRef) || !(stream instanceof PDFRawStream)) cannot('a missing XObject');
        const subtype = lookup(job, (stream as PDFRawStream).dict.get(PDFName.of('Subtype')));
        let ref: PDFRef;
        if (subtype === PDFName.of('Form')) ref = await form(job, xo as PDFRef, stream as PDFRawStream, res, s, depth);
        else if (subtype === PDFName.of('Image')) {
          const dict = (stream as PDFRawStream).dict;
          if (lookup(job, dict.get(PDFName.of('ImageMask')))?.toString() === 'true') {
            paint(true, false);
            if (s.fillClear) {
              replace(sc.start, sc.end, '');
              break;
            }
            ref = xo as PDFRef;
          } else {
            ref = await image(job, xo as PDFRef, stream as PDFRawStream);
            job.painted = true;
          }
        } else ref = cannot('an unknown XObject');
        let name = names.get(ref);
        if (!name) {
          name = `RC${names.size}`;
          names.set(ref, name);
          xobjects.set(name, ref);
        }
        replace(sc.start, sc.end, `/${name} Do`);
        break;
      }
    }
  }
  out.push(latin1(data.subarray(copied)));
  return { bytes: latin1Bytes(out.join('')), xobjects };
}

/** A form rewritten for the state it is drawn in, as a new object. */
async function form(job: Job, ref: PDFRef, stream: PDFRawStream, parent: PDFDict | undefined, state: State, depth: number): Promise<PDFRef> {
  // A space named in the parent's resources may not be in the form's.
  const inherit = (space: Space): Space => (space && space.name.startsWith('Device') ? space : null);
  const inner: State = { ...state, fill: inherit(state.fill), stroke: inherit(state.stroke) };
  const key = `${ref.tag} ${JSON.stringify(inner)} ${job.painted}`;
  const known = job.done.get(key);
  if (known) return known;
  const own = dictIn(job, stream.dict, 'Resources') ?? parent;
  const result = await rewrite(job, decodePdfStream(stream), own, inner, depth + 1);
  const next = job.ctx.flateStream(result.bytes);
  for (const [k, v] of stream.dict.entries()) if (!['/Filter', '/DecodeParms', '/Length', '/Resources'].includes(k.toString())) next.dict.set(k, v);
  next.dict.set(PDFName.of('Resources'), resources(job, own, result.xobjects));
  const out = job.ctx.register(next);
  job.done.set(key, out);
  return out;
}

/** A copy of `res` whose XObjects are the rewritten ones. */
function resources(job: Job, res: PDFDict | undefined, xobjects: Map<string, PDFRef>): PDFDict {
  const out = res ? res.clone(job.ctx) : job.ctx.obj({});
  const x = job.ctx.obj({});
  for (const [name, ref] of xobjects) x.set(PDFName.of(name), ref);
  out.set(PDFName.of('XObject'), x);
  return out;
}

/** Undoes the row prediction of a Flate or LZW picture (PDF 32000 7.4.4.4), which pdf-lib leaves. */
function unpredict(data: Uint8Array, predictor: number, n: number, width: number, height: number): Uint8Array {
  if (predictor === 1) return data;
  const row = width * n;
  const out = new Uint8Array(row * height);
  if (predictor === 2) {
    out.set(data.subarray(0, out.length));
    for (let i = 0; i < out.length; i++) if (i % row >= n) out[i] = out[i]! + out[i - n]!;
    return out;
  }
  for (let y = 0; y < height; y++) {
    const tag = data[y * (row + 1)];
    for (let x = 0; x < row; x++) {
      const a = x >= n ? out[y * row + x - n]! : 0;
      const b = y ? out[(y - 1) * row + x]! : 0;
      const c = y && x >= n ? out[(y - 1) * row + x - n]! : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      const add = tag === 1 ? a : tag === 2 ? b : tag === 3 ? (a + b) >> 1 : tag === 4 ? paeth : 0;
      out[y * row + x] = (data[y * (row + 1) + 1 + x] ?? 0) + add;
    }
  }
  return out;
}

/** An 8-bit picture stream's samples, `n` to a pixel. */
function samples(job: Job, stream: PDFRawStream, n: number, width: number, height: number): Uint8Array {
  if (numberIn(job, stream.dict, 'BitsPerComponent') !== 8) cannot('a picture that is not 8-bit');
  const parms = lookup(job, stream.dict.get(PDFName.of('DecodeParms')));
  if (parms && !(parms instanceof PDFDict)) cannot('a picture with chained filters');
  const predictor = parms instanceof PDFDict ? (numberIn(job, parms, 'Predictor') ?? 1) : 1;
  const out = unpredict(decodePdfStream(stream), predictor, n, width, height);
  if (out.length < width * height * n) cannot('a picture cut short');
  return out;
}

/** The picture's pixels changed, as a new object; the original when nothing changes. */
async function image(job: Job, ref: PDFRef, stream: PDFRawStream): Promise<PDFRef> {
  const known = job.done.get(ref.tag);
  if (known) return known;
  const { dict } = stream;
  if (dict.has(PDFName.of('Mask')) || dict.has(PDFName.of('Decode'))) cannot('a masked or remapped picture');
  const width = numberIn(job, dict, 'Width') ?? 0;
  const height = numberIn(job, dict, 'Height') ?? 0;
  if (!(width > 0 && height > 0) || width * height > MAX_IMAGE_PIXELS) cannot('a picture too large to change');

  let space = lookup(job, dict.get(PDFName.of('ColorSpace')));
  let palette: Uint8Array | null = null;
  if (space instanceof PDFArray && lookup(job, space.get(0)) === PDFName.of('Indexed')) {
    const table = lookup(job, space.get(3));
    palette = table instanceof PDFRawStream ? decodePdfStream(table) : table && 'asBytes' in table ? (table as { asBytes(): Uint8Array }).asBytes() : cannot('a picture palette');
    space = lookup(job, space.get(1));
  }
  const n = components(job, space);
  if (n !== 1 && n !== 3) cannot('a picture in this colour space');

  const filter = lookup(job, dict.get(PDFName.of('Filter')));
  const filters = filter instanceof PDFArray ? filter.asArray().map((f) => f.toString()) : filter ? [filter.toString()] : [];
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  if (filters.includes('/DCTDecode')) {
    if (filters.length !== 1 || palette || !job.options.decodeJpeg) cannot('a JPEG picture');
    rgba.set(await job.options.decodeJpeg!(stream.contents, width, height));
  } else {
    const per = palette ? 1 : n!;
    const data = samples(job, stream, per, width, height);
    for (let i = 0; i < width * height; i++) {
      const source = palette ?? data;
      const at = palette ? data[i]! * n! : i * n!;
      for (let c = 0; c < 3; c++) rgba[i * 4 + c] = source[at + (n === 1 ? 0 : c)] ?? 0;
    }
  }
  const mask = lookup(job, dict.get(PDFName.of('SMask')));
  if (mask !== undefined) {
    if (!(mask instanceof PDFRawStream) || mask.dict.has(PDFName.of('Matte')) || numberIn(job, mask.dict, 'Width') !== width || numberIn(job, mask.dict, 'Height') !== height) cannot('a picture mask');
    const alpha = samples(job, mask as PDFRawStream, 1, width, height);
    for (let i = 0; i < width * height; i++) rgba[i * 4 + 3] = alpha[i]!;
  }

  const before = rgba.slice();
  job.options.change(rgba);
  if (rgba.every((v, i) => v === before[i])) {
    job.done.set(ref.tag, ref);
    return ref;
  }
  const rgb = new Uint8Array(width * height * 3);
  const alpha = new Uint8Array(width * height);
  let clear = false;
  for (let i = 0; i < width * height; i++) {
    rgb.set(rgba.subarray(i * 4, i * 4 + 3), i * 3);
    alpha[i] = rgba[i * 4 + 3]!;
    if (alpha[i]! < 255) clear = true;
  }
  const base = { Type: 'XObject', Subtype: 'Image', Width: width, Height: height, BitsPerComponent: 8 };
  const next = job.ctx.flateStream(rgb, { ...base, ColorSpace: 'DeviceRGB' });
  if (clear) next.dict.set(PDFName.of('SMask'), job.ctx.register(job.ctx.flateStream(alpha, { ...base, ColorSpace: 'DeviceGray' })));
  const out = job.ctx.register(next);
  job.done.set(ref.tag, out);
  return out;
}

/** The one-page PDF with its colours changed. Throws `CannotRecolour` when part of it cannot be. */
export async function recolourVectorPdf(pdf: Uint8Array, options: VectorRecolourOptions): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  const ctx = doc.context;
  const page = doc.getPage(0);
  const job: Job = { doc, ctx, options, painted: false, done: new Map() };

  const contents = lookup(job, page.node.get(PDFName.of('Contents')));
  const streams = contents instanceof PDFArray ? contents.asArray().map((s) => lookup(job, s)) : contents ? [contents] : [];
  const parts = streams.map((s) => (s instanceof PDFRawStream ? latin1(decodePdfStream(s)) : cannot('unreadable page content')));
  const res = page.node.Resources();

  // Lines drawn without naming a colour are black, and change with black.
  const black = mapColour([0, 0, 0], options.change);
  const state: State = { fill: GRAY, stroke: GRAY, fillClear: !black, strokeClear: !black, fillPaper: false, tr: 0 };
  const result = await rewrite(job, latin1Bytes(parts.join('\n')), res, state, 0);

  let head = '';
  if (options.background) {
    const n = parseInt(options.background.slice(1), 16);
    const box = page.getCropBox();
    head += `q ${setRgb([(n >> 16) & 255, (n >> 8) & 255, n & 255], false)} ${[box.x, box.y, box.width, box.height].map(fmt).join(' ')} re f Q\n`;
  }
  if (black && (black[0] || black[1] || black[2])) head += `${setRgb(black, false)} ${setRgb(black, true)}\n`;
  const body = latin1Bytes(head + latin1(result.bytes));
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(body)));
  page.node.set(PDFName.of('Resources'), resources(job, res, result.xobjects));

  // Copied to a new file, so what the old colours were drawn with is left behind.
  const out = await PDFDocument.create({ updateMetadata: false });
  const [copy] = await out.copyPages(doc, [0]);
  out.addPage(copy!);
  return out.save({ useObjectStreams: false });
}
