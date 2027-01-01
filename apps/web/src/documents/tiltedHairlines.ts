import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, type PDFContext } from 'pdf-lib';
import { Scanner } from './renderCopy/content';
import { decode } from './renderCopy/renderCopy';

/**
 * Whether a PDF has very thin lines drawn turned. Windows' PDF renderer, which prints straight to
 * a printer, gives a line at least one device pixel only while the drawing is not turned; turned
 * by as little as 0.01°, it is drawn at its true width, so hairlines fade or vanish (issue #1005:
 * a stitched page with turned sheets, shrunk to fit the paper).
 */

/** A pixel at 600 dpi, in points: thinner than this, a turned line may not show. */
const THINNEST = 0.12;
/** How far off square a transform may be, relative to its size, and still count as not turned. */
const SQUARE = 1e-6;
/** Forms nested deeper than this are not followed. */
const DEPTH = 12;

const N = (s: string) => PDFName.of(s);
const STROKES = new Set(['S', 's', 'B', 'B*', 'b', 'b*']);

type Matrix = [number, number, number, number];
interface State {
  /** The linear part of the transformation: translation does not turn or scale a line. */
  m: Matrix;
  width: number;
}

const compose = ([a, b, c, d]: ArrayLike<number> & Iterable<number>, [A, B, C, D]: Matrix): Matrix => [a! * A + b! * C, a! * B + b! * D, c! * A + d! * C, c! * B + d! * D];

function faint({ m: [a, b, c, d], width }: State): boolean {
  const size = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
  const off = SQUARE * size;
  const square = (Math.abs(b) <= off && Math.abs(c) <= off) || (Math.abs(a) <= off && Math.abs(d) <= off);
  return !square && width * Math.sqrt(Math.abs(a * d - b * c)) < THINNEST;
}

interface Walk {
  context: PDFContext;
  /** Forms already found clean, by the state they were placed in. */
  clean: Set<string>;
  decoded: Map<PDFRef, Uint8Array>;
}

async function scan(walk: Walk, content: Uint8Array, resources: PDFDict | undefined, from: State, depth: number): Promise<boolean> {
  const sc = new Scanner(content);
  let state = from;
  const stack: State[] = [];
  const xobjects = resources?.lookupMaybe(N('XObject'), PDFDict);
  const states = resources?.lookupMaybe(N('ExtGState'), PDFDict);
  while (sc.next()) {
    const op = sc.op;
    if (op === 'q') stack.push(state);
    else if (op === 'Q') state = stack.pop() ?? from;
    else if (op === 'cm' && sc.numCount === 6) state = { ...state, m: compose(sc.nums.slice(0, 4), state.m) };
    else if (op === 'w' && sc.numCount === 1) state = { ...state, width: sc.nums[0]! };
    else if (op === 'gs') {
      const lw = states?.lookupMaybe(N(sc.name), PDFDict)?.lookup(N('LW'));
      if (lw instanceof PDFNumber) state = { ...state, width: lw.asNumber() };
    } else if (STROKES.has(op)) {
      if (faint(state)) return true;
    } else if (op === 'Do' && depth < DEPTH) {
      const ref = xobjects?.get(N(sc.name));
      if (!(ref instanceof PDFRef)) continue;
      const form = walk.context.lookup(ref);
      if (!(form instanceof PDFRawStream) || form.dict.lookup(N('Subtype')) !== N('Form')) continue;
      const matrix = form.dict.lookupMaybe(N('Matrix'), PDFArray);
      const m = matrix ? compose([0, 1, 2, 3].map((i) => matrix.lookup(i, PDFNumber).asNumber()), state.m) : state.m;
      const key = `${ref.tag} ${m.join(' ')} ${state.width}`;
      if (walk.clean.has(key)) continue;
      let data = walk.decoded.get(ref);
      if (!data) walk.decoded.set(ref, (data = await decode(form)));
      if (await scan(walk, data, form.dict.lookupMaybe(N('Resources'), PDFDict) ?? resources, { m, width: state.width }, depth + 1)) return true;
      walk.clean.add(key);
    }
  }
  return false;
}

export async function hasTiltedHairlines(bytes: Uint8Array): Promise<boolean> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const walk: Walk = { context: doc.context, clean: new Set(), decoded: new Map() };
  for (const page of doc.getPages()) {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray().map((r) => doc.context.lookup(r)) : [contents];
    const parts: Uint8Array[] = [];
    for (const s of streams) if (s instanceof PDFRawStream) parts.push(await decode(s));
    // Read as one: operands can be split from their operator across streams.
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length + 1, 0)).fill(10);
    let at = 0;
    for (const p of parts) {
      all.set(p, at);
      at += p.length + 1;
    }
    if (await scan(walk, all, page.node.Resources(), { m: [1, 0, 0, 1], width: 1 }, 0)) return true;
  }
  return false;
}
