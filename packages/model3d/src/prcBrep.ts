/**
 * The exact geometry section of a PRC file (ISO 14739-1, PRC_TYPE_ASM_FileStructureGeometry):
 * topological contexts, each a list of bodies (B-rep data: connexes, shells, faces, loops,
 * coedges, edges, vertices) and the curves and surfaces they are made of. Read into a plain
 * model here; prcSurface.ts evaluates and tessellates it.
 *
 * Within a context every curve, surface and topological entity is stored once, where first
 * used; later uses give its identifier (ISO 14739-1 7.9.22). The standard does not say how
 * identifiers are given. They are taken here, as the open PRC readers nanoPRC and
 * Caly.Rendering.Scene3D take them, as the order in which the entities of each kind
 * (curves, surfaces, topology) were stored in the context, counting from 1, an entity being
 * numbered when its storing begins and a null pointer taking no number. Files that number them
 * otherwise read as missing entities, and their faces are counted as not drawn.
 *
 * The flag before each pointer is set when only the identifier follows. The draft standard's
 * table says the reverse, but files are written this way (Asymptote's PRC writer clears it before
 * the data) and read this way (prc-rs, nanoPRC).
 *
 * Bodies in the compressed B-rep form (PRC_TYPE_TOPO_BrepDataCompress) are not read: a context
 * that holds one stops there, and its bodies are counted as not drawn.
 */
import type { PrcBitReader } from './prcBits.ts';
import { IDENTITY, type Matrix4 } from './mesh.ts';

export const TOPO = {
  root: 0,
  context: 141,
  multipleVertex: 143,
  uniqueVertex: 144,
  wireEdge: 145,
  edge: 146,
  coEdge: 147,
  loop: 148,
  face: 149,
  shell: 150,
  connex: 151,
  singleWireBody: 153,
  brepData: 154,
  singleWireBodyCompress: 155,
  brepDataCompress: 156,
} as const;

export const CRV = {
  blend02Boundary: 12,
  nurbs: 13,
  circle: 14,
  composite: 15,
  onSurf: 16,
  ellipse: 17,
  equation: 18,
  helix: 19,
  hyperbola: 20,
  intersection: 21,
  line: 22,
  offset: 23,
  parabola: 24,
  polyLine: 25,
  transform: 26,
} as const;

export const SURF = {
  blend01: 77,
  blend02: 78,
  blend03: 79,
  nurbs: 80,
  cone: 81,
  cylinder: 82,
  cylindrical: 83,
  offset: 84,
  pipe: 85,
  plane: 86,
  ruled: 87,
  sphere: 88,
  revolution: 89,
  extrusion: 90,
  fromCurves: 91,
  torus: 92,
  transform: 93,
  blend04: 94,
} as const;

/** What reading needs from the surrounding reader: the bits, attributes, names and schema steps. */
export interface BrepInput {
  r: PrcBitReader;
  attributes(): void;
  name(): string;
  end(type: number): void;
  transformation3d(): Matrix4;
}

/** Reparameterisation of a curve: implicit = a * t + b, for t in [min, max]. */
export interface Param {
  min: number;
  max: number;
  a: number;
  b: number;
}

export interface UvParam {
  swap: boolean;
  /** The domain, in the parameters before reparameterisation. */
  uMin: number;
  uMax: number;
  vMin: number;
  vMax: number;
  ua: number;
  va: number;
  ub: number;
  vb: number;
}

export type Curve =
  | { kind: 'line' | 'circle' | 'ellipse' | 'parabola' | 'hyperbola'; is3d: boolean; m: Matrix4; param: Param; r1: number; r2: number }
  | { kind: 'nurbs'; is3d: boolean; rational: boolean; degree: number; points: number[][]; knots: number[] }
  | { kind: 'polyline'; is3d: boolean; m: Matrix4; param: Param; points: number[][] }
  | { kind: 'composite'; is3d: boolean; m: Matrix4; param: Param; parts: { curve: Curve | null; sense: boolean }[] }
  | { kind: 'onSurf'; is3d: boolean; m: Matrix4; param: Param; uv: Curve | null; surface: Surface | null }
  | { kind: 'offset'; is3d: boolean; m: Matrix4; param: Param; base: Curve | null; normal: number[]; distance: number }
  | { kind: 'unsupported'; is3d: boolean; type: number; param?: Param };

