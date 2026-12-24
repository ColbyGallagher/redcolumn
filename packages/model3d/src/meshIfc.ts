/**
 * Turns plain triangle meshes (a PDF's U3D or PRC content) into a small IFC file, so they open in
 * the same 3D viewer as IFC models, with its navigation, sections, measuring and saved views.
 * Each part becomes a building element proxy holding one triangulated face set in its colour.
 */
import type { MeshScene, Rgba } from './mesh.ts';

/** A scene that cannot be written as IFC: the message says why. */
export class IfcWriteError extends Error {
  override name = 'IfcWriteError';
}

/** The most triangles and parts one file takes, so the text stays well inside a string's size limit. */
export const MAX_IFC_TRIANGLES = 4_000_000;
export const MAX_IFC_PARTS = 50_000;

const GUID_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';

/** A 22-character IFC GlobalId made from a number (stable, so the same scene gives the same file). */
export function ifcGuid(seed: number): string {
  let out = '';
  let n = seed + 1;
  for (let i = 0; i < 22; i++) {
    // Mix the seed so neighbouring numbers give unrelated-looking ids; the first character stays below 4.
    n = (Math.imul(n ^ (n >>> 15), 0x2c1b3c6d) + 0x297a2d39 + i) >>> 0;
    out += GUID_CHARS[i === 0 ? n % 4 : n % 64];
  }
  return out;
}

/**
 * An IFC STEP string: quotes doubled, backslashes doubled, anything outside printable ASCII (including
 * control characters) as \X2\ (BMP) or \X4\ (astral) hex. A lone surrogate, which has no encoding, becomes U+FFFD.
 */
export function ifcString(text: string): string {
  let out = '';
  let run = ''; // hex of the current run of non-ASCII characters
  let wide = false; // the run is \X4\ (UCS-4, 8 digits each), else \X2\ (UCS-2, 4 digits each)
  const flush = () => {
    if (run) out += wide ? `\\X4\\${run}\\X0\\` : `\\X2\\${run}\\X0\\`;
    run = '';
  };
  for (const ch of String(text)) {
    let code = ch.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code >= 0x20 && code < 0x7f) {
      flush();
      out += ch === "'" ? "''" : ch === '\\' ? '\\\\' : ch;
    } else {
      // ISO 10303-21: \X2\ holds BMP characters only; an astral one needs \X4\ (and ends an \X2\ run).
      const isWide = code > 0xffff;
      if (run && isWide !== wide) flush();
      wide = isWide;
      run += code.toString(16).toUpperCase().padStart(isWide ? 8 : 4, '0');
    }
  }
  flush();
  return `'${out}'`;
}

/** A STEP real: always with a decimal point, exponent as E. */
export function ifcReal(v: number): string {
  if (!Number.isFinite(v)) throw new IfcWriteError(`Cannot write ${v} as an IFC number`);
  const s = String(Math.fround(v) === v ? Number(v.toPrecision(9)) : v);
  if (/e/i.test(s)) {
    const [mantissa, exponent] = s.split(/e/i) as [string, string];
    return `${mantissa.includes('.') ? mantissa : `${mantissa}.`}E${exponent}`;
  }
  return s.includes('.') ? s : `${s}.`;
}

/** SI prefixes IFC knows for a length unit, by metres per unit. */
const PREFIXES: [number, string][] = [
  [1e-3, '.MILLI.'],
  [1e-2, '.CENTI.'],
  [1e-1, '.DECI.'],
  [1e3, '.KILO.'],
];

/**
 * The IFC text for `scene`. Lengths are in the scene's units when IFC has a name for them (metres,
 * millimetres, ...); other units are scaled to metres, and a unitless scene is taken as metres.
 */
