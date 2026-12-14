/**
 * Reads a PRC file (ISO 14739-1:2014, the other 3D format of PDF 3D annotations) into plain
 * triangle meshes: the product occurrence tree with its transforms, prototypes and external
 * data; each body's tessellation (PRC_TYPE_TESS_3D: triangles, fans and strips, with or without
 * normals and texture indices); and the colours of their styles and materials. What is not
 * drawn is listed in `skipped`: bodies with exact (B-rep) surfaces only, bodies whose
 * tessellation is highly compressed, and wire-only bodies.
 *
 * Layout: an uncompressed header lists the file structures and where each of their sections
 * starts; every section but the header is a zlib stream holding the PRC bit stream (prcBits.ts).
 * The globals hold colours, materials, styles and coordinate systems; the tree holds part
 * definitions (with their representation items) and product occurrences; the tessellation
 * section holds the triangles. The model file names the root occurrences and the unit.
 */
import { PrcBitReader } from './prcBits.ts';
import { inflateZlib, MAX_INFLATED_BYTES } from './inflate.ts';
import { evalSchema, readSchemas, type Schemas } from './prcSchema.ts';
import { readExactGeometry, type Body, type BrepInput, type Face as Face3d, type TopoContext } from './prcBrep.ts';
import { tessellateFace, UnsupportedGeometry } from './prcSurface.ts';
import { readCompressedTess, rebuildCompressedMesh, triangleStyles, type CompressedTess, type RebuiltMesh } from './prcCompressed.ts';
import { IDENTITY, multiply, transformPositions, type Matrix4, type MeshPart, type MeshScene, type Rgba, type Skipped } from './mesh.ts';

/** Entity type numbers (the PRC_TYPE_ constants of the specification) this reader meets. */
export const PRC = {
  ROOT_PRCBaseWithGraphics: 2,
  SURF_Plane: 86,
  TESS: 170,
  TESS_3D: 172,
  TESS_3D_Compressed: 173,
  TESS_Face: 174,
  TESS_3D_Wire: 175,
  TESS_Markup: 176,
  MISC_Attribute: 201,
  MISC_CartesianTransformation: 202,
  MISC_EntityReference: 203,
  MISC_MarkupLinkedItem: 204,
  MISC_ReferenceOnPRCBase: 205,
  MISC_ReferenceOnTopology: 206,
  MISC_GeneralTransformation: 207,
  RI_RepresentationItem: 231,
  RI_BrepModel: 232,
  RI_Curve: 233,
  RI_Direction: 234,
  RI_Plane: 235,
  RI_PointSet: 236,
  RI_PolyBrepModel: 237,
  RI_PolyWire: 238,
  RI_Set: 239,
  RI_CoordinateSystem: 240,
  ASM_ModelFile: 301,
  ASM_FileStructure: 302,
  ASM_FileStructureGlobals: 303,
  ASM_FileStructureTree: 304,
  ASM_FileStructureTessellation: 305,
  ASM_FileStructureGeometry: 306,
  ASM_ProductOccurrence: 310,
  ASM_PartDefinition: 311,
  ASM_Filter: 320,
  MKP_View: 501,
  MKP_Markup: 502,
  MKP_Leader: 503,
  MKP_AnnotationItem: 504,
  MKP_AnnotationSet: 505,
  MKP_AnnotationReference: 506,
  GRAPH_Style: 701,
  GRAPH_Material: 702,
  GRAPH_Picture: 703,
  GRAPH_TextureApplication: 711,
  GRAPH_TextureDefinition: 712,
  GRAPH_TextureTransformation: 713,
  GRAPH_LinePattern: 721,
  GRAPH_FillPattern: 722,
  GRAPH_DottingPattern: 723,
  GRAPH_HatchingPattern: 724,
  GRAPH_SolidPattern: 725,
  GRAPH_VPicturePattern: 726,
  GRAPH_AmbientLight: 731,
  GRAPH_PointLight: 732,
  GRAPH_DirectionalLight: 733,
  GRAPH_SpotLight: 734,
  GRAPH_SceneDisplayParameters: 741,
  GRAPH_Camera: 742,
} as const;

/** The kinds of triangle data in a face, in the order they follow each other (bit order). */
export const FACETESS = {
  polyface: 0x1,
  triangle: 0x2,
  fan: 0x4,
  strip: 0x8,
  polyfaceOneNormal: 0x10,
  triangleOneNormal: 0x20,
  fanOneNormal: 0x40,
  stripOneNormal: 0x80,
  /** Texture variants are the plain ones shifted 8 bits up. */
  textured: 8,
  /** On a fan or strip size: one normal for the whole of it. */
  normalSingle: 0x40000000,
} as const;

/** Transformation behaviour bits. */
export const TRANSFORM = { translate: 0x01, rotate: 0x02, mirror: 0x04, scale: 0x08, nonUniformScale: 0x10, nonOrtho: 0x20, homogeneous: 0x40 } as const;

/** Graphics behaviour bits used here. */
export const GRAPHICS = { show: 0x0001, sonHeritColor: 0x0008, fatherHeritColor: 0x0010, removed: 0x2000 } as const;

const DEFAULT_COLOR: Rgba = [0.75, 0.75, 0.75, 1];

/** The most numbers a tessellation's coordinate or index array may hold. */
const MAX_ARRAY = 1 << 25;
/** The most occurrences placed in the scene: a tree that names the same parts over and over is cut off there. */
export const MAX_PLACEMENTS = 100_000;
/** The most coordinates (three per vertex) of placed copies of meshes the scene may hold. */
const MAX_PLACED_COORDINATES = 1 << 27;

interface Graphics {
  layer: number;
  style: number;
  behaviour: number;
}

interface Style {
  colorIndex: number;
  isMaterial: boolean;
  /** 0..255 when given (255 opaque). */
  transparency: number | null;
}

interface Material {
  /** A generic material: diffuse colour index (into the flat colour array) and alpha. */
  diffuse?: number;
  alpha?: number;
  /** A texture application: the generic material it applies to. */
  generic?: number;
}

interface Globals {
  /** Red, green, blue per colour. */
  colors: number[][];
  materials: Material[];
  styles: Style[];
  coordinateSystems: Matrix4[];
}

interface Item {
  type: number;
  name: string;
  graphics: Graphics;
  localCs: number;
  tessellation: number;
  /** Children of a set. */
  items: Item[];
  /** A B-rep model's body in the exact geometry: topological context and body, from 0. */
  exact?: { context: number; body: number };
}

interface Part {
  name: string;
  graphics: Graphics;
  items: Item[];
}

interface FileRef {
  index: number;
  /** The file structure's id, or null for the same file structure. */
  fileId: string | null;
}

interface Occurrence {
  name: string;
  graphics: Graphics;
  part: number;
  prototype: FileRef | null;
  external: FileRef | null;
  sons: number[];
  location: Matrix4 | null;
}

interface Face {
  /** Style index of the whole face, per triangle data entity, or none (inherit). */
  styles: number[];
  flags: number;
  start: number;
  sizes: number[];
  textureIndexes: number;
  /** One RGB(A) colour (0..1) for the face when it has vertex colours. */
  vertexColor: Rgba | null;
}

interface Tess3d {
  kind: 'faces';
  coordinates: Float64Array;
  normalsStored: boolean;
  indices: number[];
  faces: Face[];
}