export type Surface =
  | { kind: 'plane'; m: Matrix4; uv: UvParam }
  | { kind: 'cylinder' | 'cone' | 'sphere' | 'torus'; m: Matrix4; uv: UvParam; r1: number; r2: number }
  | { kind: 'nurbs'; rational: boolean; du: number; dv: number; nu: number; nv: number; points: number[][]; ku: number[]; kv: number[] }
  | { kind: 'extrusion'; m: Matrix4; uv: UvParam; sweep: number[]; base: Curve | null }
  | { kind: 'revolution'; m: Matrix4; uv: UvParam; origin: number[]; x: number[]; y: number[]; base: Curve | null }
  | { kind: 'ruled'; m: Matrix4; uv: UvParam; first: Curve | null; second: Curve | null }
  | { kind: 'offset'; m: Matrix4; uv: UvParam; base: Surface | null; distance: number }
  | { kind: 'unsupported'; type: number; m: Matrix4; uv?: UvParam };

export interface Edge {
  curve: Curve | null;
  /** The part of the curve used, when given. */
  interval: { min: number; max: number } | null;
}

export interface CoEdge {
  edge: Edge | null;
  uvCurve: Curve | null;
  /** 0 opposite, 1 same, 2 unknown (edge with respect to the loop). */
  orientation: number;
  uvOrientation: number;
}

export interface Loop {
  orientation: number;
  coedges: CoEdge[];
}

export interface Face {
  surface: Surface | null;
  domain: { uMin: number; uMax: number; vMin: number; vMax: number } | null;
  loops: Loop[];
  outerLoop: number;
}

export interface Shell {
  closed: boolean;
  faces: { face: Face; orientation: number }[];
}

export type Body = { kind: 'brep'; shells: Shell[] } | { kind: 'wire' } | { kind: 'compressed' };

export interface TopoContext {
  bodies: Body[];
  /** Bodies past the last one read (a compressed one stops the reading of the context). */
  unread: number;
}

class Reader {
  topo: unknown[] = [];
  curves: (Curve | null)[] = [];
  surfaces: (Surface | null)[] = [];
  readonly c: BrepInput;
  constructor(c: BrepInput) {
    this.c = c;
  }
  get r() {
    return this.c.r;
  }

  baseTopology() {
    if (this.r.bit()) {
      this.c.attributes();
      this.c.name();
      this.r.uint();
    }
  }

  /** ContentSurface or the base of ContentCurve: optional base data, then the extension type. */
  baseGeometry() {
    if (this.r.bit()) {
      this.c.attributes();
      this.c.name();
      this.r.uint();
    }
    this.r.uint();
  }