export function meshSceneToIfc(scene: MeshScene, name: string): string {
  const units = scene.unitsInMetres;
  if (units !== null && !(Number.isFinite(units) && units > 0)) throw new IfcWriteError('The scene units must be a positive number of metres');
  if (scene.parts.length > MAX_IFC_PARTS) throw new IfcWriteError(`Too many parts (${scene.parts.length}; at most ${MAX_IFC_PARTS})`);
  let total = 0;
  for (const part of scene.parts) {
    if (part.positions.length % 3 !== 0) throw new IfcWriteError(`Part ${ifcString(part.name)}: positions are not whole x, y, z triples`);
    if (part.indices.length % 3 !== 0) throw new IfcWriteError(`Part ${ifcString(part.name)}: indices are not whole triangles`);
    total += part.indices.length / 3;
    if (total > MAX_IFC_TRIANGLES) throw new IfcWriteError(`Too many triangles (more than ${MAX_IFC_TRIANGLES})`);
    if (!part.color.every((c) => Number.isFinite(c))) throw new IfcWriteError(`Part ${ifcString(part.name)}: colour is not a number`);
  }
  const lines: string[] = [];
  let id = 0;
  const add = (entity: string) => {
    lines.push(`#${++id}=${entity};`);
    return `#${id}`;
  };
  const prefix = units === null || units === 1 ? null : PREFIXES.find(([m]) => Math.abs(m - units) < m * 1e-9)?.[1];
  const scale = units === null || prefix !== undefined ? 1 : units;

  const origin = add('IFCCARTESIANPOINT((0.,0.,0.))');
  const lengthUnit = add(`IFCSIUNIT(*,.LENGTHUNIT.,${prefix ?? '$'},.METRE.)`);
  const unitAssignment = add(`IFCUNITASSIGNMENT((${lengthUnit}))`);
  const axes = add(`IFCAXIS2PLACEMENT3D(${origin},$,$)`);
  const context = add(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,${axes},$)`);
  const body = add(`IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,${context},$,.MODEL_VIEW.,$)`);
  const project = add(`IFCPROJECT('${ifcGuid(0)}',$,${ifcString(name)},$,$,$,$,(${context}),${unitAssignment})`);
  const placement = add(`IFCLOCALPLACEMENT($,${axes})`);
  const site = add(`IFCSITE('${ifcGuid(1)}',$,${ifcString(name)},$,$,${placement},$,$,.ELEMENT.,$,$,$,$,$)`);
  add(`IFCRELAGGREGATES('${ifcGuid(2)}',$,$,$,${project},(${site}))`);

  const elements: string[] = [];
  scene.parts.forEach((part, i) => {
    if (part.indices.length < 3) return;
    // Only the positions the triangles use, renumbered from 1 as IFC counts them.
    const remap = new Map<number, number>();
    const coords: string[] = [];
    const faces: string[] = [];
    for (let t = 0; t + 2 < part.indices.length; t += 3) {
      const corners = [part.indices[t]!, part.indices[t + 1]!, part.indices[t + 2]!].map((index) => {
        let n = remap.get(index);
        if (n === undefined) {
          const p = part.positions;
          if (!Number.isInteger(index) || index < 0 || index * 3 + 2 >= p.length) {
            throw new IfcWriteError(`Part ${ifcString(part.name)}: triangle index ${index} is outside its ${p.length / 3} vertices`);
          }
          const x = p[index * 3]! * scale;
          const y = p[index * 3 + 1]! * scale;
          const z = p[index * 3 + 2]! * scale;
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new IfcWriteError(`Part ${ifcString(part.name)}: vertex ${index} has a coordinate that is not a finite number`);
          n = remap.size + 1;
          remap.set(index, n);
          coords.push(`(${ifcReal(x)},${ifcReal(y)},${ifcReal(z)})`);
        }
        return n;
      });
      if (corners[0] === corners[1] || corners[1] === corners[2] || corners[0] === corners[2]) continue;
      faces.push(`(${corners.join(',')})`);
    }
    if (faces.length === 0) return;
    const points = add(`IFCCARTESIANPOINTLIST3D((${coords.join(',')}),$)`);
    const faceSet = add(`IFCTRIANGULATEDFACESET(${points},$,$,(${faces.join(',')}),$)`);
    const [r, g, b, a] = part.color.map((c) => Math.min(1, Math.max(0, c))) as Rgba;
    const colour = add(`IFCCOLOURRGB($,${ifcReal(r)},${ifcReal(g)},${ifcReal(b)})`);
    const shading = add(`IFCSURFACESTYLESHADING(${colour},${ifcReal(1 - a)})`);
    const style = add(`IFCSURFACESTYLE($,.BOTH.,(${shading}))`);
    add(`IFCSTYLEDITEM(${faceSet},(${style}),$)`);
    const representation = add(`IFCSHAPEREPRESENTATION(${body},'Body','Tessellation',(${faceSet}))`);
    const shape = add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${representation}))`);
    const local = add(`IFCLOCALPLACEMENT(${placement},${axes})`);
    elements.push(add(`IFCBUILDINGELEMENTPROXY('${ifcGuid(10 + i)}',$,${ifcString(part.name)},$,$,${local},${shape},$,$)`));
  });
  if (elements.length === 0) throw new IfcWriteError('The scene has no triangles to write');
  add(`IFCRELCONTAINEDINSPATIALSTRUCTURE('${ifcGuid(3)}',$,$,$,(${elements.join(',')}),${site})`);

  return [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('ViewDefinition [Reference View]'),'2;1');",
    `FILE_NAME(${ifcString(`${name}.ifc`)},'',(''),(''),'redcolumn','redcolumn','');`,
    "FILE_SCHEMA(('IFC4X3_ADD2'));",
    'ENDSEC;',
    'DATA;',
    ...lines,
    'ENDSEC;',
    'END-ISO-10303-21;',
    '',
  ].join('\n');
}