type Tessellation = Tess3d | { kind: 'wire' } | { kind: 'markup' } | { kind: 'compressed'; data?: CompressedTess } | { kind: 'unread' };

interface FileStructure {
  id: string;
  authoring: number;
  globals: Globals;
  parts: Part[];
  occurrences: Occurrence[];
  tessellations: Tessellation[];
  /** The exact geometry's topological contexts. */
  contexts: TopoContext[];
}

/** A reading context: the bit reader, its section's schema, and the "current" name and graphics. */
class Ctx {
  name = '';
  graphics: Graphics = { layer: -1, style: -1, behaviour: 1 };
  readonly r: PrcBitReader;
  readonly schemas: Schemas;
  readonly authoring: number;
  constructor(r: PrcBitReader, schemas: Schemas, authoring: number) {
    this.r = r;
    this.schemas = schemas;
    this.authoring = authoring;
  }
  /** The schema step at the end of an entity of `type`. */
  end(type: number) {
    if (this.schemas.size) evalSchema(this.schemas, type, this.r);
  }
  expect(type: number) {
    const got = this.r.uint();
    if (got !== type) throw new Error(`PRC: expected entity ${type}, found ${got}`);
  }
}

// ---- Base entities --------------------------------------------------------------------------

function attributes(c: Ctx) {
  const r = c.r;
  const count = r.uint();
  for (let i = 0; i < count; i++) {
    c.expect(PRC.MISC_Attribute);
    attributeTitle(r);
    const keys = r.uint();
    for (let k = 0; k < keys; k++) {
      attributeTitle(r);
      const type = r.uint();
      if (type === 1 || type === 3) r.int();
      else if (type === 2) r.double();
      else if (type === 4) r.string();
      else if (type === 5) {
        r.int();
        r.uint();
      }
    }
    c.end(PRC.MISC_Attribute);
  }
}

function attributeTitle(r: PrcBitReader) {
  if (r.bit()) r.uint();
  else r.string();
}

function name(c: Ctx): string {
  if (!c.r.bit()) c.name = c.r.string();
  return c.name;
}

/** ContentPRCBase: attributes and name. */
function base(c: Ctx): string {
  attributes(c);
  return name(c);
}

/** ContentPRCRefBase: a base with the three ids of an entity that can be referenced. */
function refBase(c: Ctx): string {
  const n = base(c);
  c.r.uint();
  c.r.uint();
  c.r.uint();
  return n;
}

/** PRCBaseWithGraphics: a referenceable base and its graphics (or "same as the current ones"). */
function withGraphics(c: Ctx): { name: string; graphics: Graphics } {
  const n = refBase(c);
  if (!c.r.bit()) {
    const layer = c.r.uint() - 1;
    const style = c.r.uint() - 1;
    c.graphics = { layer, style, behaviour: c.r.short() };
  }
  c.end(PRC.ROOT_PRCBaseWithGraphics);
  return { name: n, graphics: { ...c.graphics } };
}

function uniqueId(r: PrcBitReader): string {
  return [r.uint(), r.uint(), r.uint(), r.uint()].join('-');
}

function vector3(r: PrcBitReader): [number, number, number] {
  return [r.double(), r.double(), r.double()];
}

function vector2(r: PrcBitReader) {
  r.double();
  r.double();
}

// ---- Transformations ------------------------------------------------------------------------

/** Transformation3D: the parts the behaviour byte says are there, as a column-order matrix. */
function transformation3d(r: PrcBitReader): Matrix4 {
  const behaviour = r.char();
  let t = [0, 0, 0];
  let x = [1, 0, 0];
  let y = [0, 1, 0];
  let z = [0, 0, 1];
  let scale = [1, 1, 1];
  const w = [0, 0, 0, 1];
  if (behaviour & TRANSFORM.translate) t = vector3(r);
  if (behaviour & TRANSFORM.nonOrtho) {
    x = vector3(r);
    y = vector3(r);
    z = vector3(r);
  } else if (behaviour & TRANSFORM.rotate) {
    x = vector3(r);
    y = vector3(r);
    z = [x[1]! * y[2]! - x[2]! * y[1]!, x[2]! * y[0]! - x[0]! * y[2]!, x[0]! * y[1]! - x[1]! * y[0]!];
    if (behaviour & TRANSFORM.mirror) z = z.map((v) => -v);
  }
  if (behaviour & TRANSFORM.nonUniformScale) scale = vector3(r);
  else if (behaviour & TRANSFORM.scale) {
    const s = r.double();
    scale = [s, s, s];
  }
  if (behaviour & TRANSFORM.homogeneous) for (let i = 0; i < 4; i++) w[i] = r.double();
  return [
    x[0]! * scale[0]!, x[1]! * scale[0]!, x[2]! * scale[0]!, w[0]!,
    y[0]! * scale[1]!, y[1]! * scale[1]!, y[2]! * scale[1]!, w[1]!,
    z[0]! * scale[2]!, z[1]! * scale[2]!, z[2]! * scale[2]!, w[2]!,
    t[0]!, t[1]!, t[2]!, w[3]!,
  ];
}

function transformation2d(r: PrcBitReader) {
  const behaviour = r.char();
  if (behaviour & TRANSFORM.translate) vector2(r);
  if (behaviour & TRANSFORM.nonOrtho) {
    vector2(r);
    vector2(r);
  } else if (behaviour & TRANSFORM.rotate) vector2(r);
  if (behaviour & TRANSFORM.nonUniformScale) vector2(r);
  if (behaviour & TRANSFORM.scale) r.double();
  if (behaviour & TRANSFORM.homogeneous) for (let i = 0; i < 3; i++) r.double();
}

function cartesianTransformation(c: Ctx): Matrix4 {
  c.expect(PRC.MISC_CartesianTransformation);
  const m = transformation3d(c.r);
  c.end(PRC.MISC_CartesianTransformation);
  return m;
}

/** A Cartesian or general (16 numbers, column order) transformation, by its type. */
function anyTransformation(c: Ctx): Matrix4 {
  const type = c.r.uint();
  if (type === PRC.MISC_CartesianTransformation) {
    const m = transformation3d(c.r);
    c.end(type);
    return m;
  }
  if (type === PRC.MISC_GeneralTransformation) {
    const m: Matrix4 = [];
    for (let i = 0; i < 16; i++) m.push(c.r.double());
    c.end(type);
    return m;
  }
  throw new Error(`PRC: unknown transformation ${type}`);
}

// ---- Representation items -------------------------------------------------------------------

function itemContent(c: Ctx, type: number): Item {
  const { name: n, graphics } = withGraphics(c);
  return { type, name: n, graphics, localCs: c.r.uint() - 1, tessellation: c.r.uint() - 1, items: [] };
}

/** The context and body (stored from 1) of exact geometry, if the item has some. */
function exactGeometry(r: PrcBitReader): { context: number; body: number } | undefined {
  if (!r.bit()) return undefined;
  return { context: r.uint() - 1, body: r.uint() - 1 };
}

