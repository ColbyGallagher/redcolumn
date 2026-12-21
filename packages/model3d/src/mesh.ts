/**
 * Plain triangle meshes, as read from a PDF's 3D content (U3D or PRC): what the readers produce
 * and what `meshSceneToIfc` turns into a model the 3D viewer opens. No three.js here, so the
 * readers and their tests run without a browser.
 */

export type Rgba = [r: number, g: number, b: number, a: number];

/** One coloured piece of the scene, already placed in the scene's frame. */
export interface MeshPart {
  name: string;
  /** x, y, z for each vertex. */
  positions: Float32Array;
  /** Three vertex indices per triangle. */
  indices: Uint32Array;
  /** Red, green, blue and opacity, each 0..1. */
  color: Rgba;
}

export interface MeshScene {
  parts: MeshPart[];
  /** Metres per unit when the file says (U3D's defined units, PRC's unit), or null when it is unitless. */
  unitsInMetres: number | null;
  /** What the reader skipped; the app words these for the person opening the file. */
  skipped: Skipped[];
}

/**
 * Something in the file that is not drawn: `progressive` (U3D level-of-detail updates past the
 * base mesh that could not be read: `count` positions), `exact` (PRC exact surfaces with no tessellation: `count` bodies),
 * `exactFaces` (faces of PRC exact bodies on surfaces or curves that cannot be drawn: `count` faces),
 * `compressed` (PRC highly compressed tessellation that could not be rebuilt: `count` bodies), `wires` (PRC bodies that are
 * only lines: `count`), `unreadable` (PRC bodies whose data could not be read: `count`).
 */
export interface Skipped {
  kind: 'progressive' | 'exact' | 'exactFaces' | 'compressed' | 'wires' | 'unreadable';
  count: number;
}

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

/** The box around every vertex used by a triangle, or null for an empty scene. */
export function sceneBounds(scene: MeshScene): Bounds | null {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const part of scene.parts) {
    for (const index of part.indices) {
      for (let k = 0; k < 3; k++) {
        const v = part.positions[index * 3 + k]!;
        if (v < min[k]!) min[k] = v;
        if (v > max[k]!) max[k] = v;
      }
    }
  }
  return min[0] === Infinity ? null : { min, max };
}

export function triangleCount(scene: MeshScene): number {
  return scene.parts.reduce((n, p) => n + p.indices.length / 3, 0);
}

/** A 4 x 4 matrix in column order (as U3D and PRC write them): elements 12, 13, 14 are the translation. */
export type Matrix4 = number[];

export const IDENTITY: Matrix4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function multiply(a: Matrix4, b: Matrix4): Matrix4 {
  const out = new Array<number>(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + row]! * b[col * 4 + k]!;
      out[col * 4 + row] = s;
    }
  }
  return out;
}

export function transformPositions(positions: Float32Array, m: Matrix4): Float32Array {
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]! || 1;
    out[i] = (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w;
    out[i + 1] = (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w;
    out[i + 2] = (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!) / w;
  }
  return out;
}
