/**
 * Writes the exact geometry section of a PRC file (ISO 14739-1 sections 7.9 to 7.11) for the
 * reader's tests and fixtures: topological contexts of B-rep bodies, made of faces on analytic or
 * NURBS surfaces, bounded by loops of coedges with UV curves or 3D edges. Every entity is stored
 * where it is used (no shared references).
 */
import { PrcBitWriter } from '../src/prcBits.ts';
import { CRV, SURF, TOPO } from '../src/prcBrep.ts';

export interface Placement {
  translate?: number[];
  /** X and Y axes (Z is their cross product). */
  axes?: [number[], number[]];
  scale?: number;
}

export type WCurve =
  | { kind: 'line' | 'circle' | 'ellipse'; is3d: boolean; place?: Placement; interval: [number, number]; r1?: number; r2?: number; a?: number; b?: number }
  | { kind: 'nurbs'; is3d: boolean; degree: number; points: number[][]; knots: number[]; weights?: number[] }
  | { kind: 'polyline'; is3d: boolean; points: number[][] };

export type WSurface =
  | { kind: 'plane'; place?: Placement; domain?: [number, number, number, number]; coeffs?: [number, number, number, number] }
  | { kind: 'cylinder' | 'sphere'; place?: Placement; domain: [number, number, number, number]; r: number; swap?: boolean }
  | { kind: 'cone'; place?: Placement; domain: [number, number, number, number]; r: number; semiAngle: number }
  | { kind: 'torus'; place?: Placement; domain: [number, number, number, number]; major: number; minor: number }
  | { kind: 'nurbs'; du: number; dv: number; nu: number; nv: number; points: number[][]; ku: number[]; kv: number[] }
  | { kind: 'extrusion'; domain: [number, number, number, number]; sweep: number[]; base: WCurve }
  | { kind: 'revolution'; domain: [number, number, number, number]; origin: number[]; x: number[]; y: number[]; base: WCurve }
  | { kind: 'blend01'; domain: [number, number, number, number] };

export interface WCoEdge {
  /** A curve in the face's parameter space. */
  uv?: WCurve;
  /** The edge's curve in space (and the part of it used). */
  edge?: WCurve;
  edgeInterval?: [number, number];
}

export interface WFace {
  surface: WSurface;
  loops?: WCoEdge[][];
  outer?: number;
  domain?: [number, number, number, number];
  /** 0: the face's normal points into the shell. */
  orientation?: number;
}

export interface WBody {
  faces: WFace[];
}

function placement(w: PrcBitWriter, p: Placement | undefined) {
  let behaviour = 0;
  if (p?.translate) behaviour |= 0x01;
  if (p?.axes) behaviour |= 0x02;
  if (p?.scale !== undefined) behaviour |= 0x08;
  w.char(behaviour);
  if (p?.translate) for (const v of p.translate) w.double(v);
  if (p?.axes) for (const a of p.axes) for (const v of a) w.double(v);
  if (p?.scale !== undefined) w.double(p.scale);
}

function placement2d(w: PrcBitWriter, p: Placement | undefined) {
  if (!p) {
    w.bit(0);
    return;
  }
  w.bit(1);
  let behaviour = 0;
  if (p.translate) behaviour |= 0x01;
  if (p.axes) behaviour |= 0x02;
  if (p.scale !== undefined) behaviour |= 0x08;
  w.char(behaviour);
  if (p.translate) w.double(p.translate[0]!).double(p.translate[1]!);
  if (p.axes) w.double(p.axes[0][0]!).double(p.axes[0][1]!);
  if (p.scale !== undefined) w.double(p.scale);
}

const noBase = (w: PrcBitWriter) => w.bit(0);

function uvParam(w: PrcBitWriter, d: [number, number, number, number], swap = false) {
  w.bit(swap).double(d[0]).double(d[2]).double(d[1]).double(d[3]);
  w.double(1).double(1).double(0).double(0);
}

export function writeCurve(w: PrcBitWriter, c: WCurve | undefined) {
  w.bit(0); // stored here
  if (!c) {
    w.uint(TOPO.root);
    return;
  }
  const type = c.kind === 'line' ? CRV.line : c.kind === 'circle' ? CRV.circle : c.kind === 'ellipse' ? CRV.ellipse : c.kind === 'nurbs' ? CRV.nurbs : CRV.polyLine;
  w.uint(type);
  noBase(w);
  w.uint(0); // extension
  w.bit(c.is3d);
  if (c.kind === 'nurbs') {
    const rational = !!c.weights;
    w.bit(rational).uint(c.degree).uint(c.points.length - 1).uint(c.knots.length - 1);
    c.points.forEach((p, i) => {
      w.double(p[0]!).double(p[1]!);
      if (c.is3d) w.double(p[2]!);
      if (rational) w.double(c.weights![i]!);
    });
    for (const k of c.knots) w.double(k);
    w.uint(0).uint(0);
    return;
  }
  if (c.kind === 'polyline') {
    w.bit(0); // no transformation
    w.double(0).double(c.points.length - 1).double(1).double(0);
    w.uint(c.points.length);
    for (const p of c.points) {
      w.double(p[0]!).double(p[1]!);
      if (c.is3d) w.double(p[2]!);
    }
    return;
  }
  if (c.is3d) {
    w.bit(!!c.place);
    if (c.place) placement(w, c.place);
  } else placement2d(w, c.place);
  w.double(c.interval[0]).double(c.interval[1]).double(c.a ?? 1).double(c.b ?? 0);
  if (c.kind === 'circle') w.double(c.r1 ?? 1);
  if (c.kind === 'ellipse') w.double(c.r1 ?? 1).double(c.r2 ?? 1);
}