/** A representation item, by its type; `dispatched` when read as "any representation item". */
function representationItem(c: Ctx, dispatched = true): Item & { matrix?: Matrix4 } {
  const r = c.r;
  const type = r.uint();
  const item: Item & { matrix?: Matrix4 } = itemContent(c, type);
  switch (type) {
    case PRC.RI_BrepModel:
      item.exact = exactGeometry(r);
      r.bit(); // closed
      break;
    case PRC.RI_Curve:
    case PRC.RI_Plane:
      exactGeometry(r);
      break;
    case PRC.RI_Direction:
      if (r.bit()) vector3(r);
      vector3(r);
      break;
    case PRC.RI_PointSet: {
      const n = r.uint();
      for (let i = 0; i < n; i++) vector3(r);
      break;
    }
    case PRC.RI_PolyBrepModel:
      r.bit(); // closed
      break;
    case PRC.RI_PolyWire:
      break;
    case PRC.RI_Set: {
      const n = r.uint();
      for (let i = 0; i < n; i++) item.items.push(representationItem(c));
      break;
    }
    case PRC.RI_CoordinateSystem:
      item.matrix = anyTransformation(c);
      break;
    default:
      throw new Error(`PRC: unknown representation item ${type}`);
  }
  c.end(type);
  r.userData();
  if (dispatched) c.end(PRC.RI_RepresentationItem);
  return item;
}

// ---- Markups, views, filters, scene parameters (read to keep in step; not drawn) -------------

function referenceOnBase(c: Ctx) {
  c.expect(PRC.MISC_ReferenceOnPRCBase);
  c.r.uint();
  if (!c.r.bit()) uniqueId(c.r);
  c.r.uint();
  c.end(PRC.MISC_ReferenceOnPRCBase);
}

function referenceData(c: Ctx) {
  const r = c.r;
  const type = r.uint();
  if (type === PRC.MISC_ReferenceOnTopology) {
    r.uint();
    if (r.bit()) {
      if (!r.bit()) uniqueId(r);
      r.uint();
      r.uint();
      const n = r.uint();
      for (let i = 0; i < n; i++) r.uint();
    }
  } else if (type === PRC.MISC_ReferenceOnPRCBase) {
    r.uint();
    if (!r.bit()) uniqueId(r);
    r.uint();
  } else throw new Error(`PRC: unknown reference ${type}`);
  c.end(type);
}

function entityReferenceContent(c: Ctx) {
  withGraphics(c);
  c.r.uint();
  if (c.r.bit()) referenceData(c);
}

function references(c: Ctx) {
  const n = c.r.uint();
  for (let i = 0; i < n; i++) referenceOnBase(c);
}

function markupData(c: Ctx) {
  const r = c.r;
  let n = r.uint();
  for (let i = 0; i < n; i++) {
    c.expect(PRC.MISC_MarkupLinkedItem);
    entityReferenceContent(c);
    if (r.bit()) referenceData(c);
    for (let k = 0; k < 4; k++) r.bit();
    c.end(PRC.MISC_MarkupLinkedItem);
    r.userData();
  }
  n = r.uint();
  for (let i = 0; i < n; i++) {
    c.expect(PRC.MKP_Leader);
    withGraphics(c);
    if (r.bit()) referenceOnBase(c);
    if (r.bit()) referenceOnBase(c);
    r.uint();
    c.end(PRC.MKP_Leader);
    r.userData();
  }
  n = r.uint();
  for (let i = 0; i < n; i++) {
    c.expect(PRC.MKP_Markup);
    withGraphics(c);
    r.uint();
    r.uint();
    references(c);
    references(c);
    r.uint();
    c.end(PRC.MKP_Markup);
    r.userData();
  }
  n = r.uint();
  for (let i = 0; i < n; i++) annotationEntity(c);
}

function annotationEntity(c: Ctx) {
  const r = c.r;
  const type = r.uint();
  withGraphics(c);
  if (type === PRC.MKP_AnnotationItem) referenceOnBase(c);
  else if (type === PRC.MKP_AnnotationSet) {
    const n = r.uint();
    for (let i = 0; i < n; i++) annotationEntity(c);
  } else if (type === PRC.MKP_AnnotationReference) references(c);
  else throw new Error(`PRC: unknown annotation ${type}`);
  c.end(type);
  r.userData();
}

function surfacePlane(c: Ctx) {
  const r = c.r;
  c.expect(PRC.SURF_Plane);
  if (r.bit()) {
    attributes(c);
    name(c);
    r.uint();
  }
  r.uint(); // extend type
  transformation3d(r);
  vector2(r);
  vector2(r);
  for (let i = 0; i < 4; i++) r.double();
  c.end(PRC.SURF_Plane);
}

function light(c: Ctx) {
  const r = c.r;
  const type = r.uint();
  refBase(c);
  for (let i = 0; i < 3; i++) r.uint();
  if (type === PRC.GRAPH_PointLight || type === PRC.GRAPH_SpotLight) {
    vector3(r);
    for (let i = 0; i < 3; i++) r.double();
    if (type === PRC.GRAPH_SpotLight) {
      vector3(r);
      r.double();
      r.double();
    }
  } else if (type === PRC.GRAPH_DirectionalLight) {
    vector3(r);
    if (c.authoring >= 8030) r.double();
  } else if (type !== PRC.GRAPH_AmbientLight) throw new Error(`PRC: unknown light ${type}`);
  c.end(type);
}

function sceneDisplayParameters(c: Ctx) {
  const r = c.r;
  c.expect(PRC.GRAPH_SceneDisplayParameters);
  refBase(c);
  r.bit();
  let n = r.uint();
  for (let i = 0; i < n; i++) light(c);
  if (r.bit()) {
    c.expect(PRC.GRAPH_Camera);
    refBase(c);
    r.bit();
    for (let i = 0; i < 3; i++) vector3(r);
    for (let i = 0; i < 6; i++) r.double();
    c.end(PRC.GRAPH_Camera);
  }
  if (r.bit()) vector3(r);
  n = r.uint();
  for (let i = 0; i < n; i++) surfacePlane(c);
  r.uint();
  r.uint();
  n = r.uint();
  for (let i = 0; i < 2 * n; i++) r.uint();
  if (c.authoring >= 8137) r.bit();
  c.end(PRC.GRAPH_SceneDisplayParameters);
}

function filter(c: Ctx) {
  const r = c.r;
  c.expect(PRC.ASM_Filter);
  refBase(c);
  r.bit();
  r.bit();
  let n = r.uint();
  for (let i = 0; i < n; i++) r.uint();
  r.bit();
  n = r.uint();
  for (let i = 0; i < n; i++) {
    c.expect(PRC.MISC_EntityReference);
    entityReferenceContent(c);
    c.end(PRC.MISC_EntityReference);
    r.userData();
  }
  c.end(PRC.ASM_Filter);
  r.userData();
}

function views(c: Ctx) {
  const r = c.r;
  const count = r.uint();
  for (let v = 0; v < count; v++) {
    c.expect(PRC.MKP_View);
    withGraphics(c);
    references(c);
    surfacePlane(c);
    if (r.bit()) sceneDisplayParameters(c);
    if (c.authoring >= 8137) {
      r.bit();
      r.bit();
      r.bit();
      references(c);
      const n = r.uint();
      for (let i = 0; i < n; i++) filter(c);
    }
    c.end(PRC.MKP_View);
    r.userData();
  }
}

// ---- Tree -----------------------------------------------------------------------------------