  vec3(): number[] {
    return [this.r.double(), this.r.double(), this.r.double()];
  }
  vec2(): number[] {
    return [this.r.double(), this.r.double()];
  }
  interval() {
    return { min: this.r.double(), max: this.r.double() };
  }
  param(): Param {
    const { min, max } = this.interval();
    return { min, max, a: this.r.double(), b: this.r.double() };
  }
  uvParam(): UvParam {
    const swap = this.r.bit();
    const [uMin, vMin] = this.vec2() as [number, number];
    const [uMax, vMax] = this.vec2() as [number, number];
    return { swap, uMin, uMax, vMin, vMax, ua: this.r.double(), va: this.r.double(), ub: this.r.double(), vb: this.r.double() };
  }
  transform3dWithBit(): Matrix4 {
    return this.r.bit() ? this.c.transformation3d() : IDENTITY;
  }
  /** A 2D transformation as a 4 x 4 matrix acting on (x, y, 0). */
  transform2dWithBit(): Matrix4 {
    if (!this.r.bit()) return IDENTITY;
    const behaviour = this.r.char();
    let t = [0, 0];
    let x = [1, 0];
    let y = [0, 1];
    let s = [1, 1];
    if (behaviour & 0x01) t = this.vec2();
    if (behaviour & 0x20) {
      x = this.vec2();
      y = this.vec2();
    } else if (behaviour & 0x02) {
      x = this.vec2();
      y = [-x[1]!, x[0]!];
      if (behaviour & 0x04) y = [-y[0]!, -y[1]!];
    }
    if (behaviour & 0x10) s = this.vec2();
    else if (behaviour & 0x08) {
      const k = this.r.double();
      s = [k, k];
    }
    if (behaviour & 0x40) for (let i = 0; i < 3; i++) this.r.double();
    return [x[0]! * s[0]!, x[1]! * s[0]!, 0, 0, y[0]! * s[1]!, y[1]! * s[1]!, 0, 0, 0, 0, 1, 0, t[0]!, t[1]!, 0, 1];
  }

  // ---- Pointers -------------------------------------------------------------------------------

  ptrCurve(): Curve | null {
    if (this.r.bit()) return this.curves[this.r.uint() - 1] ?? null;
    const type = this.r.uint();
    if (type === TOPO.root) return null;
    const slot = this.curves.length;
    this.curves.push(null);
    const curve = this.curve(type);
    this.curves[slot] = curve;
    this.c.end(type);
    return curve;
  }

  ptrSurface(): Surface | null {
    if (this.r.bit()) return this.surfaces[this.r.uint() - 1] ?? null;
    const type = this.r.uint();
    if (type === TOPO.root) return null;
    const slot = this.surfaces.length;
    this.surfaces.push(null);
    const surface = this.surface(type);
    this.surfaces[slot] = surface;
    this.c.end(type);
    return surface;
  }

  ptrTopo<T>(): T | null {
    if (this.r.bit()) return (this.topo[this.r.uint() - 1] as T | undefined) ?? null;
    const type = this.r.uint();
    if (type === TOPO.root) return null;
    const slot = this.topo.length;
    this.topo.push(null);
    const item = this.topology(type);
    this.topo[slot] = item;
    this.c.end(type);
    return item as T;
  }

  // ---- Curves ---------------------------------------------------------------------------------

