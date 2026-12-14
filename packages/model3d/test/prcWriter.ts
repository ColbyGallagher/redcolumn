/**
 * Writes small PRC files from the ISO 14739-1 definitions, for the reader's tests and the
 * committed fixtures (make-3d-fixtures.ts): one file structure with its globals (colours,
 * materials, styles, coordinate systems), tree (part definitions and product occurrences),
 * tessellation (PRC_TYPE_TESS_3D with triangles, fans and strips) and empty geometry sections,
 * and the model file naming the root occurrence. Every section goes through the PRC bit stream
 * writer and zlib, as other PRC writers do.
 */
import { deflateSync } from 'node:zlib';
import { PrcBitWriter } from '../src/prcBits.ts';
import { FACETESS, PRC, TRANSFORM } from '../src/prc.ts';
import type { Matrix4 } from '../src/mesh.ts';
import { writeCompressedTess, type CompressedMesh } from './prcCompressedWriter.ts';
import { writeExactGeometry, type WBody } from './prcBrepWriter.ts';

export type FaceKind = 'triangles' | 'fans' | 'strips' | 'oneNormalTriangles' | 'oneNormalFans' | 'oneNormalStrips';

/** One kind of triangle data in a face: the vertex numbers of each triangle (three) or fan or strip. */
export interface WriteRun {
  kind: FaceKind;
  items: number[][];
  /** Fans and strips with one normal: mark each with the "single normal" flag. */
  single?: boolean;
}

export interface WriteFace {
  runs: WriteRun[];
  /** Style of the whole face (one), or one per triangle, fan or strip. */
  styles?: number[];
  /** One texture coordinate index at each corner (the "textured" variants of each kind). */
  textured?: boolean;
  /** Vertex numbers of a wire loop around the face (read, not drawn). */
  wire?: number[];
  /** One RGB colour (0..255) for every vertex the face stores. */
  vertexColor?: [number, number, number];
}

export interface WriteTess {
  /** x, y, z per vertex. */
  coordinates: number[];
  faces: WriteFace[];
  /** Store a normal (0, 0, 1) at each corner, or ask the reader to calculate them (the default). */
  normals?: boolean;
}

export interface WriteItem {
  /** `poly`: a PolyBrepModel; `brep`: a BrepModel with exact geometry (and the tessellation if given); `wire`: a PolyWire. */
  kind: 'poly' | 'brep' | 'wire' | 'set';
  name?: string;
  tess?: number;
  style?: number;
  /** Index of a coordinate system in the globals. */
  localCs?: number;
  /** Children of a set. */
  items?: WriteItem[];
  /** A B-rep's body in the exact geometry (context, body), from 0. */
  exact?: [number, number];
}

export interface WritePart {
  name: string;
  items: WriteItem[];
  style?: number;
}

export interface CartesianPlacement {
  translate?: [number, number, number];
  /** X and Y axes (Z is X x Y, or its opposite with `mirror`). */
  axes?: [[number, number, number], [number, number, number]];
  mirror?: boolean;
  scale?: number;
}

export interface WriteOccurrence {
  name: string;
  part?: number;
  prototype?: number;
  sons?: number[];
  /** A Cartesian transformation, or 16 numbers (column order) for a general one. */
  location?: CartesianPlacement | Matrix4;
  style?: number;
  /** Graphics behaviour bits (1 = shown). */
  behaviour?: number;
}

export interface WriteStyle {
  /** Index of a colour, or of a material when `material` is set. */
  color?: number;
  material?: number;
  /** 0 (clear) .. 255 (opaque). */
  transparency?: number;
}

export interface WriteOptions {
  colors?: [number, number, number][];
  materials?: { diffuse: number; alpha: number }[];
  styles?: WriteStyle[];
  coordinateSystems?: CartesianPlacement[];
  /** Regular tessellations, or highly compressed ones. */
  tessellations: (WriteTess | { compressed: CompressedMesh })[];
  parts: WritePart[];
  occurrences: WriteOccurrence[];
  root: number;
  /** Millimetres per unit. */
  unitInMm?: number;
  /** Version written in the headers (tessellation fields depend on it). */
  version?: number;
  /** Give the globals an attribute, to exercise attribute reading. */
  attributes?: boolean;
  /** Exact geometry: topological contexts of B-rep bodies. */
  exact?: WBody[][];
}

const FILE_ID = [0x33595341, 0x5052430a, 1, 0xa5a55a5a];
const APP_ID = [0, 0, 0, 0];