function partDefinition(c: Ctx): Part {
  const r = c.r;
  c.expect(PRC.ASM_PartDefinition);
  const { name: n, graphics } = withGraphics(c);
  vector3(r);
  vector3(r);
  const items: Item[] = [];
  const count = r.uint();
  for (let i = 0; i < count; i++) items.push(representationItem(c));
  markupData(c);
  views(c);
  c.end(PRC.ASM_PartDefinition);
  r.userData();
  return { name: n, graphics, items };
}

function fileRef(r: PrcBitReader, index: number): FileRef | null {
  if (index < 0) return null;
  return { index, fileId: r.bit() ? null : uniqueId(r) };
}

function productOccurrence(c: Ctx): Occurrence {
  const r = c.r;
  c.expect(PRC.ASM_ProductOccurrence);
  const { name: n, graphics } = withGraphics(c);
  const part = r.uint() - 1;
  const prototype = fileRef(r, r.uint() - 1);
  const external = fileRef(r, r.uint() - 1);
  const sons: number[] = [];
  const count = r.uint();
  for (let i = 0; i < count; i++) sons.push(r.uint());
  r.char(); // product behaviour
  r.bit(); // unit from the CAD file
  r.double(); // unit
  r.char(); // product information flags
  r.int(); // load status
  const location = r.bit() ? anyTransformation(c) : null;
  const refs = r.uint();
  for (let i = 0; i < refs; i++) {
    c.expect(PRC.MISC_EntityReference);
    entityReferenceContent(c);
    c.end(PRC.MISC_EntityReference);
    r.userData();
  }
  markupData(c);
  views(c);
  if (r.bit()) filter(c);
  const displayFilters = r.uint();
  for (let i = 0; i < displayFilters; i++) filter(c);
  const scenes = r.uint();
  for (let i = 0; i < scenes; i++) sceneDisplayParameters(c);
  c.end(PRC.ASM_ProductOccurrence);
  r.userData();
  return { name: n, graphics, part, prototype, external, sons, location };
}

function readTree(c: Ctx, fs: FileStructure) {
  const r = c.r;
  c.expect(PRC.ASM_FileStructureTree);
  base(c);
  const parts = r.uint();
  for (let i = 0; i < parts; i++) fs.parts.push(partDefinition(c));
  const occurrences = r.uint();
  for (let i = 0; i < occurrences; i++) fs.occurrences.push(productOccurrence(c));
}

// ---- Globals --------------------------------------------------------------------------------

function textureDefinition(c: Ctx) {
  const r = c.r;
  refBase(c);
  r.uint();
  const dimension = r.char();
  const mapping = r.int();
  if (mapping === 3) {
    r.int();
    if (r.bit()) cartesianTransformation(c);
  }
  r.uint();
  let n = r.uint();
  for (let i = 0; i < n; i++) r.double();
  n = r.uint();
  for (let i = 0; i < n; i++) r.char();
  if (r.int() === 3) for (let i = 0; i < 4; i++) r.double();
  if (r.int() !== 0) r.int();
  if (r.int() !== 0) r.int();
  if (r.char() & 0x2) {
    r.int();
    r.double();
  }
  r.int();
  if (dimension > 1) r.int();
  if (dimension > 2) r.int();
  if (r.bit()) {
    c.expect(PRC.GRAPH_TextureTransformation);
    r.bit();
    r.bit();
    if (r.bit()) transformation2d(r);
    c.end(PRC.GRAPH_TextureTransformation);
  }
}

function tessMarkup(c: Ctx) {
  const r = c.r;
  r.bit();
  let n = r.uint();
  for (let i = 0; i < n; i++) r.double();
  n = r.uint();
  for (let i = 0; i < n; i++) r.uint();
  n = r.uint();
  for (let i = 0; i < n; i++) r.string();
  r.string();
  r.char();
}

function fillPattern(c: Ctx) {
  const r = c.r;
  const type = r.uint();
  refBase(c);
  r.uint(); // next pattern
  if (type === PRC.GRAPH_DottingPattern) {
    r.double();
    r.bit();
    r.int();
  } else if (type === PRC.GRAPH_HatchingPattern) {
    const n = r.uint();
    for (let i = 0; i < n; i++) {
      vector2(r);
      vector2(r);
      r.double();
      r.int();
    }
  } else if (type === PRC.GRAPH_SolidPattern) {
    r.bit();
    r.uint();
  } else if (type === PRC.GRAPH_VPicturePattern) {
    r.double();
    r.double();
    c.expect(PRC.TESS_Markup);
    tessMarkup(c);
    c.end(PRC.TESS_Markup);
  } else throw new Error(`PRC: unknown fill pattern ${type}`);
  c.end(type);
  c.end(PRC.GRAPH_FillPattern);
}

function readGlobals(c: Ctx): Globals {
  const r = c.r;
  const g: Globals = { colors: [], materials: [], styles: [], coordinateSystems: [] };
  c.expect(PRC.ASM_FileStructureGlobals);
  base(c);
  let n = r.uint();
  for (let i = 0; i < n; i++) uniqueId(r);
  r.double(); // tessellation chord height ratio
  r.double(); // tessellation angle
  r.string(); // default font family
  n = r.uint();
  for (let i = 0; i < n; i++) {
    r.string();
    r.uint();
    const keys = r.uint();
    for (let k = 0; k < keys; k++) {
      r.uint();
      r.char();
    }
  }
  n = r.uint();
  for (let i = 0; i < n; i++) g.colors.push([r.double(), r.double(), r.double()]);
  n = r.uint();
  for (let i = 0; i < n; i++) {
    c.expect(PRC.GRAPH_Picture);
    base(c);
    for (let k = 0; k < 4; k++) r.uint();
    c.end(PRC.GRAPH_Picture);
  }
  n = r.uint();
  for (let i = 0; i < n; i++) {
    c.expect(PRC.GRAPH_TextureDefinition);
    textureDefinition(c);
    c.end(PRC.GRAPH_TextureDefinition);
  }
  n = r.uint();
  for (let i = 0; i < n; i++) {
    const type = r.uint();
    refBase(c);
    if (type === PRC.GRAPH_Material) {
      r.uint(); // ambient
      const diffuse = r.uint() - 1;
      r.uint(); // emissive
      r.uint(); // specular
      r.double(); // shininess
      r.double(); // ambient alpha
      const alpha = r.double();
      r.double();
      r.double();
      g.materials.push({ diffuse, alpha });
    } else if (type === PRC.GRAPH_TextureApplication) {
      const generic = r.uint() - 1;
      for (let k = 0; k < 3; k++) r.uint();
      g.materials.push({ generic });
    } else throw new Error(`PRC: unknown material ${type}`);
    c.end(type);
  }
  n = r.uint();
  for (let i = 0; i < n; i++) {
    c.expect(PRC.GRAPH_LinePattern);
    refBase(c);
    const lengths = r.uint();
    for (let k = 0; k < lengths; k++) r.double();
    r.double();
    r.bit();
    c.end(PRC.GRAPH_LinePattern);
  }
  n = r.uint();
  for (let i = 0; i < n; i++) {
    c.expect(PRC.GRAPH_Style);
    refBase(c);
    r.double(); // line width
    r.bit(); // vpicture
    r.uint(); // pattern
    const isMaterial = r.bit();
    const colorIndex = r.uint() - 1;
    const transparency = r.bit() ? r.char() : null;
    for (let k = 0; k < 3; k++) if (r.bit()) r.char();
    c.end(PRC.GRAPH_Style);
    g.styles.push({ colorIndex, isMaterial, transparency });
  }
  n = r.uint();
  for (let i = 0; i < n; i++) fillPattern(c);
  n = r.uint();
  for (let i = 0; i < n; i++) {
    const item = representationItem(c, false);
    g.coordinateSystems.push(item.matrix ?? IDENTITY);
  }
  return g;
}