  curve(type: number): Curve {
    const r = this.r;
    this.baseGeometry();
    const is3d = r.bit();
    if (type === CRV.nurbs) {
      const rational = r.bit();
      const degree = r.uint();
      const n = r.uint() + 1;
      const k = r.uint() + 1;
      const points: number[][] = [];
      for (let i = 0; i < n; i++) {
        const p = [r.double(), r.double(), is3d ? r.double() : 0];
        p.push(rational ? r.double() : 1);
        points.push(p);
      }
      const knots: number[] = [];
      for (let i = 0; i < k; i++) knots.push(r.double());
      r.uint(); // knot type
      r.uint(); // form
      return { kind: 'nurbs', is3d, rational, degree, points, knots };
    }
    const m = is3d ? this.transform3dWithBit() : this.transform2dWithBit();
    const param = this.param();
    switch (type) {
      case CRV.line:
        return { kind: 'line', is3d, m, param, r1: 0, r2: 0 };
      case CRV.circle: {
        const radius = r.double();
        return { kind: 'circle', is3d, m, param, r1: radius, r2: radius };
      }
      case CRV.ellipse:
        return { kind: 'ellipse', is3d, m, param, r1: r.double(), r2: r.double() };
      case CRV.parabola: {
        const focal = r.double();
        r.char();
        return { kind: 'parabola', is3d, m, param, r1: focal, r2: 0 };
      }
      case CRV.hyperbola: {
        const a = r.double();
        const b = r.double();
        r.char();
        return { kind: 'hyperbola', is3d, m, param, r1: a, r2: b };
      }
      case CRV.polyLine: {
        const n = r.uint();
        const points: number[][] = [];
        for (let i = 0; i < n; i++) points.push(is3d ? this.vec3() : [...this.vec2(), 0]);
        return { kind: 'polyline', is3d, m, param, points };
      }
      case CRV.composite: {
        const n = r.uint();
        const parts: { curve: Curve | null; sense: boolean }[] = [];
        for (let i = 0; i < n; i++) parts.push({ curve: this.ptrCurve(), sense: r.bit() });
        r.bit(); // closed
        return { kind: 'composite', is3d, m, param, parts };
      }
      case CRV.onSurf: {
        r.double();
        const uv = this.ptrCurve();
        const surface = this.ptrSurface();
        this.vec2();
        this.vec2();
        return { kind: 'onSurf', is3d, m, param, uv, surface };
      }
      case CRV.offset: {
        const base = this.ptrCurve();
        const normal = this.vec3();
        return { kind: 'offset', is3d, m, param, base, normal, distance: r.double() };
      }
      case CRV.intersection: {
        this.ptrSurface();
        this.ptrSurface();
        r.bit();
        r.bit();
        r.bit();
        const n = r.uint();
        for (let i = 0; i < n; i++) {
          this.vec3();
          this.vec2();
          this.vec2();
          this.vec3();
          r.double();
          r.double();
          r.char();
        }
        this.vec3();
        r.uint();
        this.vec3();
        r.uint();
        r.double();
        r.double();
        r.bit();
        return { kind: 'unsupported', is3d, type, param };
      }
      case CRV.blend02Boundary: {
        this.ptrSurface();
        r.int();
        const n = r.uint();
        for (let i = 0; i < n; i++) this.vec3();
        r.double();
        r.double();
        this.ptrSurface();
        r.bit();
        r.bit();
        r.bit();
        r.double();
        r.double();
        this.vec3();
        r.uint();
        this.vec3();
        r.uint();
        return { kind: 'unsupported', is3d, type, param };
      }
      default:
        // Helix, equation and transformed curves carry functions this reader does not follow.
        throw new Error(`PRC curve ${type} is not supported`);
    }
  }

  // ---- Surfaces -------------------------------------------------------------------------------