/** A bit writer that keeps the "current" name and graphics, as the format compresses them. */
class Out extends PrcBitWriter {
  currentName = '';
  currentGraphics = { layer: -1, style: -1, behaviour: 1 };
  name(n: string) {
    if (n === this.currentName) return this.bit(1);
    this.currentName = n;
    return this.bit(0).string(n);
  }
  /** ContentPRCBase with no attributes (or one, to exercise attribute reading). */
  base(n: string, attribute = false) {
    if (attribute) {
      this.uint(1).uint(PRC.MISC_Attribute).bit(0).string('Note').uint(2);
      this.bit(0).string('Text').uint(4).string('written by the test writer');
      this.bit(1).uint(7).uint(2).double(2.5);
    } else this.uint(0);
    return this.name(n);
  }
  refBase(n: string) {
    return this.base(n).uint(0).uint(0).uint(0);
  }
  graphics(style = -1, behaviour = 1) {
    const g = { layer: -1, style, behaviour };
    if (g.layer === this.currentGraphics.layer && g.style === this.currentGraphics.style && g.behaviour === this.currentGraphics.behaviour) return this.bit(1);
    this.currentGraphics = g;
    return this.bit(0).uint(g.layer + 1).uint(g.style + 1).short(g.behaviour);
  }
  vec(v: number[]) {
    for (const x of v) this.double(x);
    return this;
  }
}

function cartesian(w: Out, p: CartesianPlacement) {
  let behaviour = 0;
  if (p.translate) behaviour |= TRANSFORM.translate;
  if (p.axes) behaviour |= TRANSFORM.rotate;
  if (p.mirror) behaviour |= TRANSFORM.mirror;
  if (p.scale !== undefined) behaviour |= TRANSFORM.scale;
  w.uint(PRC.MISC_CartesianTransformation).char(behaviour);
  if (p.translate) w.vec(p.translate);
  if (p.axes) w.vec(p.axes[0]).vec(p.axes[1]);
  if (p.scale !== undefined) w.double(p.scale);
}

function placement(w: Out, location: CartesianPlacement | Matrix4) {
  if (Array.isArray(location)) {
    w.uint(PRC.MISC_GeneralTransformation);
    for (const v of location) w.double(v);
  } else cartesian(w, location);
}

const zlib = (w: PrcBitWriter) => new Uint8Array(deflateSync(w.finish()));

function globals(opts: WriteOptions): Uint8Array {
  const w = new Out();
  w.uint(0); // no schema
  w.uint(PRC.ASM_FileStructureGlobals).base('', opts.attributes);
  w.uint(0); // referenced file structures
  w.double(0).double(40).string('');
  w.uint(0); // fonts
  const colors = opts.colors ?? [];
  w.uint(colors.length);
  for (const c of colors) w.vec(c);
  w.uint(0).uint(0); // pictures, textures
  const materials = opts.materials ?? [];
  w.uint(materials.length);
  for (const m of materials) {
    // Colour indices step by three: they point into the flat array of colour components.
    w.uint(PRC.GRAPH_Material).refBase('').uint(m.diffuse * 3 + 1).uint(m.diffuse * 3 + 1).uint(0).uint(0);
    w.double(0).double(1).double(m.alpha).double(1).double(1);
  }
  w.uint(0); // line patterns
  const styles = opts.styles ?? [];
  w.uint(styles.length);
  for (const s of styles) {
    w.uint(PRC.GRAPH_Style).refBase('').double(0.1).bit(0).uint(0);
    if (s.material !== undefined) w.bit(1).uint(s.material + 1);
    else w.bit(0).uint((s.color ?? 0) * 3 + 1);
    if (s.transparency !== undefined) w.bit(1).char(s.transparency);
    else w.bit(0);
    w.bit(0).bit(0).bit(0);
  }
  w.uint(0); // fill patterns
  const systems = opts.coordinateSystems ?? [];
  w.uint(systems.length);
  for (const cs of systems) {
    w.uint(PRC.RI_CoordinateSystem).refBase('').graphics().uint(0).uint(0);
    cartesian(w, cs);
    w.userData();
  }
  w.userData();
  return zlib(w);
}

function item(w: Out, it: WriteItem) {
  const type = it.kind === 'poly' ? PRC.RI_PolyBrepModel : it.kind === 'brep' ? PRC.RI_BrepModel : it.kind === 'wire' ? PRC.RI_PolyWire : PRC.RI_Set;
  w.uint(type).refBase(it.name ?? '').graphics(it.style ?? -1);
  w.uint((it.localCs ?? -1) + 1).uint((it.tess ?? -1) + 1);
  if (it.kind === 'brep') w.bit(1).uint((it.exact?.[0] ?? 0) + 1).uint((it.exact?.[1] ?? 0) + 1).bit(1); // exact geometry, closed
  else if (it.kind === 'poly') w.bit(1); // closed
  else if (it.kind === 'set') {
    w.uint(it.items?.length ?? 0);
    for (const child of it.items ?? []) item(w, child);
  }
  w.userData();
}

