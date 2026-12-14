/**
 * Reads a U3D file (ECMA-363, the 3D format of PDF 1.6 3D annotations) into plain triangle
 * meshes: the node hierarchy with its transforms, each CLOD mesh at its full resolution (the base
 * mesh, then the progressive updates of u3dClod.ts), and the colour of the material each face's
 * shader names. Point sets, line sets, textures, lights, views and animation are not read; what
 * is left out is listed in `skipped`.
 */
import { BitReader, rangeContext } from './u3dBits.ts';
import { MAX_U3D_VALUES, readResolutionUpdates, type ClodMesh } from './u3dClod.ts';
import { IDENTITY, multiply, transformPositions, type Matrix4, type MeshPart, type MeshScene, type Rgba, type Skipped } from './mesh.ts';

export const U3D_BLOCK = {
  header: 0x00443355,
  modifierChain: 0xffffff14,
  groupNode: 0xffffff21,
  modelNode: 0xffffff22,
  lightNode: 0xffffff23,
  viewNode: 0xffffff24,
  clodDeclaration: 0xffffff31,
  clodBaseMesh: 0xffffff3b,
  clodProgressive: 0xffffff3c,
  shadingModifier: 0xffffff45,
  litTextureShader: 0xffffff53,
  material: 0xffffff54,
} as const;

/**
 * Adaptive compression contexts. The format names them (cShading, ...) but leaves their numbers to
 * the encoder: each only has to keep its own histogram, under STATIC_FULL (0x400) and not 0.
 */
export const U3D_CONTEXT = { shading: 1 } as const;

/** Mesh Attributes bit: the faces have no normal index at their corners. */
export const EXCLUDE_NORMALS = 1;

const DEFAULT_COLOR: Rgba = [0.75, 0.75, 0.75, 1];

export interface U3dBlock {
  type: number;
  data: Uint8Array;
}

/** The blocks from `start` to `end`: each is type, data size, metadata size, then both parts padded to 4 bytes. */
export function u3dBlocks(bytes: Uint8Array, start = 0, end = bytes.length): U3dBlock[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: U3dBlock[] = [];
  let at = start;
  while (at + 12 <= end) {
    const type = view.getUint32(at, true);
    const dataSize = view.getUint32(at + 4, true);
    const metaSize = view.getUint32(at + 8, true);
    const dataStart = at + 12;
    if (dataStart + dataSize > end) throw new Error('U3D block runs past the end of the file');
    out.push({ type, data: bytes.subarray(dataStart, dataStart + dataSize) });
    at = dataStart + pad4(dataSize) + pad4(metaSize);
  }
  return out;
}

const pad4 = (n: number) => (n + 3) & ~3;

interface ParentLink {
  name: string;
  matrix: Matrix4;
}

export interface U3dNode {
  parents: ParentLink[];
  /** The model resource (mesh) a model node shows; null for group, light and view nodes. */
  resource: string | null;
  visible: boolean;
}

interface ShadingDescription {
  attributes: number;
  textureLayers: number;
}

interface ClodDeclaration {
  attributes: number;
  shading: ShadingDescription[];
  minResolution: number;
  maxResolution: number;
  positionInverseQuant: number;
}

interface Material {
  diffuse: [number, number, number];
  opacity: number;
}

interface U3dFile {
  uncompressed: boolean;
  unitsInMetres: number | null;
  nodes: Map<string, U3dNode>;
  declarations: Map<string, ClodDeclaration>;
  meshes: Map<string, ClodMesh>;
  /** Positions of progressive updates that could not be read, per mesh. */
  progressivePositions: Map<string, number>;
  shadingModifiers: Map<string, string[][]>;
  shaders: Map<string, string>;
  materials: Map<string, Material>;
}

function readParents(r: BitReader): ParentLink[] {
  const count = r.u32();
  const parents: ParentLink[] = [];
  for (let i = 0; i < count; i++) {
    const name = r.string();
    const matrix: Matrix4 = [];
    for (let k = 0; k < 16; k++) matrix.push(r.f32());
    parents.push({ name, matrix });
  }
  return parents;
}