  surface(type: number): Surface {
    const r = this.r;
    this.baseGeometry();
    if (type === SURF.nurbs) {
      const rational = r.bit();
      const du = r.uint();
      const dv = r.uint();
      const nu = r.uint() + 1;
      const nv = r.uint() + 1;
      const kuCount = r.uint() + 1;
      const kvCount = r.uint() + 1;
      const points: number[][] = [];
      for (let i = 0; i < nu * nv; i++) {
        const p = this.vec3();
        p.push(rational ? r.double() : 1);
        points.push(p);
      }
      const ku: number[] = [];
      for (let i = 0; i < kuCount; i++) ku.push(r.double());
      const kv: number[] = [];
      for (let i = 0; i < kvCount; i++) kv.push(r.double());
      r.uint();
      r.uint();
      return { kind: 'nurbs', rational, du, dv, nu, nv, points, ku, kv };
    }
    if (type === SURF.plane) {
      // A plane has its transformation without the "present" bit, and a domain with coefficients.
      const m = this.c.transformation3d();
      const [uMin, vMin] = this.vec2() as [number, number];
      const [uMax, vMax] = this.vec2() as [number, number];
      const uv: UvParam = { swap: false, uMin, uMax, vMin, vMax, ua: r.double(), va: r.double(), ub: r.double(), vb: r.double() };
      return { kind: 'plane', m, uv };
    }
    const m = this.transform3dWithBit();
    const uv = this.uvParam();
    switch (type) {
      case SURF.cylinder:
      case SURF.sphere: {
        const radius = r.double();
        return { kind: type === SURF.cylinder ? 'cylinder' : 'sphere', m, uv, r1: radius, r2: radius };
      }
      case SURF.cone:
        return { kind: 'cone', m, uv, r1: r.double(), r2: r.double() };
      case SURF.torus:
        return { kind: 'torus', m, uv, r1: r.double(), r2: r.double() };
      case SURF.extrusion: {
        const sweep = this.vec3();
        return { kind: 'extrusion', m, uv, sweep, base: this.ptrCurve() };
      }
      case SURF.revolution: {
        r.double();
        const origin = this.vec3();
        const x = this.vec3();
        const y = this.vec3();
        return { kind: 'revolution', m, uv, origin, x, y, base: this.ptrCurve() };
      }
      case SURF.ruled:
        return { kind: 'ruled', m, uv, first: this.ptrCurve(), second: this.ptrCurve() };
      case SURF.offset: {
        const base = this.ptrSurface();
        return { kind: 'offset', m, uv, base, distance: r.double() };
      }
      case SURF.cylindrical:
        this.ptrSurface();
        r.double();
        return { kind: 'unsupported', type, m, uv };
      case SURF.fromCurves:
        this.vec3();
        this.ptrCurve();
        this.ptrCurve();
        return { kind: 'unsupported', type, m, uv };
      case SURF.pipe:
        this.ptrCurve();
        this.ptrCurve();
        r.double();
        return { kind: 'unsupported', type, m, uv };
      case SURF.blend01:
        this.ptrCurve();
        this.ptrCurve();
        this.ptrCurve();
        return { kind: 'unsupported', type, m, uv };
      case SURF.blend02:
        this.ptrSurface();
        this.ptrCurve();
        this.ptrSurface();
        this.ptrCurve();
        this.ptrCurve();
        r.bit();
        r.bit();
        r.bit();
        r.double();
        r.double();
        this.ptrSurface();
        this.ptrSurface();
        r.char();
        return { kind: 'unsupported', type, m, uv };
      case SURF.blend03: {
        const n = r.uint();
        for (let i = 0; i < n; i++) r.double();
        for (let i = 0; i < n; i++) r.int();
        for (let i = 0; i < 3 * n; i++) this.vec3();
        for (let i = 0; i < n; i++) r.double();
        for (let i = 0; i < 3 * n; i++) this.vec3();
        for (let i = 0; i < n; i++) r.double();
        for (let i = 0; i < 3 * n; i++) this.vec3();
        for (let i = 0; i < n; i++) r.double();
        for (let i = 0; i < 3; i++) r.double();
        for (let i = 0; i < 6; i++) r.int();
        for (let i = 0; i < 3; i++) r.char();
        const extra = r.uint();
        for (let i = 0; i < extra; i++) r.double();
        return { kind: 'unsupported', type, m, uv };
      }
      default:
        throw new Error(`PRC surface ${type} is not supported`);
    }
  }

  // ---- Topology -------------------------------------------------------------------------------

  wireEdgeContent(): Edge {
    this.baseTopology();
    const curve = this.ptrCurve();
    const interval = this.r.bit() ? this.interval() : null;
    return { curve, interval };
  }