// ---- Tessellation ---------------------------------------------------------------------------

function vertexColors(r: PrcBitReader, count: number): Rgba | null {
  const rgba = r.bit();
  if (r.bit()) return null; // "optimised": reserved, never written
  const width = rgba ? 4 : 3;
  let first: Rgba | null = null;
  for (let i = 0; i < count; i++) {
    if (i > 0 && r.bit()) continue; // same as the previous
    const v: number[] = [];
    for (let k = 0; k < width; k++) v.push(r.char() / 255);
    if (!first) first = [v[0]!, v[1]!, v[2]!, rgba ? v[3]! : 1];
  }
  return first;
}

/** How many vertex colours a face stores: three per triangle, one per fan or strip vertex. */
export function faceVertexCount(flags: number, sizes: number[]): number {
  let n = 0;
  let k = 0;
  for (let bit = 1; bit <= 0x8000; bit <<= 1) {
    if (!(flags & bit)) continue;
    const kind = bit & 0xff ? bit : bit >> FACETESS.textured;
    if (kind === FACETESS.triangle || kind === FACETESS.triangleOneNormal) n += 3 * (sizes[k++] ?? 0);
    else if (kind !== FACETESS.polyface && kind !== FACETESS.polyfaceOneNormal) {
      // The count can only name sizes the face has.
      const count = Math.min(sizes[k++] ?? 0, sizes.length - k);
      for (let i = 0; i < count; i++) n += (sizes[k++] ?? 0) & ~FACETESS.normalSingle;
    }
  }
  return n;
}

function tessFace(c: Ctx): Face {
  const r = c.r;
  c.expect(PRC.TESS_Face);
  const styles: number[] = [];
  let n = r.uint();
  for (let i = 0; i < n; i++) styles.push(r.uint() - 1);
  r.uint(); // start of wire data
  n = r.uint();
  for (let i = 0; i < n; i++) r.uint(); // wire sizes
  const flags = r.uint();
  const start = r.uint();
  const sizes: number[] = [];
  n = r.uint();
  for (let i = 0; i < n; i++) sizes.push(r.uint());
  const textureIndexes = r.uint();
  const vertexColor = r.bit() ? vertexColors(r, faceVertexCount(flags, sizes)) : null;
  if (styles.length > 0) r.uint(); // behaviour
  c.end(PRC.TESS_Face);
  return { styles, flags, start, sizes, textureIndexes, vertexColor };
}

function tess3d(c: Ctx): Tess3d {
  const r = c.r;
  r.bit(); // calculated
  // Every double takes at least two bits, every unsigned integer one.
  let n = r.count(2);
  if (n > MAX_ARRAY) throw new Error('PRC tessellation is too large');
  const coordinates = new Float64Array(n);
  for (let i = 0; i < n; i++) coordinates[i] = r.double();
  r.bit(); // has faces
  if (c.authoring >= 7039) r.bit(); // has loops
  let mustCalculateNormals = false;
  if (c.authoring >= 7047 && r.bit()) {
    mustCalculateNormals = true;
    r.char();
    r.double(); // crease angle
  }
  n = r.uint();
  for (let i = 0; i < n; i++) r.double();
  const normalsStored = !mustCalculateNormals && n > 0;
  n = r.uint();
  for (let i = 0; i < n; i++) r.uint(); // wire indices
  n = r.count(1);
  if (n > MAX_ARRAY) throw new Error('PRC tessellation is too large');
  const indices = new Array<number>(n);
  for (let i = 0; i < n; i++) indices[i] = r.uint();
  const faces: Face[] = [];
  n = r.uint();
  for (let i = 0; i < n; i++) faces.push(tessFace(c));
  n = r.uint();
  for (let i = 0; i < n; i++) r.double(); // texture coordinates
  return { kind: 'faces', coordinates, normalsStored, indices, faces };
}

function wireColorCount(indexes: number[]): number {
  let n = 0;
  for (let i = 0; i < indexes.length; ) {
    // The top four bits are flags (continuous, closing).
    const count = indexes[i]! & 0x0fffffff;
    n += count;
    i += count + 1;
  }
  return n;
}

function readTessellations(c: Ctx, fs: FileStructure) {
  const r = c.r;
  c.expect(PRC.ASM_FileStructureTessellation);
  base(c);
  const count = r.count(1);
  for (let i = 0; i < count; i++) fs.tessellations.push({ kind: 'unread' });
  for (let i = 0; i < count; i++) {
    const type = r.uint();
    if (type === PRC.TESS_3D) fs.tessellations[i] = tess3d(c);
    else if (type === PRC.TESS_3D_Wire) {
      r.bit();
      let n = r.uint();
      for (let k = 0; k < n; k++) r.double();
      n = r.uint();
      const indexes: number[] = [];
      for (let k = 0; k < n; k++) indexes.push(r.uint());
      if (r.bit()) {
        const rgba = r.bit();
        const segments = r.bit();
        const count = wireColorCount(indexes);
        r.bit();
        const colors = segments ? Math.max(0, count - 1) : count;
        for (let k = 0; k < colors; k++) if (k === 0 || !r.bit()) for (let j = 0; j < (rgba ? 4 : 3); j++) r.char();
      }
      fs.tessellations[i] = { kind: 'wire' };
    } else if (type === PRC.TESS_Markup) {
      tessMarkup(c);
      fs.tessellations[i] = { kind: 'markup' };
    } else if (type === PRC.TESS_3D_Compressed) {
      try {
        fs.tessellations[i] = { kind: 'compressed', data: readCompressedTess(r, c.authoring) };
      } catch (err) {
        // The stream cannot be followed past a body it cannot read: those after it are not read either.
        for (let k = i; k < count; k++) fs.tessellations[k] = { kind: 'compressed' };
        throw err;
      }
    } else throw new Error(`PRC: unknown tessellation ${type}`);
    c.end(type);
    c.end(PRC.TESS);
  }
}

// ---- File -----------------------------------------------------------------------------------

/** Starts with "PRC". */
export function isPrc(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0x50 && bytes[1] === 0x52 && bytes[2] === 0x43;
}

interface Header {
  structures: { id: string; offsets: number[] }[];
  modelFile: number;
}

function readHeader(bytes: Uint8Array): Header {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 3;
  const u32 = () => {
    if (at + 4 > bytes.length) throw new Error('PRC header is cut short');
    const v = view.getUint32(at, true);
    at += 4;
    return v;
  };
  const uuid = () => [u32(), u32(), u32(), u32()].join('-');
  u32(); // minimal version for read
  u32(); // authoring version
  uuid();
  uuid();
  const count = u32();
  if (count > 4096) throw new Error('PRC header lists too many file structures');
  const structures: Header['structures'] = [];
  for (let i = 0; i < count; i++) {
    const id = uuid();
    u32(); // reserved
    const n = u32();
    if (n > 64) throw new Error('PRC header lists too many sections');
    const offsets: number[] = [];
    for (let k = 0; k < n; k++) offsets.push(u32());
    structures.push({ id, offsets });
  }
  return { structures, modelFile: u32() };
}