function readBlock(file: U3dFile, block: U3dBlock): void {
  const r = new BitReader(block.data, file.uncompressed);
  switch (block.type) {
    case U3D_BLOCK.modifierChain: {
      r.string();
      r.u32(); // chain type
      const attributes = r.u32();
      if (attributes & 1) for (let i = 0; i < 4; i++) r.f32();
      if (attributes & 2) for (let i = 0; i < 6; i++) r.f32();
      const countAt = pad4(r.byteOffset());
      const nested = block.data.subarray(countAt + 4);
      for (const inner of u3dBlocks(nested)) readBlock(file, inner);
      return;
    }
    case U3D_BLOCK.groupNode:
    case U3D_BLOCK.lightNode:
    case U3D_BLOCK.viewNode: {
      const name = r.string();
      file.nodes.set(name, { parents: readParents(r), resource: null, visible: false });
      return;
    }
    case U3D_BLOCK.modelNode: {
      const name = r.string();
      const parents = readParents(r);
      const resource = r.string();
      const visibility = r.u32();
      file.nodes.set(name, { parents, resource, visible: visibility !== 0 });
      return;
    }
    case U3D_BLOCK.clodDeclaration: {
      const name = r.string();
      r.u32(); // chain index
      const attributes = r.u32();
      for (let i = 0; i < 6; i++) r.u32(); // face, position, normal, diffuse, specular, texture counts
      const shadingCount = r.u32();
      const shading: ShadingDescription[] = [];
      for (let i = 0; i < shadingCount; i++) {
        const shadingAttributes = r.u32();
        const textureLayers = r.u32();
        for (let k = 0; k < textureLayers; k++) r.u32();
        r.u32(); // original shading ID
        shading.push({ attributes: shadingAttributes, textureLayers });
      }
      const minResolution = r.u32();
      const maxResolution = r.u32();
      for (let i = 0; i < 3; i++) r.u32(); // position, normal and texture coordinate quality
      const positionInverseQuant = r.f32();
      file.declarations.set(name, { attributes, shading, minResolution, maxResolution, positionInverseQuant });
      return;
    }
    case U3D_BLOCK.clodBaseMesh: {
      const name = r.string();
      const decl = file.declarations.get(name);
      if (!decl) return;
      r.u32(); // chain index
      const faceCount = r.u32();
      const positionCount = r.u32();
      const normalCount = r.u32();
      const diffuseCount = r.u32();
      const specularCount = r.u32();
      const textureCount = r.u32();
      if (positionCount * 3 > MAX_U3D_VALUES || faceCount * 4 > MAX_U3D_VALUES) throw new Error('U3D mesh is too large');
      const positions: number[] = [];
      for (let i = 0; i < positionCount * 3; i++) positions.push(r.f32());
      for (let i = 0; i < normalCount * 3 + diffuseCount * 4 + specularCount * 4 + textureCount * 4; i++) r.f32();
      const faces = new Array<number>(faceCount * 4).fill(0);
      for (let f = 0; f < faceCount; f++) {
        const shadingId = r.compressedU32(U3D_CONTEXT.shading);
        const shading = decl.shading[shadingId] ?? { attributes: 0, textureLayers: 0 };
        faces[f * 4] = shadingId;
        for (let corner = 0; corner < 3; corner++) {
          faces[f * 4 + 1 + corner] = r.compressedU32(rangeContext(positionCount));
          if (!(decl.attributes & EXCLUDE_NORMALS)) r.compressedU32(rangeContext(normalCount));
          if (shading.attributes & 1) r.compressedU32(rangeContext(diffuseCount));
          if (shading.attributes & 2) r.compressedU32(rangeContext(specularCount));
          for (let t = 0; t < shading.textureLayers; t++) r.compressedU32(rangeContext(textureCount));
        }
      }
      file.meshes.set(name, { positions, faces });
      return;
    }
    case U3D_BLOCK.clodProgressive: {
      const name = r.string();
      r.u32(); // chain index
      const start = r.u32();
      const end = r.u32();
      const decl = file.declarations.get(name);
      // A mesh whose minimum resolution is zero has no base mesh block: it is all updates.
      const mesh = file.meshes.get(name) ?? (decl?.minResolution === 0 ? { positions: [], faces: [] } : undefined);
      const skip = () => {
        file.progressivePositions.set(name, (file.progressivePositions.get(name) ?? 0) + Math.max(0, end - start));
      };
      if (!decl || !mesh || file.progressivePositions.has(name)) return skip();
      // Refine a copy, so a block that cannot be followed leaves the mesh as it was.
      const refined: ClodMesh = { positions: [...mesh.positions], faces: [...mesh.faces] };
      try {
        readResolutionUpdates(r, refined, { excludeNormals: (decl.attributes & EXCLUDE_NORMALS) !== 0, shading: decl.shading, positionInverseQuant: decl.positionInverseQuant }, start, end);
        if (r.overrun()) throw new Error('U3D progressive block ends early');
        file.meshes.set(name, refined);
      } catch {
        skip();
      }
      return;
    }
    case U3D_BLOCK.shadingModifier: {
      const name = r.string();
      r.u32(); // chain index
      const attributes = r.u32();
      const lists: string[][] = [];
      const listCount = r.u32();
      for (let i = 0; i < listCount; i++) {
        const shaders: string[] = [];
        const count = r.u32();
        for (let k = 0; k < count; k++) shaders.push(r.string());
        lists.push(shaders);
      }
      // Only shading for meshes colours triangles; line, point and glyph shading is left alone.
      if (attributes === 0 || attributes & 1) file.shadingModifiers.set(name, lists);
      return;
    }
    case U3D_BLOCK.litTextureShader: {
      const name = r.string();
      r.u32(); // attributes
      r.f32(); // alpha test reference
      r.u32(); // alpha test function
      r.u32(); // color blend function
      r.u32(); // render pass flags
      r.u32(); // shader channels
      r.u32(); // alpha texture channels
      file.shaders.set(name, r.string());
      return;
    }
    case U3D_BLOCK.material: {
      const name = r.string();
      r.u32(); // attributes: which of the values below are used; all are always written
      for (let i = 0; i < 3; i++) r.f32(); // ambient
      const diffuse: [number, number, number] = [r.f32(), r.f32(), r.f32()];
      for (let i = 0; i < 6; i++) r.f32(); // specular, emissive
      r.f32(); // reflectivity
      const opacity = r.f32();
      file.materials.set(name, { diffuse, opacity });
      return;
    }
  }
}

