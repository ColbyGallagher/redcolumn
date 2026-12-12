import { PdfName, PdfRefNum, nums, userToPage, type PageMatrix, type PdfDictValue, type PdfExtras, type PdfValue } from './bluebeam';
import { importAnnotations, importableFromDict } from './import';
import type { Markup } from './model';
import { pdfColor, type PdfDict, type PdfValue as ToolValue } from './toolchest';

/**
 * A Revu tool and its group's parts read the way the same annotations are read from a PDF
 * (`importAnnotations`), so a tool comes in with everything a markup would: its layer, blend,
 * curves, line style, measurement and the rest. A .btx differs from a PDF in a few ways, smoothed
 * over here: a layer is named in /OC rather than referenced, a measurement's /Measure points at
 * one of the tool's <Resources> (BBObjPtr_...), and an arc has its own class and no /IT.
 */

/** One part of a tool: the tool itself or one of its <Child> items. */
export interface ToolPart {
  /** The annotation class, e.g. Bluebeam.PDF.Annotations.AnnotationArc. */
  revuType: string;
  dict: PdfDict;
  /**
   * Revu's <X>/<Y> for the part: its /Rect's lower-left corner sits at (-x, -y) in a frame the
   * tool and all its parts share, in points (y up).
   */
  x: number;
  y: number;
}

/** Where a part's /Rect sits in its group's frame (points, y up). */
interface Frame {
  x0: number;
  y0: number;
  rx: number;
  ry: number;
  h: number;
}

const rectOf = (d: PdfDictValue): number[] | null => {
  const r = nums(d.Rect);
  return r.length === 4 ? r : null;
};

/**
 * Maps from the parts' frames to page space (y down), the group's top left at 0, 0: the same
 * placement `groupTemplate` gives. Null when a part has no /Rect.
 */
export function partMatrices(parts: readonly ToolPart[]): PageMatrix[] | null {
  const frames: Frame[] = [];
  for (const p of parts) {
    const r = rectOf(p.dict as PdfDictValue);
    if (!r) return null;
    frames.push({ x0: -p.x, y0: -p.y, rx: Math.min(r[0]!, r[2]!), ry: Math.min(r[1]!, r[3]!), h: Math.abs(r[3]! - r[1]!) });
  }
  const left = Math.min(...frames.map((f) => f.x0));
  const top = Math.max(...frames.map((f) => f.y0 + f.h));
  // A point (x, y) of the part's /Rect space lands at (f.x0 + x - f.rx - left, top - (f.y0 + y - f.ry)).
  // The page matrix maps page space to user space: x = px + e, y = f - py.
  return frames.map((f) => [1, 0, 0, -1, left + f.rx - f.x0, top - f.y0 + f.ry] as PageMatrix);
}

/** Stand-in object numbers for a tool's layers. */
const LAYER_REFS = 1_000_000_000;

/** Keys whose BBObjPtr_ value is one of the tool's resources the importer reads as a dictionary. */
const RESOLVED = new Set(['Measure']);

interface ValueContext {
  resources: ReadonlyMap<string, PdfDict>;
  layers: Map<string, number>;
  /** Resources already converted, so many pointers to one cost no more than one. */
  resolved: Map<string, PdfValue>;
}

/** A tool chest value as the importer's: names as PdfName, layer names and measurement pointers resolved. */
function importValue(v: ToolValue, ctx: ValueContext, key: string | null, depth = 0): PdfValue {
  if (depth > 32) return null;
  if (Array.isArray(v)) return v.map((x) => importValue(x, ctx, null, depth + 1));
  if (v === null || typeof v !== 'object') return v;
  const keys = Object.keys(v);
  if (keys.length === 1 && typeof (v as { name?: unknown }).name === 'string') {
    const name = (v as { name: string }).name;
    const ptr = /^BBObjPtr_([A-Za-z0-9]+)$/.exec(name)?.[1];
    const target = ptr && key && RESOLVED.has(key) ? ctx.resources.get(ptr) : undefined;
    if (!target) return new PdfName(name);
    let found = ctx.resolved.get(ptr!);
    if (found === undefined) {
      // Pointers inside a resource are not followed: a resource that points back at itself would
      // otherwise grow without limit.
      found = importValue(target, { ...ctx, resources: new Map() }, null, depth + 1);
      ctx.resolved.set(ptr!, found);
    }
    return found;
  }
  const out: Record<string, PdfValue> = {};
  for (const k of keys) out[k] = importValue((v as PdfDict)[k]!, ctx, k, depth + 1);
  // A PDF references its layer's optional content group; a tool names the layer.
  if (key === null && depth === 0 && typeof out.OC === 'string' && out.OC.trim()) {
    const name = out.OC.trim();
    // Numbers no PDF object has, and not the importer's -1 for "no layer".
    if (!ctx.layers.has(name)) ctx.layers.set(name, LAYER_REFS + ctx.layers.size);
    out.OC = new PdfRefNum(ctx.layers.get(name)!);
  }
  return out;
}

/**
 * Each part's markups, as the PDF importer reads that annotation, placed in the group's frame;
 * an empty list for a part it has no markup for (a picture, a sound, ...). Null when a part has no
 * /Rect to place it by. Markups carry no id, page or link to a PDF annotation.
 */
export function importToolParts(parts: readonly ToolPart[], resources: ReadonlyMap<string, PdfDict>): Markup[][] | null {
  const matrices = partMatrices(parts);
  if (!matrices) return null;
  const ctx: ValueContext = { resources, layers: new Map(), resolved: new Map() };
  const raws = parts.map((p) => {
    const raw = importValue(p.dict, ctx, null) as Record<string, PdfValue>;
    // Revu's arc tool is a Circle of its own class; in a PDF it carries /IT /CircleArc.
    if (/annotationarc$/i.test(p.revuType) && !raw.IT) raw.IT = new PdfName('CircleArc');
    // A turned box's size before turning: in a PDF, its appearance's /BBox (read as /APBBox); a
    // tool, which has no appearance, keeps it in /TempBBox.
    if (!raw.APBBox && Array.isArray(raw.TempBBox)) raw.APBBox = raw.TempBBox;
    return raw as PdfDictValue;
  });
  const ocgNames = new Map([...ctx.layers].map(([name, ref]) => [ref, name]));
  return raws.map((raw, i) => {
    const matrix = matrices[i]!;
    const extras: PdfExtras = { pages: [{ matrix, width: 0, height: 0, annots: [raw], objectNumbers: [0], viewports: [], spaces: [] }], ocgNames, columns: [], images: new Map() };
    const { markups } = importAnnotations(0, [importableFromDict(0, raw, userToPage(matrix) as (x: number, y: number) => [number, number])], () => null, extras);
    // (+ 0 turns the flip's -0 into 0.)
    // A FreeText with /IC is a tool redcolumn wrote: its /C is the stroke and /IC the fill (an empty
    // /IC, none). A PDF's FreeText has no /IC, and its /C is the background, which the importer read.
    const ownText = (raw.Subtype as PdfName | undefined)?.name === 'FreeText' && Array.isArray(raw.IC);
    const textStyle = ownText ? { stroke: pdfColor(raw.C as ToolValue) ?? '#000000', fill: pdfColor(raw.IC as ToolValue) } : null;
    return markups.map(({ pdfAnnot: _link, id: _id, ...m }) => ({ ...m, ...(textStyle ? { style: { ...m.style, ...textStyle } } : {}), points: m.points.map(([x, y]) => [x + 0, y + 0] as [number, number]), id: '', pageIndex: 0, author: '', createdAt: i, modifiedAt: i }) as Markup);
  });
}