/**
 * The file's decompressed sections: each offset is decompressed once, and all of them together
 * stop at MAX_INFLATED_BYTES (offsets can repeat, and a small stream can expand a thousandfold).
 */
class Sections {
  readonly cache = new Map<number, Uint8Array | null>();
  left = MAX_INFLATED_BYTES;
  readonly problems: string[];
  constructor(problems: string[]) {
    this.problems = problems;
  }
}

/** A section's bits, or null when its offset is missing or its stream is unreadable. */
function section(bytes: Uint8Array, offset: number | undefined, sections: Sections): Uint8Array | null {
  if (offset === undefined || offset >= bytes.length) return null;
  const cached = sections.cache.get(offset);
  if (cached !== undefined) return cached;
  let data: Uint8Array | null = null;
  try {
    data = inflateZlib(bytes, offset, sections.left).data;
    sections.left -= data.length;
  } catch (err) {
    if ((err as Error).message.includes('too large')) sections.problems.push('sections: the decompressed data is too large');
  }
  sections.cache.set(offset, data);
  return data;
}

function readFileStructure(bytes: Uint8Array, id: string, offsets: number[], problems: string[], sections: Sections): FileStructure {
  // The uncompressed file structure header: "PRC", minimal version, authoring version, ids.
  const head = offsets[0] ?? 0;
  const authoring = head + 11 <= bytes.length ? new DataView(bytes.buffer, bytes.byteOffset).getUint32(head + 7, true) : 8137;
  const fs: FileStructure = { id, authoring, globals: { colors: [], materials: [], styles: [], coordinateSystems: [] }, parts: [], occurrences: [], tessellations: [], contexts: [] };
  let schemas: Schemas = new Map();
  const globals = section(bytes, offsets[1], sections);
  if (globals) {
    const r = new PrcBitReader(globals);
    try {
      schemas = readSchemas(r);
      fs.globals = readGlobals(new Ctx(r, schemas, authoring));
    } catch (err) {
      problems.push(`globals: ${(err as Error).message}`);
    }
  }
  const tree = section(bytes, offsets[2], sections);
  if (tree) {
    try {
      readTree(new Ctx(new PrcBitReader(tree), schemas, authoring), fs);
    } catch (err) {
      problems.push(`tree: ${(err as Error).message}`);
    }
  }
  const tessellation = section(bytes, offsets[3], sections);
  if (tessellation) {
    try {
      readTessellations(new Ctx(new PrcBitReader(tessellation), schemas, authoring), fs);
    } catch (err) {
      problems.push(`tessellation: ${(err as Error).message}`);
    }
  }
  const geometry = section(bytes, offsets[4], sections);
  if (geometry) {
    const c = new Ctx(new PrcBitReader(geometry), schemas, authoring);
    const input: BrepInput = { r: c.r, attributes: () => attributes(c), name: () => name(c), end: (t) => c.end(t), transformation3d: () => transformation3d(c.r) };
    try {
      c.expect(PRC.ASM_FileStructureGeometry);
      base(c);
      fs.contexts = readExactGeometry(input, fs.contexts);
    } catch (err) {
      problems.push(`geometry: ${(err as Error).message}`);
    }
  }
  return fs;
}

interface ModelFile {
  unitInMm: number | null;
  roots: { fileId: string; index: number }[];
}

function readModelFile(data: Uint8Array): ModelFile {
  const r = new PrcBitReader(data);
  const schemas = readSchemas(r);
  const c = new Ctx(r, schemas, 8137);
  c.expect(PRC.ASM_ModelFile);
  base(c);
  r.bit(); // unit from the CAD file
  const unit = r.double();
  const roots: ModelFile['roots'] = [];
  const n = r.uint();
  for (let i = 0; i < n; i++) {
    const fileId = uniqueId(r);
    const index = r.uint() - 1;
    r.bit(); // active
    roots.push({ fileId, index });
  }
  return { unitInMm: Number.isFinite(unit) && unit > 0 ? unit : null, roots };
}

// ---- Scene ----------------------------------------------------------------------------------

/** A tessellation's triangles, by style (-1 for "the body's own"), as vertex numbers. */
export function faceTriangles(tess: Tess3d, inherited: number): { byStyle: Map<number, number[]>; byColor: Map<string, { color: Rgba; triangles: number[] }>; unreadFaces: number } {
  const byStyle = new Map<number, number[]>();
  const byColor = new Map<string, { color: Rgba; triangles: number[] }>();
  let unreadFaces = 0;
  const idx = tess.indices;
  const vertexCount = tess.coordinates.length / 3;
  for (const face of tess.faces) {
    const add = (entity: number, a: number, b: number, c: number) => {
      const va = a / 3;
      const vb = b / 3;
      const vc = c / 3;
      if (!(va < vertexCount && vb < vertexCount && vc < vertexCount)) return;
      const style = face.styles.length === 0 ? inherited : face.styles.length === 1 ? face.styles[0]! : (face.styles[entity] ?? inherited);
      if (face.styles.length === 0 && face.vertexColor) {
        const key = face.vertexColor.join(',');
        const entry = byColor.get(key) ?? { color: face.vertexColor, triangles: [] };
        entry.triangles.push(va, vb, vc);
        byColor.set(key, entry);
        return;
      }
      const list = byStyle.get(style) ?? [];
      list.push(va, vb, vc);
      byStyle.set(style, list);
    };
    if (face.flags & (FACETESS.polyface | FACETESS.polyfaceOneNormal | (FACETESS.polyface << 8) | (FACETESS.polyfaceOneNormal << 8))) {
      // Polyface data is "not used" by the specification, so its length is unknown.
      unreadFaces++;
      continue;
    }
    let p = face.start;
    let k = 0;
    let entity = 0;
    const normal = tess.normalsStored ? 1 : 0;
    const texture = (bit: number) => (bit > 0xff ? face.textureIndexes : 0);
    // A vertex: [normal], texture indices, point; returns the point index.
    const vertex = (withNormal: number, tex: number) => {
      p += withNormal + tex;
      return idx[p++] ?? Infinity;
    };
    for (let bit = 1; bit <= 0x8000; bit <<= 1) {
      if (!(face.flags & bit)) continue;
      const kind = bit & 0xff ? bit : bit >> FACETESS.textured;
      const tex = texture(bit);
      if (kind === FACETESS.triangle || kind === FACETESS.triangleOneNormal) {
        const count = face.sizes[k++] ?? 0;
        // Past the end of the indices every triangle would be dropped: stop there.
        for (let t = 0; t < count && p < idx.length; t++, entity++) {
          let a: number, b: number, c: number;
          if (kind === FACETESS.triangle) {
            a = vertex(normal, tex);
            b = vertex(normal, tex);
            c = vertex(normal, tex);
          } else {
            p += normal;
            a = vertex(0, tex);
            b = vertex(0, tex);
            c = vertex(0, tex);
          }
          add(entity, a, b, c);
        }
        continue;
      }
      const count = Math.min(face.sizes[k++] ?? 0, face.sizes.length - k);
      const oneNormal = kind === FACETESS.fanOneNormal || kind === FACETESS.stripOneNormal;
      const isFan = kind === FACETESS.fan || kind === FACETESS.fanOneNormal;
      for (let s = 0; s < count; s++, entity++) {
        const size = face.sizes[k++] ?? 0;
        const n = Math.min(size & ~FACETESS.normalSingle, Math.max(0, idx.length - p));
        const single = oneNormal && (size & FACETESS.normalSingle) !== 0;
        if (single) p += normal;
        const points: number[] = [];
        for (let v = 0; v < n; v++) points.push(vertex(single ? 0 : normal, tex));
        for (let v = 0; v + 2 < n; v++) {
          if (isFan) add(entity, points[0]!, points[v + 1]!, points[v + 2]!);
          else if (v % 2 === 0) add(entity, points[v]!, points[v + 1]!, points[v + 2]!);
          else add(entity, points[v + 1]!, points[v]!, points[v + 2]!);
        }
      }
    }
  }
  return { byStyle, byColor, unreadFaces };
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));