  topology(type: number): unknown {
    const r = this.r;
    switch (type) {
      case TOPO.multipleVertex: {
        this.baseTopology();
        const n = r.uint();
        for (let i = 0; i < n; i++) this.vec3();
        return {};
      }
      case TOPO.uniqueVertex:
        this.baseTopology();
        this.vec3();
        if (r.bit()) r.double();
        return {};
      case TOPO.wireEdge:
        return this.wireEdgeContent();
      case TOPO.edge: {
        const edge = this.wireEdgeContent();
        this.ptrTopo();
        this.ptrTopo();
        if (r.bit()) r.double();
        return edge;
      }
      case TOPO.coEdge: {
        this.baseTopology();
        const edge = this.ptrTopo<Edge>();
        const uvCurve = this.ptrCurve();
        return { edge, uvCurve, orientation: r.char(), uvOrientation: r.char() } satisfies CoEdge;
      }
      case TOPO.loop: {
        this.baseTopology();
        const orientation = r.char();
        const n = r.uint();
        const coedges: CoEdge[] = [];
        for (let i = 0; i < n; i++) {
          const ce = this.ptrTopo<CoEdge>();
          r.uint(); // neighbour
          if (ce) coedges.push(ce);
        }
        return { orientation, coedges } satisfies Loop;
      }
      case TOPO.face: {
        this.baseTopology();
        const surface = this.ptrSurface();
        let domain: Face['domain'] = null;
        if (r.bit()) {
          const [uMin, vMin] = this.vec2() as [number, number];
          const [uMax, vMax] = this.vec2() as [number, number];
          domain = { uMin, uMax, vMin, vMax };
        }
        if (r.bit()) r.double();
        const n = r.uint();
        const outerLoop = r.int();
        const loops: Loop[] = [];
        for (let i = 0; i < n; i++) {
          const loop = this.ptrTopo<Loop>();
          if (loop) loops.push(loop);
        }
        return { surface, domain, loops, outerLoop } satisfies Face;
      }
      case TOPO.shell: {
        this.baseTopology();
        const closed = r.bit();
        const n = r.uint();
        const faces: Shell['faces'] = [];
        for (let i = 0; i < n; i++) {
          const face = this.ptrTopo<Face>();
          const orientation = r.char();
          if (face) faces.push({ face, orientation });
        }
        return { closed, faces } satisfies Shell;
      }
      case TOPO.connex: {
        this.baseTopology();
        const n = r.uint();
        const shells: Shell[] = [];
        for (let i = 0; i < n; i++) {
          const s = this.ptrTopo<Shell>();
          if (s) shells.push(s);
        }
        return shells;
      }
      default:
        throw new Error(`PRC topology ${type} is not supported`);
    }
  }

  body(type: number): Body {
    const r = this.r;
    this.baseTopology();
    const behaviour = r.char();
    if (type === TOPO.singleWireBody) {
      this.ptrTopo();
      return { kind: 'wire' };
    }
    if (type !== TOPO.brepData) throw new Error(`PRC body ${type} is not supported`);
    const n = r.uint();
    const shells: Shell[] = [];
    for (let i = 0; i < n; i++) shells.push(...(this.ptrTopo<Shell[]>() ?? []));
    if (behaviour & 0x03) {
      this.vec3();
      this.vec3();
    }
    return { kind: 'brep', shells };
  }
}

/** Reads the exact geometry section's contexts (after its type and base). */
export function readExactGeometry(c: BrepInput, contexts: TopoContext[] = []): TopoContext[] {
  const r = c.r;
  const count = r.uint();
  for (let i = 0; i < count; i++) {
    const type = r.uint();
    if (type !== TOPO.context) throw new Error(`PRC: expected a topological context, found ${type}`);
    c.attributes();
    c.name();
    r.char(); // behaviour
    r.double(); // granularity
    r.double(); // tolerance
    if (r.bit()) r.double();
    if (r.bit()) r.double();
    c.end(type);
    const n = r.uint();
    const ctx: TopoContext = { bodies: [], unread: 0 };
    contexts.push(ctx);
    const reader = new Reader(c);
    for (let k = 0; k < n; k++) {
      const bodyType = r.uint();
      if (bodyType === TOPO.brepDataCompress || bodyType === TOPO.singleWireBodyCompress) {
        // Compressed B-rep is not read; nothing after it in the section can be followed.
        ctx.bodies.push({ kind: 'compressed' });
        ctx.unread = n - k - 1;
        return contexts;
      }
      ctx.bodies.push(reader.body(bodyType));
      c.end(bodyType);
    }
  }
  return contexts;
}