const emptyMarkups = (w: Out) => w.uint(0).uint(0).uint(0).uint(0);

function tree(opts: WriteOptions): Uint8Array {
  const w = new Out();
  w.uint(PRC.ASM_FileStructureTree).base('');
  w.uint(opts.parts.length);
  for (const part of opts.parts) {
    w.uint(PRC.ASM_PartDefinition).refBase(part.name).graphics(part.style ?? -1);
    w.vec([0, 0, 0]).vec([0, 0, 0]); // bounding box (not used by the reader)
    w.uint(part.items.length);
    for (const it of part.items) item(w, it);
    emptyMarkups(w);
    w.uint(0); // views
    w.userData();
  }
  w.uint(opts.occurrences.length);
  for (const o of opts.occurrences) {
    w.uint(PRC.ASM_ProductOccurrence).refBase(o.name).graphics(o.style ?? -1, o.behaviour ?? 1);
    w.uint((o.part ?? -1) + 1);
    w.uint((o.prototype ?? -1) + 1);
    if (o.prototype !== undefined) w.bit(1); // in this file structure
    w.uint(0); // external data
    w.uint(o.sons?.length ?? 0);
    for (const s of o.sons ?? []) w.uint(s);
    w.char(0); // product behaviour
    w.bit(1).double(opts.unitInMm ?? 1); // unit
    w.char(0).int(0); // information flags, load status
    if (o.location) {
      w.bit(1);
      placement(w, o.location);
    } else w.bit(0);
    w.uint(0); // references
    emptyMarkups(w);
    w.uint(0).bit(0).uint(0).uint(0); // views, entity filter, display filters, scene parameters
    w.userData();
  }
  w.uint(PRC.ASM_FileStructure).base('').uint(1000).uint(opts.root + 1);
  w.userData();
  return zlib(w);
}

const KIND_BITS: Record<FaceKind, number> = {
  triangles: FACETESS.triangle,
  fans: FACETESS.fan,
  strips: FACETESS.strip,
  oneNormalTriangles: FACETESS.triangleOneNormal,
  oneNormalFans: FACETESS.fanOneNormal,
  oneNormalStrips: FACETESS.stripOneNormal,
};

function tessellation(opts: WriteOptions, version: number): Uint8Array {
  const w = new Out();
  w.uint(PRC.ASM_FileStructureTessellation).base('');
  w.uint(opts.tessellations.length);
  for (const t of opts.tessellations) {
    if ('compressed' in t) {
      w.uint(PRC.TESS_3D_Compressed);
      writeCompressedTess(w, t.compressed);
      continue;
    }
    const normals = t.normals ?? false;
    const indices: number[] = [];
    const wire: number[] = [];
    const faces: { flags: number; start: number; sizes: number[]; styles: number[]; textured: boolean; wireStart: number; wireSizes: number[]; colors: number }[] = [];
    for (const face of t.faces) {
      const start = indices.length;
      const tex = face.textured ? 1 : 0;
      const sizes: number[] = [];
      let flags = 0;
      let colors = 0;
      const runs = [...face.runs].sort((a, b) => KIND_BITS[a.kind] - KIND_BITS[b.kind]);
      // A corner: [normal] [texture] point, every index a multiple of 3 (or 2 for textures).
      const corner = (v: number, withNormal: boolean) => {
        if (withNormal && normals) indices.push(0);
        if (tex) indices.push(0);
        indices.push(v * 3);
      };
      for (const run of runs) {
        flags |= KIND_BITS[run.kind] << (tex ? FACETESS.textured : 0);
        if (run.kind === 'triangles' || run.kind === 'oneNormalTriangles') {
          sizes.push(run.items.length);
          for (const tri of run.items) {
            if (run.kind === 'oneNormalTriangles' && normals) indices.push(0);
            for (const v of tri) corner(v, run.kind === 'triangles');
            colors += 3;
          }
          continue;
        }
        sizes.push(run.items.length);
        const oneNormal = run.kind.startsWith('oneNormal');
        for (const strip of run.items) {
          const single = oneNormal && !!run.single;
          sizes.push(strip.length | (single ? FACETESS.normalSingle : 0));
          if (single && normals) indices.push(0);
          for (const v of strip) corner(v, !single);
          colors += strip.length;
        }
      }
      const wireStart = wire.length;
      if (face.wire) wire.push(...face.wire.map((v) => v * 3));
      faces.push({ flags, start, sizes, styles: face.styles ?? [], textured: !!face.textured, wireStart, wireSizes: face.wire ? [face.wire.length | 0x8000] : [], colors });
    }
    w.uint(PRC.TESS_3D).bit(0).uint(t.coordinates.length);
    for (const v of t.coordinates) w.double(v);
    w.bit(1); // has faces
    if (version >= 7039) w.bit(0); // has loops
    if (version >= 7047) {
      w.bit(!normals);
      if (!normals) w.char(0).double(30);
    }
    w.uint(normals ? 3 : 0);
    if (normals) w.vec([0, 0, 1]);
    w.uint(wire.length);
    for (const v of wire) w.uint(v);
    w.uint(indices.length);
    for (const v of indices) w.uint(v);
    w.uint(faces.length);
    t.faces.forEach((face, i) => {
      const f = faces[i]!;
      w.uint(PRC.TESS_Face).uint(f.styles.length);
      for (const s of f.styles) w.uint(s + 1);
      w.uint(f.wireStart).uint(f.wireSizes.length);
      for (const s of f.wireSizes) w.uint(s);
      w.uint(f.flags).uint(f.start).uint(f.sizes.length);
      for (const s of f.sizes) w.uint(s);
      w.uint(f.textured ? 1 : 0);
      if (face.vertexColor) {
        w.bit(1).bit(0).bit(0); // RGB, not "optimised"
        for (let k = 0; k < f.colors; k++) {
          if (k > 0) w.bit(1); // same as the one before
          else for (const c of face.vertexColor) w.char(c);
        }
      } else w.bit(0);
      if (f.styles.length) w.uint(1); // behaviour
    });
    w.uint(0); // texture coordinates
  }
  w.userData();
  return zlib(w);
}