function styleColor(g: Globals, styleIndex: number): Rgba {
  const style = g.styles[styleIndex];
  if (!style) return DEFAULT_COLOR;
  // Colour indices point into the flat array of red, green and blue numbers, so they step by 3.
  const color = (index: number) => g.colors[index % 3 === 0 && index / 3 < g.colors.length ? index / 3 : index];
  let rgb: number[] | undefined;
  let alpha = 1;
  if (style.isMaterial) {
    let material = g.materials[style.colorIndex];
    if (material?.generic !== undefined) material = g.materials[material.generic];
    if (material?.diffuse !== undefined) {
      rgb = color(material.diffuse);
      alpha = material.alpha ?? 1;
    }
  } else rgb = color(style.colorIndex);
  if (style.transparency !== null) alpha = style.transparency / 255;
  if (!rgb) return DEFAULT_COLOR;
  return [clamp01(rgb[0]!), clamp01(rgb[1]!), clamp01(rgb[2]!), clamp01(alpha)];
}

/** The style an entity ends up with, given what it inherits: the father's wins when it says so. */
interface Inherited {
  style: number;
  fatherWins: boolean;
}

function inherit(from: Inherited, g: Graphics): Inherited {
  if (from.fatherWins || g.style < 0) return from;
  return { style: g.style, fatherWins: (g.behaviour & GRAPHICS.fatherHeritColor) !== 0 && !(g.behaviour & GRAPHICS.sonHeritColor) };
}

const hidden = (g: Graphics) => !(g.behaviour & GRAPHICS.show) || (g.behaviour & GRAPHICS.removed) !== 0;

/** The meshes of a PRC file: every visible body with a tessellation, placed and coloured. */
/** The file structures as read, for tools and tests that look below the scene. */
export function readPrcStructures(bytes: Uint8Array) {
  const header = readHeader(bytes);
  const problems: string[] = [];
  const sections = new Sections(problems);
  return { structures: header.structures.map((s) => readFileStructure(bytes, s.id, s.offsets, problems, sections)), problems };
}