/** A straight segment from p to q, in 2D (parameter space) or 3D. */
export function segment(p: number[], q: number[]): WCurve {
  const d = p.map((v, i) => q[i]! - v);
  const length = Math.hypot(...d);
  const x = d.map((v) => v / length);
  if (p.length === 2) return { kind: 'line', is3d: false, place: { translate: p, axes: [x, [-x[1]!, x[0]!]] }, interval: [0, length] };
  // A perpendicular for the second axis.
  const helper = Math.abs(x[0]!) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const y = [x[1]! * helper[2]! - x[2]! * helper[1]!, x[2]! * helper[0]! - x[0]! * helper[2]!, x[0]! * helper[1]! - x[1]! * helper[0]!];
  const yl = Math.hypot(...y);
  return { kind: 'line', is3d: true, place: { translate: p, axes: [x, y.map((v) => v / yl)] }, interval: [0, length] };
}

/** A whole circle of radius r around centre (2D), from angle 0 round to 2 pi, or the other way. */
export function circle2d(centre: number[], r: number, clockwise = false): WCurve {
  // Clockwise: the parameter turns the other way (implicit angle = -t).
  return { kind: 'circle', is3d: false, place: { translate: centre }, interval: [0, 2 * Math.PI], r1: r, a: clockwise ? -1 : 1 };
}

function writeSurface(w: PrcBitWriter, s: WSurface) {
  w.bit(0);
  const type = { plane: SURF.plane, cylinder: SURF.cylinder, sphere: SURF.sphere, cone: SURF.cone, torus: SURF.torus, nurbs: SURF.nurbs, extrusion: SURF.extrusion, revolution: SURF.revolution, blend01: SURF.blend01 }[s.kind];
  w.uint(type);
  noBase(w);
  w.uint(0);
  if (s.kind === 'nurbs') {
    w.bit(0).uint(s.du).uint(s.dv).uint(s.nu - 1).uint(s.nv - 1).uint(s.ku.length - 1).uint(s.kv.length - 1);
    for (const p of s.points) w.double(p[0]!).double(p[1]!).double(p[2]!);
    for (const k of s.ku) w.double(k);
    for (const k of s.kv) w.double(k);
    w.uint(0).uint(9);
    return;
  }
  if (s.kind === 'plane') {
    placement(w, s.place);
    const d = s.domain ?? [-1e6, 1e6, -1e6, 1e6];
    w.double(d[0]).double(d[2]).double(d[1]).double(d[3]);
    const c = s.coeffs ?? [1, 1, 0, 0];
    for (const v of c) w.double(v);
    return;
  }
  const place = 'place' in s ? s.place : undefined;
  w.bit(!!place);
  if (place) placement(w, place);
  uvParam(w, s.domain, 'swap' in s ? s.swap : false);
  switch (s.kind) {
    case 'cylinder':
    case 'sphere':
      w.double(s.r);
      return;
    case 'cone':
      w.double(s.r).double(s.semiAngle);
      return;
    case 'torus':
      w.double(s.major).double(s.minor);
      return;
    case 'extrusion':
      for (const v of s.sweep) w.double(v);
      writeCurve(w, s.base);
      return;
    case 'revolution':
      w.double(0);
      for (const v of [...s.origin, ...s.x, ...s.y]) w.double(v);
      writeCurve(w, s.base);
      return;
    case 'blend01':
      writeCurve(w, undefined);
      writeCurve(w, undefined);
      writeCurve(w, undefined);
      return;
  }
}

const nullTopo = (w: PrcBitWriter) => w.bit(0).uint(TOPO.root);

function writeCoEdge(w: PrcBitWriter, ce: WCoEdge) {
  w.bit(0).uint(TOPO.coEdge);
  noBase(w);
  // The edge.
  w.bit(0).uint(TOPO.edge);
  noBase(w);
  writeCurve(w, ce.edge);
  w.bit(!!ce.edgeInterval);
  if (ce.edgeInterval) w.double(ce.edgeInterval[0]).double(ce.edgeInterval[1]);
  nullTopo(w);
  nullTopo(w);
  w.bit(0);
  writeCurve(w, ce.uv);
  w.char(1).char(1);
}

function writeFace(w: PrcBitWriter, f: WFace) {
  w.bit(0).uint(TOPO.face);
  noBase(w);
  writeSurface(w, f.surface);
  w.bit(!!f.domain);
  if (f.domain) w.double(f.domain[0]).double(f.domain[2]).double(f.domain[1]).double(f.domain[3]);
  w.bit(0);
  const loops = f.loops ?? [];
  w.uint(loops.length).int(loops.length ? (f.outer ?? 0) : -1);
  for (const loop of loops) {
    w.bit(0).uint(TOPO.loop);
    noBase(w);
    w.char(1).uint(loop.length);
    for (const ce of loop) {
      writeCoEdge(w, ce);
      w.uint(0);
    }
  }
}

/** The geometry section's content after its type and base: contexts of bodies. */
export function writeExactGeometry(w: PrcBitWriter, contexts: WBody[][]) {
  w.uint(contexts.length);
  for (const bodies of contexts) {
    w.uint(TOPO.context);
    w.uint(0).bit(1); // no attributes, the current name
    w.char(0).double(0).double(1e-6).bit(0).bit(0);
    w.uint(bodies.length);
    for (const body of bodies) {
      w.uint(TOPO.brepData);
      noBase(w);
      w.char(0);
      w.uint(1);
      w.bit(0).uint(TOPO.connex);
      noBase(w);
      w.uint(1);
      w.bit(0).uint(TOPO.shell);
      noBase(w);
      w.bit(0).uint(body.faces.length);
      for (const f of body.faces) {
        writeFace(w, f);
        w.char(f.orientation ?? 1);
      }
    }
  }
}