function geometry(contexts: WBody[][]): Uint8Array {
  const w = new Out();
  w.uint(306).base('');
  writeExactGeometry(w, contexts);
  w.userData();
  return zlib(w);
}

function emptySection(type: number): Uint8Array {
  const w = new Out();
  w.uint(type).base('').uint(0).userData();
  return zlib(w);
}

function modelFile(opts: WriteOptions): Uint8Array {
  const w = new Out();
  w.uint(0); // no schema
  w.uint(PRC.ASM_ModelFile).base('PRC file');
  w.bit(1).double(opts.unitInMm ?? 1);
  w.uint(1);
  for (const v of FILE_ID) w.uint(v);
  w.uint(opts.root + 1).bit(1);
  w.uint(0); // file structure index in the model file
  w.userData();
  return zlib(w);
}

function u32s(values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setUint32(i * 4, v >>> 0, true));
  return out;
}

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const PRC_MAGIC = new Uint8Array([0x50, 0x52, 0x43]);

export function writePrc(opts: WriteOptions): Uint8Array {
  const version = opts.version ?? 8137;
  const fsHeader = concat([PRC_MAGIC, u32s([version, version, ...FILE_ID, ...APP_ID, 0])]);
  const sections = [fsHeader, globals(opts), tree(opts), tessellation(opts, version), opts.exact ? geometry(opts.exact) : emptySection(306), emptySection(307)];
  const model = modelFile(opts);
  // File header: magic, versions, ids, one file structure (id, reserved, 6 offsets), model file offset, end, 0 files.
  const headerSize = 3 + 4 * (2 + 4 + 4 + 1) + 4 * (4 + 1 + 1 + 6) + 4 * 3;
  const offsets: number[] = [];
  let at = headerSize;
  for (const s of sections) {
    offsets.push(at);
    at += s.length;
  }
  const modelAt = at;
  const end = modelAt + model.length;
  const header = concat([PRC_MAGIC, u32s([version, version, ...FILE_ID, ...APP_ID, 1, ...FILE_ID, 0, 6, ...offsets, modelAt, end, 0])]);
  if (header.length !== headerSize) throw new Error('PRC writer: header size');
  return concat([header, ...sections, model]);
}

/** The unit cube's corners: vertex i has x = bit 0, y = bit 1, z = bit 2 of i. */
export const CUBE_COORDINATES = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) => [i & 1, (i >> 1) & 1, (i >> 2) & 1]);

/**
 * The unit cube's six sides, wound outwards, written three ways: bottom and top as two triangles
 * each, front and back as fans of four, left and right as strips of four.
 */
export const CUBE_FACES: WriteFace[] = [
  { runs: [{ kind: 'triangles', items: [[0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6]] }], wire: [0, 1, 3, 2] },
  { runs: [{ kind: 'fans', items: [[0, 1, 5, 4], [2, 6, 7, 3]] }] },
  { runs: [{ kind: 'strips', items: [[0, 4, 2, 6], [1, 3, 5, 7]] }] },
];

/** The triangles CUBE_FACES describe, as the reader should give them (fans from their first vertex, strips alternating). */
export const CUBE_TRIANGLES = [
  [0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6],
  [0, 1, 5], [0, 5, 4], [2, 6, 7], [2, 7, 3],
  [0, 4, 2], [2, 4, 6], [1, 3, 5], [5, 3, 7],
];
