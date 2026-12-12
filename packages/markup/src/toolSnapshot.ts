import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFNumber, PDFRawStream, type PDFObject, type PDFRef } from 'pdf-lib';
import type { VectorPicture } from './model';
import type { PdfDict, PdfValue } from './toolchest';
import { bytesToBase64 } from './vectorPicture';

/** A PDF object a tool stores in its resources: its dictionary and its stream bytes as stored. */
export interface StoredObject {
  dict: PdfDict;
  /** The stream exactly as stored (still encoded by its /Filter); empty for a plain dictionary. */
  encoded: Uint8Array;
}

/** The same limit as a Snapshot taken in the app: a larger picture is not kept as vector. */
export const MAX_TOOL_SNAPSHOT_BYTES = 8 * 1024 * 1024;

type Mtx = [number, number, number, number, number, number];

const isName = (v: PdfValue): v is { name: string } => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 1 && typeof (v as { name?: unknown }).name === 'string';
const nums = (v: PdfValue | undefined, n: number): number[] | null => {
  if (!Array.isArray(v) || v.length < n) return null;
  const out = v.slice(0, n).map((x) => (typeof x === 'number' && Number.isFinite(x) ? x : NaN));
  return out.every((x) => !Number.isNaN(x)) ? out : null;
};

/**
 * Where an appearance form lands in an annotation box `w` × `h` (PDF 32000-1, 12.5.5): its /BBox
 * through its /Matrix, then the matrix that fits that box to the annotation's. Null when the form
 * has no area.
 */
export function formPlacement(form: PdfDict, w: number, h: number): Mtx | null {
  const bbox = nums(form.BBox, 4);
  if (!bbox) return null;
  const m = (nums(form.Matrix, 6) ?? [1, 0, 0, 1, 0, 0]) as Mtx;
  const [x0, y0, x1, y1] = bbox as [number, number, number, number];
  const corners = [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ].map(([x, y]) => [m[0] * x! + m[2] * y! + m[4], m[1] * x! + m[3] * y! + m[5]] as const);
  const minX = Math.min(...corners.map((c) => c[0]));
  const maxX = Math.max(...corners.map((c) => c[0]));
  const minY = Math.min(...corners.map((c) => c[1]));
  const maxY = Math.max(...corners.map((c) => c[1]));
  if (!(maxX - minX > 0) || !(maxY - minY > 0) || !(w > 0) || !(h > 0)) return null;
  const sx = w / (maxX - minX);
  const sy = h / (maxY - minY);
  return [sx, 0, 0, sy, -minX * sx || 0, -minY * sy || 0];
}

/**
 * A tool's snapshot (an appearance form in its resources) as a vector Snapshot: a one-page PDF
 * `w` × `h` points with the form drawn on it as a viewer draws the annotation. Every object the form
 * reaches is copied as stored; `pointer` names an object by the tool's resource id. Null when the
 * form is missing, has no area, or the PDF would be larger than a Snapshot may be.
 */
export async function toolSnapshot(formId: string, objects: Map<string, StoredObject>, pointer: (v: PdfValue) => string | null, w: number, h: number): Promise<VectorPicture | null> {
  const form = objects.get(formId);
  if (!form) return null;
  const place = formPlacement(form.dict, w, h);
  if (!place) return null;
  try {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const ctx = doc.context;
    const refs = new Map<string, PDFRef>();
    const value = (v: PdfValue): PDFObject => {
      if (v === null) return PDFNull;
      if (typeof v === 'number') return PDFNumber.of(v);
      if (typeof v === 'boolean') return v ? PDFBool.True : PDFBool.False;
      if (typeof v === 'string') return PDFHexString.of([...v].map((c) => (c.charCodeAt(0) & 255).toString(16).padStart(2, '0')).join(''));
      if (Array.isArray(v)) {
        const a = PDFArray.withContext(ctx);
        for (const x of v) a.push(value(x));
        return a;
      }
      if (isName(v)) {
        const id = pointer(v);
        return id ? (object(id) ?? PDFNull) : PDFName.of(v.name);
      }
      return dict(v);
    };
    const dict = (d: PdfDict): PDFDict => {
      const out = PDFDict.withContext(ctx);
      for (const [k, x] of Object.entries(d)) out.set(PDFName.of(k), value(x));
      return out;
    };
    // Each resource once, registered before its contents so that cycles end.
    const object = (id: string): PDFRef | null => {
      const known = refs.get(id);
      if (known) return known;
      const stored = objects.get(id);
      if (!stored) return null;
      const ref = ctx.nextRef();
      refs.set(id, ref);
      const d = dict(stored.dict);
      // A stream keeps its bytes as stored (their /Filter still applies); a plain dictionary stays one.
      if (stored.dict.Length !== undefined || stored.encoded.length) {
        d.set(PDFName.of('Length'), PDFNumber.of(stored.encoded.length));
        ctx.assign(ref, PDFRawStream.of(d, stored.encoded));
      } else ctx.assign(ref, d);
      return ref;
    };
    const formRef = object(formId)!;
    const page = doc.addPage([w, h]);
    const name = page.node.newXObject('Fm', formRef);
    const fmt = (n: number) => String(Math.round(n * 1e6) / 1e6);
    page.node.addContentStream(ctx.register(ctx.stream(`q ${place.map(fmt).join(' ')} cm ${name.asString()} Do Q`)));
    const bytes = await doc.save({ useObjectStreams: false });
    if (bytes.byteLength > MAX_TOOL_SNAPSHOT_BYTES) return null;
    return { pdf: bytesToBase64(bytes), width: w, height: h };
  } catch {
    return null;
  }
}