/** The most placements of one node: parents that each have several parents multiply them. */
export const MAX_U3D_PLACEMENTS = 10_000;

/**
 * Every placement of a node in the world: one per path up its parents to the root (at most
 * MAX_U3D_PLACEMENTS). `memo` keeps each node's placements, so shared parents are worked out once.
 */
export function worldMatrices(nodes: Map<string, U3dNode>, name: string, memo = new Map<string, Matrix4[]>(), depth = 0): Matrix4[] {
  const known = memo.get(name);
  if (known) return known;
  const node = nodes.get(name);
  if (!node || depth > 64) return [IDENTITY];
  if (node.parents.length === 0) return [IDENTITY];
  const out: Matrix4[] = [];
  for (const parent of node.parents) {
    const above = parent.name === '' || !nodes.has(parent.name) ? [IDENTITY] : worldMatrices(nodes, parent.name, memo, depth + 1);
    for (const m of above) {
      if (out.length >= MAX_U3D_PLACEMENTS) break;
      out.push(multiply(m, parent.matrix));
    }
  }
  memo.set(name, out);
  return out;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));

function colorOf(file: U3dFile, nodeName: string, resource: string, shadingId: number): Rgba {
  const lists = file.shadingModifiers.get(nodeName) ?? file.shadingModifiers.get(resource);
  const shader = lists?.[shadingId]?.[0];
  const material = shader === undefined ? undefined : file.materials.get(file.shaders.get(shader) ?? '');
  if (!material) return DEFAULT_COLOR;
  const [r, g, b] = material.diffuse;
  return [clamp01(r), clamp01(g), clamp01(b), clamp01(material.opacity)];
}

/** Starts with the U3D file header block ("U3D" and a zero byte). */
export function isU3d(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && bytes[0] === 0x55 && bytes[1] === 0x33 && bytes[2] === 0x44 && bytes[3] === 0;
}

/** The triangles of every visible model node, placed and coloured. */
export function parseU3d(bytes: Uint8Array): MeshScene {
  if (!isU3d(bytes)) throw new Error('Not a U3D file');
  const blocks = u3dBlocks(bytes);
  const head = blocks[0]!;
  const r = new BitReader(head.data);
  r.i16();
  r.i16();
  const profile = r.u32();
  r.u32(); // declaration size
  r.u64(); // file size
  r.u32(); // character encoding
  const file: U3dFile = {
    uncompressed: (profile & 4) !== 0,
    unitsInMetres: profile & 8 ? r.f64() : null,
    nodes: new Map(),
    declarations: new Map(),
    meshes: new Map(),
    progressivePositions: new Map(),
    shadingModifiers: new Map(),
    shaders: new Map(),
    materials: new Map(),
  };
  for (const block of blocks.slice(1)) readBlock(file, block);

  const parts: MeshPart[] = [];
  const skipped: Skipped[] = [];
  let progressive = 0;
  for (const [nodeName, node] of file.nodes) {
    if (!node.resource || !node.visible) continue;
    const mesh = file.meshes.get(node.resource);
    progressive += file.progressivePositions.get(node.resource) ?? 0;
    if (!mesh) continue;
    // Faces grouped by shading ID: one part per colour.
    const byShading = new Map<number, number[]>();
    for (let f = 0; f < mesh.faces.length; f += 4) {
      const list = byShading.get(mesh.faces[f]!) ?? [];
      list.push(mesh.faces[f + 1]!, mesh.faces[f + 2]!, mesh.faces[f + 3]!);
      byShading.set(mesh.faces[f]!, list);
    }
    const placements = worldMatrices(file.nodes, nodeName);
    placements.forEach((m, i) => {
      const positions = transformPositions(Float32Array.from(mesh.positions), m);
      for (const [shadingId, indices] of byShading) {
        parts.push({
          name: placements.length > 1 ? `${nodeName} (${i + 1})` : nodeName,
          positions,
          indices: Uint32Array.from(indices),
          color: colorOf(file, nodeName, node.resource!, shadingId),
        });
      }
    });
  }
  if (progressive > 0) skipped.push({ kind: 'progressive', count: progressive });
  return { parts, unitsInMetres: file.unitsInMetres, skipped };
}