export function parsePrc(bytes: Uint8Array): MeshScene & { problems: string[] } {
  if (!isPrc(bytes)) throw new Error('Not a PRC file');
  const header = readHeader(bytes);
  const problems: string[] = [];
  const sections = new Sections(problems);
  const structures = header.structures.map((s) => readFileStructure(bytes, s.id, s.offsets, problems, sections));
  const byId = new Map(structures.map((s) => [s.id, s]));
  let model: ModelFile = { unitInMm: null, roots: [] };
  const modelData = section(bytes, header.modelFile, sections);
  if (modelData) {
    try {
      model = readModelFile(modelData);
    } catch (err) {
      problems.push(`model file: ${(err as Error).message}`);
    }
  }

  const parts: MeshPart[] = [];
  // Each compressed tessellation is rebuilt once, however many times it is placed.
  const rebuiltMeshes = new Map<CompressedTess, RebuiltMesh | null>();
  const rebuilt = (data: CompressedTess) => {
    if (!rebuiltMeshes.has(data)) {
      try {
        rebuiltMeshes.set(data, rebuildCompressedMesh(data));
      } catch (err) {
        problems.push(`compressed tessellation: ${(err as Error).message}`);
        rebuiltMeshes.set(data, null);
      }
    }
    return rebuiltMeshes.get(data)!;
  };
  let counts = { exact: 0, exactFaces: 0, compressed: 0, wires: 0, unreadable: 0, hidden: 0 };
  let respectVisibility = true;
  const isHidden = (g: Graphics) => {
    if (!respectVisibility || !hidden(g)) return false;
    counts.hidden++;
    return true;
  };

  /** A body of exact geometry, tessellated face by face. Faces that cannot be drawn are counted. */
  const exactMeshes = new Map<Body, { positions: Float32Array; indices: Uint32Array; failed: number } | null>();
  // A face is tessellated once however many shells name it (a file can name one costly face many times).
  const faceMeshes = new Map<Face3d, { reversed: ReturnType<typeof tessellateFace> | Error | null; forward: ReturnType<typeof tessellateFace> | Error | null }>();
  const faceMesh = (face: Face3d, reversed: boolean) => {
    let entry = faceMeshes.get(face);
    if (!entry) faceMeshes.set(face, (entry = { reversed: null, forward: null }));
    const key = reversed ? 'reversed' : 'forward';
    let mesh = entry[key];
    if (!mesh) {
      try {
        mesh = tessellateFace(face, reversed);
      } catch (err) {
        mesh = err as Error;
      }
      entry[key] = mesh;
    }
    if (mesh instanceof Error) throw mesh;
    return mesh;
  };
  const drawExact = (fs: FileStructure, item: Item, placed: Matrix4, style: Inherited, label: string, out: MeshPart[]) => {
    const body = fs.contexts[item.exact!.context]?.bodies[item.exact!.body];
    if (!body || body.kind !== 'brep') {
      if (!body || body.kind !== 'wire') counts.exact++;
      else counts.wires++;
      return;
    }
    if (!exactMeshes.has(body)) {
      const positions: number[] = [];
      const indices: number[] = [];
      let failed = 0;
      for (const shell of body.shells) {
        for (const { face, orientation } of shell.faces) {
          try {
            const mesh = faceMesh(face, orientation === 0);
            const base = positions.length / 3;
            positions.push(...mesh.positions);
            for (const i of mesh.triangles) indices.push(base + i);
          } catch (err) {
            failed++;
            if (!(err instanceof UnsupportedGeometry)) problems.push(`exact geometry: ${(err as Error).message}`);
          }
        }
      }
      exactMeshes.set(body, indices.length ? { positions: Float32Array.from(positions), indices: Uint32Array.from(indices), failed } : null);
      counts.exactFaces += failed;
    }
    const mesh = exactMeshes.get(body);
    if (!mesh) {
      counts.exact++;
      return;
    }
    if (!room(mesh.positions.length)) return;
    out.push({ name: item.name || label, positions: transformPositions(mesh.positions, placed), indices: mesh.indices, color: styleColor(fs.globals, style.style) });
  };

  const drawItem = (fs: FileStructure, item: Item, matrix: Matrix4, from: Inherited, label: string, out: MeshPart[]) => {
    if (isHidden(item.graphics)) return;
    const cs = item.localCs >= 0 ? fs.globals.coordinateSystems[item.localCs] : undefined;
    const placed = cs ? multiply(matrix, cs) : matrix;
    const style = inherit(from, item.graphics);
    if (item.type === PRC.RI_Set) {
      for (const child of item.items) drawItem(fs, child, placed, style, label, out);
      return;
    }
    if (item.type === PRC.RI_CoordinateSystem || item.type === PRC.RI_Direction || item.type === PRC.RI_PointSet) return;
    const tess = item.tessellation >= 0 ? fs.tessellations[item.tessellation] : undefined;
    if (!tess && item.exact) {
      drawExact(fs, item, placed, style, label, out);
      return;
    }
    if (!tess) {
      if (item.type === PRC.RI_BrepModel) counts.exact++;
      else if (item.type === PRC.RI_Curve || item.type === PRC.RI_PolyWire) counts.wires++;
      return;
    }
    if (tess.kind === 'wire' || tess.kind === 'markup') {
      counts.wires++;
      return;
    }
    if (tess.kind === 'compressed') {
      const mesh = tess.data ? rebuilt(tess.data) : null;
      if (!mesh || !tess.data) {
        counts.compressed++;
        return;
      }
      if (!room(mesh.positions.length)) return;
      const positions = transformPositions(Float32Array.from(mesh.positions), placed);
      const byStyle = new Map<number, number[]>();
      triangleStyles(tess.data).forEach((v, t) => {
        // 0: no style of its own, the body's (or an ancestor's when it wins).
        const s = v > 0 && !style.fatherWins ? v - 1 : style.style;
        const list = byStyle.get(s) ?? [];
        list.push(mesh.triangles[t * 3]!, mesh.triangles[t * 3 + 1]!, mesh.triangles[t * 3 + 2]!);
        byStyle.set(s, list);
      });
      for (const [styleIndex, triangles] of byStyle) out.push({ name: item.name || label, positions, indices: Uint32Array.from(triangles), color: styleColor(fs.globals, styleIndex) });
      return;
    }
    if (tess.kind === 'unread') {
      counts.unreadable++;
      return;
    }
    if (!room(tess.coordinates.length)) return;
    const { byStyle, byColor, unreadFaces } = faceTriangles(tess, style.style);
    if (unreadFaces) counts.unreadable++;
    const positions = transformPositions(Float32Array.from(tess.coordinates), placed);
    const name = item.name || label;
    for (const [styleIndex, triangles] of byStyle) {
      // A face's own style gives way to the body's when an ancestor's colour wins.
      const color = styleColor(fs.globals, style.fatherWins ? style.style : styleIndex);
      out.push({ name, positions, indices: Uint32Array.from(triangles), color });
    }
    for (const { color, triangles } of byColor.values()) out.push({ name, positions, indices: Uint32Array.from(triangles), color });
  };

  let placements = 0;
  let placedCoordinates = 0;
  /** Whether a copy of `n` more coordinates fits in the scene. */
  const room = (n: number) => {
    if (placedCoordinates + n > MAX_PLACED_COORDINATES) {
      if (placedCoordinates <= MAX_PLACED_COORDINATES) problems.push('scene: too many placed vertices; the rest are not drawn');
      placedCoordinates = MAX_PLACED_COORDINATES + 1;
      return false;
    }
    placedCoordinates += n;
    return true;
  };
  const drawOccurrence = (fs: FileStructure, index: number, matrix: Matrix4, from: Inherited, depth: number, out: MeshPart[]) => {
    const o = fs.occurrences[index];
    if (!o || depth > 64) return;
    if (++placements > MAX_PLACEMENTS) {
      if (placements === MAX_PLACEMENTS + 1) problems.push('tree: too many placed occurrences; the rest are not drawn');
      return;
    }
    if (isHidden(o.graphics)) return;
    const placed = o.location ? multiply(matrix, o.location) : matrix;
    const style = inherit(from, o.graphics);
    // A part and sons of its own, else those of its prototype (which may be in another file structure).
    let partFs = fs;
    let part = o.part;
    let sons = o.sons;
    let sonsFs = fs;
    let proto = o.prototype;
    let protoFs = fs;
    for (let hops = 0; proto && hops < 64 && (part < 0 || sons.length === 0); hops++) {
      const target = proto.fileId === null ? protoFs : byId.get(proto.fileId);
      const p = target?.occurrences[proto.index];
      if (!target || !p) break;
      if (part < 0 && p.part >= 0) {
        part = p.part;
        partFs = target;
      }
      if (sons.length === 0 && p.sons.length > 0) {
        sons = p.sons;
        sonsFs = target;
      }
      proto = p.prototype;
      protoFs = target;
    }
    const definition = part >= 0 ? partFs.parts[part] : undefined;
    if (definition && !isHidden(definition.graphics)) {
      const partStyle = inherit(style, definition.graphics);
      for (const item of definition.items) drawItem(partFs, item, placed, partStyle, o.name || definition.name, out);
    }
    for (const son of sons) drawOccurrence(sonsFs, son, placed, style, depth + 1, out);
    if (o.external) {
      const target = o.external.fileId === null ? fs : byId.get(o.external.fileId);
      if (target) drawOccurrence(target, o.external.index, placed, style, depth + 1, out);
    }
  };

  const draw = () => {
    const out: MeshPart[] = [];
    const start: Inherited = { style: -1, fatherWins: false };
    const roots = model.roots.filter((root) => byId.get(root.fileId)?.occurrences[root.index]);
    if (roots.length) for (const root of roots) drawOccurrence(byId.get(root.fileId)!, root.index, IDENTITY, start, 0, out);
    else {
      // No usable model file: the occurrences nobody names as a son are the roots.
      for (const fs of structures) {
        const sons = new Set(fs.occurrences.flatMap((o) => o.sons));
        fs.occurrences.forEach((_, i) => {
          if (!sons.has(i)) drawOccurrence(fs, i, IDENTITY, start, 0, out);
        });
        // No tree at all: each part once, where it stands.
        if (!fs.occurrences.length) for (const part of fs.parts) for (const item of part.items) drawItem(fs, item, IDENTITY, inherit(start, part.graphics), part.name, out);
      }
    }
    return out;
  };

  parts.push(...draw());
  if (!parts.length && counts.hidden > 0) {
    // Everything hidden: some writers leave the "show" bit clear throughout; show it all rather than nothing.
    respectVisibility = false;
    placements = 0;
    placedCoordinates = 0;
    counts = { exact: 0, exactFaces: 0, compressed: 0, wires: 0, unreadable: 0, hidden: 0 };
    exactMeshes.clear();
    parts.push(...draw());
  }
  const skipped: Skipped[] = [];
  if (counts.exact) skipped.push({ kind: 'exact', count: counts.exact });
  if (counts.exactFaces) skipped.push({ kind: 'exactFaces', count: counts.exactFaces });
  if (counts.compressed) skipped.push({ kind: 'compressed', count: counts.compressed });
  if (counts.wires) skipped.push({ kind: 'wires', count: counts.wires });
  if (counts.unreadable) skipped.push({ kind: 'unreadable', count: counts.unreadable });
  return { parts, unitsInMetres: model.unitInMm === null ? null : model.unitInMm / 1000, skipped, problems };
}
