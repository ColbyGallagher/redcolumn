import { msg } from '@nb/i18n';
import { lazy } from '../i18n/lazy';
import {
  align,
  hasVector,
  mirrorVector,
  pictureSegments,
  setVectorPainter,
  cropImage,
  cropOf,
  mirrorCrop,
  uncropImage,
  unrotate,
  centerOnPage,
  matchSize,
  boundsOf,
  canOffset,
  canResizeAngle,
  canResizeLength,
  canResizeSegment,
  canExplode,
  canJoin,
  canReverse,
  canCloud,
  reversedMarkup,
  explodeSegments,
  joinPaths,
  bulgeMidpoint,
  eraseStroke,
  calloutKneeForSide,
  calloutKneeIndices,
  boxForTextArea,
  boxShapeOf,
  calloutLanding,
  calloutLeaders,
  calloutPoints,
  calloutRelocateKneeForTip,
  calloutSideForPoint,
  calloutStackedKnees,
  contentBox,
  isCalloutKnee,
  isCalloutTip,
  nearestPointOnCloud,
  reattachCloudLeader,
  snapCalloutKnee,
  bulgeToCubic,
  CLICK_SHAPES,
  curveHandles,
  type CubicCurve,
  DEFAULT_STYLES,
  drawMarkup,
  drawSelection,
  distribute,
  flip,
  isImageType,
  ROTATABLE,
  BOX_OPPOSITE,
  handlePositions,
  hitTest,
  markupSegments,
  insidePolygon,
  insideRect,
  touchesPolygon,
  touchesRect,
  isMeasureKind,
  isTextType,
  lineRects,
  markupLabel,
  markupLines,
  TYPE_INFO,
  multiplyOffsets,
  offsetCopies,
  offsetDistance,
  onImageLoad,
  paintedStyle,
  resolveStamp,
  restack,
  selectRange,
  stampAspect,
  stampColor,
  shapeBounds,
  moved,
  circleBox,
  polarPoint,
  segmentPolar,
  DIMENSION_FONT_PX,
  shapeDimensionAt,
  shapeDimensions,
  type ShapeDimension,
  type Geometry,
  type Alignment,
  type Axis,
  threadReplies,
  type LinkFacet,
  type Markup,
  type MarkupDocument,
  type MarkupStyle,
  type MarkupType,
  type Point,
  type SignatureInfo,
  type StampDef,
  type TakeoffFacet,
  wordAt,
  type WordBox,
  type StoredLink,
  edgesOf,
  markupBounds,
  dimensionLine,
  labelHandles,
  labelMoveKnob,
  labelHit,
  segmentCount,
  segmentLabelHit,
  segmentLabels,
  markupSnapPoints,
  rotateHandle,
  scaledAbout,
  rotatePoint,
  rotationCentre,
  calloutLeadersKept,
  turnedTo,
  turnedPoints,
  TURNED_BY_POINTS,
  transformMarkup,
  itemsFrom,
  markerSize,
  removeCountItems,
  splitCount,
  type Affine as MarkupAffine,
  type Rect,
  type Attachment,
  newTable,
  CELL_STYLE_KEYS,
  clearTableFormats,
  formatTableCells,
  tableCellStyle,
  type CellFormat,
  mergeTableCells,
  moveTableLine,
  splitTableCell,
  tableCellAt,
  tableLineAt,
  tableOf,
  tableRange,
  tableRegion,
  tableRegionRect,
  type TableLine,
  anchorsOf,
  canConnect,
  FLOW_SHAPES,
  relinkCopies,
  addBend,
  connectorLabel,
  moveSegment,
  removeSegment,
  routeConnector,
  routeHandles,
  editableRoute,
  type ConnectorLinks,
  type ManualRoute,
  type FlowShapeKind,
  type Side,
  type ToolSequence,
} from '@nb/markup';
import { arcPoints, arcSplit, bulgeThrough, bulgeThroughPoint, smoothBulgesAt, dynamicFill, scanFill, gapToPoints, type GrayImage, expandArcs, formatElevation, formatLength, measureLabel, METERS_PER_UNIT, parseLength, pageLengthFor, pathLength, pickVectorCandidates, realLengthAlong, SnapIndex, betterSnap, track, type ManualQuantity, type MeasureKind, type Scale, type Slope, type Snap, type SnapKind, type Tracked, type TrackPathKind, type TrackPoint, type VectorPickCandidate, type VectorPickKind, type VectorPickResult } from '@nb/measure';
import { vectorPictures } from './vectorPictures';
import { nextStampNumber, numberTemplate } from './sequence';
import { pageGray, scanFillPrefs, scanScale } from './pageGray';
import type { PdfDocument } from '@nb/pdf-core';
import { hasReplyFacet } from '../review/facets';
import { gridSpacingPoints, settings } from '../settings/settings';
import type { PagePoint, TileViewer, ViewerOverlay } from '../viewer/TileViewer';
import { applyAffine, type Affine } from '../viewer/affine';
import { drawGroupBox, groupAffine, groupFrame, groupHandleAt, onGroupOutline, type GroupFrame, type GroupHandle } from './groupBox';
import { toolFieldsPatch, type ToolFields } from './selectionFormat';
import { hasFacet } from '../review/facets';
import { markupName, cadToolName, otherToolName } from '../i18n/names';
import { cadClick, cadPickTarget, cadPreview, cadPrompt, isCadTool, type CadChanges, type CadContext, type CadPick, type CadTool } from './cadTools';
import { screenMarkup } from './measureLabels';
import { pickAsForOrigin, type PickOrigin } from './pickLineOrigin';
import { applyMeasureOverride, type MeasureUnitOverride } from '../measure/measureUnits';

/** A CAD Modify tool in use: its page, the points picked so far, and where the pointer is. */
type CadSession = { tool: CadTool; pageIndex: number; picks: CadPick[]; hover: Point | null; shift: boolean };

/**
 * `calibrate` draws a temporary line whose real length the user then enters. `labelRegion` draws a
 * box around title-block text to read page labels from (it makes no markup). `lasso` selects the
 * markups inside a free-form outline; `painter` (Format Painter) copies one markup's look onto
 * the markups clicked next.
 */
export type Tool = 'select' | MarkupType | 'calibrate' | 'calibrateElevation' | 'labelRegion' | 'lasso' | 'painter' | 'cloudPlus' | 'eraser' | 'offset' | 'cutout' | 'viewport' | 'dynamicFill' | 'pickLine' | 'visualSearch' | 'cropArea' | 'cropImage' | 'eraseContent' | 'selectText' | 'editText' | 'formField' | 'pan' | 'zoomBox' | 'dynamicZoom' | 'snapshot' | 'cutContent' | 'scaleLength' | 'matchLine' | 'stitchRegion' | 'stitchPolygon' | 'stitchMove' | 'portalPolygon' | 'printWindow' | CadTool;

/** Tools that draw a markup (not select, calibrate, a label region, lasso or format painter). */
export const isMarkupTool = (t: Tool): t is MarkupType => !OTHER_TOOLS.has(t) && !isCadTool(t);

/** Tools that do not draw a markup, apart from the CAD tools (their names: `otherToolName`). */
export type OtherTool = Exclude<Tool, MarkupType | CadTool>;
const OTHER_TOOLS: ReadonlySet<string> = new Set(Object.keys({ select: true, calibrate: true, calibrateElevation: true, labelRegion: true, lasso: true, painter: true, cloudPlus: true, eraser: true, offset: true, cutout: true, viewport: true, dynamicFill: true, pickLine: true, visualSearch: true, cropArea: true, cropImage: true, eraseContent: true, selectText: true, editText: true, formField: true, snapshot: true, cutContent: true, scaleLength: true, matchLine: true, stitchRegion: true, stitchPolygon: true, portalPolygon: true, stitchMove: true, pan: true, zoomBox: true, dynamicZoom: true, printWindow: true } satisfies Record<OtherTool, true>));

/** Region tools that also take a polygon: press-and-drag is a box, clicking corners outlines a polygon. Only Snapshot's box snaps; the corners of an outline snap for all. */
const POLYGON_REGION_TOOLS: ReadonlySet<Tool> = new Set<Tool>(['snapshot', 'eraseContent', 'cutContent']);
/** Tools that pick out an area of the page (drawn as a plain box, snapped only for Snapshot). */
const REGION_TOOLS: ReadonlySet<Tool> = new Set<Tool>(['labelRegion', 'viewport', 'visualSearch', 'cropArea', 'cropImage', 'eraseContent', 'formField', 'snapshot', 'cutContent', 'stitchRegion', 'printWindow']);

/** A portal (Experimental) as outlined on its linked pages. */
export interface PortalGuide {
  name: string;
  points: Point[];
  pages: number[];
}

/** Hand-placed match lines and stitch regions, drawn while the Stitching panel is open. */
export interface StitchGuides {
  lines: { id: string; pageIndex: number; p0: Point; p1: Point; contentSide: 1 | -1; name: string; paired: boolean; problem?: boolean }[];
  regions: Record<number, Point[]>;
  selected?: string | null;
}

/**
 * A model or CAD file laid over sheets while the Geospatial panel aligns it. It is placed in a
 * "world" (a sheet's own page space, or a stitched view's space); each layer is a sheet with the
 * model drawn on it in page space and the sheet's page → world map. Alignment pairs are in world
 * space. `mode` says what a press on a sheet does: drag the model ('move'), or pick a point on the
 * model ('pickModel') or on the drawing ('pickPage').
 */
export interface GeoOverlay {
  layers: { pageIndex: number; paths: Point[][]; points: Point[]; bounds: Point[]; toWorld: Affine; fromWorld: Affine }[];
  pairs: { model?: Point; page?: Point }[];
  mode: 'none' | 'move' | 'pickModel' | 'pickPage';
  /** Draw each layer only inside its bounds (stitched sheets overlap at their match lines). */
  clip?: boolean;
}

/** A form field's widget, for clicking to fill it in. */
export interface FormWidgetHit {
  name: string;
  pageIndex: number;
  rect: PageRect;
  /** Check box and radio widgets: the value this one stands for. */
  onValue?: string;
  readOnly: boolean;
}

/** A tool's name in menus and tooltips. */
export function toolLabel(tool: Tool): string {
  return isMarkupTool(tool) ? markupName(tool) : isCadTool(tool) ? cadToolName(tool) : otherToolName(tool);
}

/** Screen pixels within which a click hits a markup or handle. */
const HIT_PX = 5;
/** Screen radius within which the cursor snaps to drawing geometry. */
/** Snap radius in screen pixels (Preferences › Grid & Snap › Sensitivity). */
const snapPx = () => settings.get().snapSensitivity;

/** The kinds of drawing geometry Snap to Content snaps to. */
function snapKinds(): Set<SnapKind> {
  const s = settings.get();
  const kinds = new Set<SnapKind>();
  if (s.snapEndpoints) kinds.add('endpoint');
  if (s.snapIntersections) kinds.add('intersection');
  if (s.snapMidpoints) kinds.add('midpoint');
  if (s.snapLines) kinds.add('nearest');
  if (s.snapCenters) kinds.add('center');
  if (s.snapQuadrants) kinds.add('quadrant');
  if (s.snapGeoCenters) kinds.add('geocenter');
  if (s.snapPerpendicular) kinds.add('perpendicular');
  if (s.snapTangent) kinds.add('tangent');
  if (s.snapApparent) kinds.add('apparent');
  return kinds;
}
/** On-screen radius of cloud arcs when the cloud is drawn. */
const CLOUD_ARC_PX = 8;
/** On-screen size of count markers / dimension ticks, and of measurement labels, at creation. */
const MARKER_PX = 5;
/** A new measurement's marker (its arrows are twice this) and text, in page points whatever the zoom, so they all match. */
const MEASURE_MARKER_PT = 5;
const MEASURE_TEXT_PT = 11;
const LABEL_PX = 11;
/** Default size of a text box placed with a click instead of a drag. */
const TEXT_BOX = { w: 160, h: 40 };
/** On-screen size of a sticky note icon when placed. */
const NOTE_PX = 22;
/** On-screen width of a stamp placed with a click. */
const STAMP_PX = 200;
/** On-screen size of a legend placed with a click. */
const LEGEND_PX = { w: 280, h: 150 };
/** On-screen size of one cell of a table placed with a click. */
const TABLE_CELL_PX = { w: 90, h: 26 };
/** On-screen size of a flag label placed with a click. */
const FLAG_LABEL_PX = { w: 150, h: 30 };
/** On-screen radius of the eraser, by size. */
const ERASER_PX = { small: 5, medium: 10, large: 20 } as const;
/** CAD-style crosshair with a centred pickbox square (32×32, hotspot at 15, 15). */
const PICKBOX_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' width='32' height='32' viewBox='0 0 32 32'>" +
  "<g fill='none' stroke='#fff' stroke-opacity='0.85' stroke-width='2.5'>" +
  "<path d='M1 15.5h29M15.5 1v29'/>" +
  "<rect x='11.5' y='11.5' width='8' height='8'/>" +
  '</g>' +
  "<g fill='none' stroke='#111' stroke-width='1'>" +
  "<path d='M1 15.5h29M15.5 1v29'/>" +
  "<rect x='11.5' y='11.5' width='8' height='8'/>" +
  '</g>' +
  '</svg>';
/** Default cursor in Select mode when the pickbox cursor preference is enabled. */
export const PICKBOX_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(PICKBOX_SVG)}") 15 15, crosshair`;
/** Screen distance within which a text markup drag picks up a word. */
const TEXT_REACH_PX = 6;
/** A new callout's box (points) and the on-screen length of its leader's landing. */
const CALLOUT_BOX = { w: 140, h: 36 };
const CALLOUT_LANDING_PX = 14;

/** Sizes a new callout's points so its text has `CALLOUT_BOX` of room, whatever the box's shape. */
function placeCallout(m: Markup, tip: Point, at: Point, landing: number, right?: boolean): Markup {
  const { w, h } = boxForTextArea(m, CALLOUT_BOX.w, CALLOUT_BOX.h);
  m.points = calloutPoints(tip, at, w, h, landing, right);
  return m;
}
/** On-screen width of an image placed with a click instead of a drag. */
const IMAGE_PX = 240;
/** Drag distance (screen px) that turns a click into a drag. */
const DRAG_PX = 4;
const CALIBRATE_STYLE: MarkupStyle = { stroke: '#2563eb', fill: null, width: 1, opacity: 1 };
const MATCH_LINE_STYLE: MarkupStyle = { stroke: '#dc2626', fill: null, width: 2, opacity: 1, dash: 'dashed' };
const REGION_STYLE: MarkupStyle = { stroke: '#2563eb', fill: '#2563eb', width: 1, opacity: 1, fillOpacity: 0.08, dash: 'dashed' };

/**
 * A tool's stored markups moved so their bounds are centred on `at`, where a click there places
 * them: the whole geometry moves (curve handles, cut-outs, ...), not only the points.
 */
export function templateAt(template: readonly Markup[], at: Point): Markup[] {
  const b = boundsOf(template.flatMap((m) => m.points));
  const dx = at[0] - (b.x + b.w / 2);
  const dy = at[1] - (b.y + b.h / 2);
  return template.map((m) => ({ ...m, ...moved(m, dx, dy) }));
}

/** A finished count or open line being continued: new points go into the stored markup, one undo step each. */
type ResumeState = { id: string; base: number; origin: Point };

/** Counts and open click-by-click paths (a polylength, a polyline) can be resumed; closed shapes and fixed-point ones cannot. */
export function canResume(m: Markup): boolean {
  const info = TYPE_INFO[m.type];
  return info.draw === 'click' && !info.closed && info.handles === 'vertices' && !info.click?.fixed && m.points.length > 0 && !['angle', 'arc', 'arcLength'].includes(m.type);
}

/**
 * Ctrl+drag while placing points: the vertex just placed at `down` ends segment `segment`, which bends
 * live to pass through the pointer. The pointer is the arc's middle (as when Alt-dragging a segment
 * knob), so the segment's bulge is `bulgeThrough(from, vertex, pointer)`; releasing keeps it. A press
 * that never moves beyond the drag threshold stays a plain (Ctrl-)click with a straight segment.
 */
interface MultiCurve {
  segment: number;
  from: Point;
  /** The button is still down. */
  active: boolean;
}

type Gesture =
  /** Dragging one end (`end` 0 or 1) of a hand-placed match line. */
  | { kind: 'guideEnd'; id: string; end: 0 | 1; from: Point }
  /** Move Sheet: dragging a stitched sheet; `start` is where the drag began in the view's world space. */
  | { kind: 'stitchMove'; start: Point }
  /** Dragging the Geospatial panel's model across the page. */
  | { kind: 'geoMove'; start: Point; dx: number; dy: number; pageIndex: number }
  /** Drag-to-draw shapes (line, rectangle, pen, ...). */
  | { kind: 'draw'; markup: Markup }
  /** Click-by-click measurements; `hover` is the rubber-band point under the cursor. */
  /** `dragRect`: the corners of a rectangle being dragged out with the pointer held down (Area, Volume, Perimeter, Cutout). `resume`: adding to an existing markup. `curve`: Ctrl+drag bending the segment just placed. */
  /** `arcPress`: the button went down on a 3-point arc's middle click, so releasing places nothing. */
  | { kind: 'multi'; markup: Markup; hover: Point | null; down: Point; calibrate: boolean; dragRect?: Point[]; resume?: ResumeState; curve?: MultiCurve; arcPress?: boolean }
  /**
   * `drill`: a press on a member of the selected group, which selects just that member if it turns out to be a click.
   * `grip`: the point of the moving markups nearest the press, which snaps as a drawn point does (null: none to snap).
   */
  | { kind: 'move'; start: Point; dx: number; dy: number; drill?: string; copy?: boolean; toggle?: string[]; grip?: Point | null; moving?: Set<string> }
  /** Dragging a handle of the selected group's box: `t` is the stretch or turn so far, `f` the box when the drag began and `angle` the box's turn so far. */
  | { kind: 'groupXform'; ids: string[]; groupId: string; handle: GroupHandle; f: GroupFrame; t: MarkupAffine; angle: number }
  /** Dragging a grouped callout's text box (Cloud+): the box and knee move, the arrow tip stays put. */
  | { kind: 'calloutBox'; id: string; start: Point; dx: number; dy: number }
  /** Placing a callout: first click sets the arrow tip, second click places the text box. With `cloud` (Cloud+), the tip follows the cloud's outline. */
  | { kind: 'calloutPlace'; markup: Markup; tip: Point; down: Point; placing?: boolean; cloud?: Markup }
  /** Adding a leader to an existing callout: the new arrow tip follows the pointer until clicked. */
  | { kind: 'calloutLeader'; id: string; tip: Point | null }
  | { kind: 'handle'; id: string; index: number; point: Point; linkedIndices?: number[]; calloutSnap?: Point | null; pick?: 'set' | 'toggle' | 'range' }
  /** Alt-dragging a segment's midpoint knob of a measurement: the segment curves through the pointer. */
  | { kind: 'bend'; id: string; segment: number; bulge: number; hole?: number }
  /** Dragging one cubic Bézier control handle (`end` 0 = outgoing from segment start, 1 = incoming to segment end). */
  | { kind: 'curveHandle'; id: string; segment: number; end: 0 | 1; point: Point; hole?: number }
  /** Dragging a middle segment of an elbow connector across (to `to`, a y or an x), as Visio's segment handles do. */
  | { kind: 'segment'; id: string; route: ManualRoute; mid: number; runs: 'h' | 'v'; to: number; start: Point }
  /** Turning a selected markup by its rotate handle; `angle` in degrees. */
  | { kind: 'rotate'; id: string; angle: number }
  /**
   * Scale to Length (AutoCAD's Scale › Reference): two points on the selected markups give the
   * length they have now (`ref`, the first staying put); then either a typed length (`ask`, the
   * app asks for it) or two more points (`target`) give the length they should have.
   */
  | { kind: 'scaleRef'; ids: string[]; pageIndex: number; ref: Point[]; target: Point[]; stage: 'ref' | 'ask' | 'target'; hover: Point | null }
  /** Dragging a Length or Dimension's text: off the line moves the line (`leader`), along it slides the text (`along`). */
  | { kind: 'label'; id: string; start: Point; from: { leader: number; along: number }; leader: number; along: number }
  | { kind: 'labelShift'; id: string; segment?: number; start: Point; from: [number, number]; shift: [number, number] }
  /** Turning a Length or Dimension's text by its knob; `angle` in degrees from where it would sit. */
  | { kind: 'labelRotate'; id: string; centre: Point; base: number; angle: number }
  /** Press on a hyperlink; followed on release unless the pointer moved. */
  | { kind: 'link'; link: StoredLink; start: Point }
  | { kind: 'formField'; widget: FormWidgetHit; start: Point }
  /** Press on a hyperlink markup: followed on release, or selected and moved if dragged. */
  | { kind: 'hyperlink'; markup: Markup; start: Point }
  /** Text markup tools: the words from where the drag began to the pointer get marked. */
  | { kind: 'textMark'; markup: Markup; from: Point; copyOnly?: boolean }
  /**
   * Highlight tool while the page's words are still loading. The drag is kept as a stroke until
   * the words arrive: if it began on a word it becomes a text highlight, otherwise the stroke stays.
   */
  | { kind: 'pendingHighlight'; markup: Markup; from: Point }
  /** Eraser: rubbing out parts of pen and highlighter strokes. */
  | { kind: 'erase'; pageIndex: number }
  /** Drag on empty page with Select: markups wholly inside the box get selected. */
  | { kind: 'box'; start: Point; end: Point; add: boolean }
  /** Lasso: markups wholly inside the free-form outline get selected. */
  | { kind: 'lasso'; pageIndex: number; path: Point[]; add: boolean }
  /** Dragging a row or column line of the selected table; `to` is its page position (x or y). */
  | { kind: 'tableLine'; id: string; line: TableLine; to: number }
  /** Dragging across the cells of the selected table to select a block of them. */
  | { kind: 'tableCells'; id: string; from: TableCell };

/** A cell of a table markup. */
export interface TableCell {
  row: number;
  col: number;
}

/** The cells selected in a table: the block between the cell clicked and the one dragged or Shift-clicked to. */
export interface TableSelection {
  id: string;
  anchor: TableCell;
  focus: TableCell;
}

type PageRect = { x: number; y: number; w: number; h: number };
/** How long a navigation target stays highlighted. */
const FLASH_MS = 1600;

/** Tool chest tools and signatures: a tool armed with a saved look, subject or image. */
export interface ToolPreset {
  /** Tool chest item id, to show which tool is armed. */
  id?: string;
  style?: MarkupStyle;
  subject?: string;
  /** The Label and Layer a Tool Chest tool carries for the markups it places. */
  label?: string;
  layer?: string;
  /** The Comment the markups it places carry (Revu's Comment column); text markups keep their words instead. */
  comment?: string;
  /** Measurements: the slope the markups it places get (Takeoff › Hip and Valley). */
  slope?: Slope;
  /** Measurements: the depth (metres) the markups it places get (a takeoff template's). */
  depth?: number;
  /** Measurements: the assembly, and its inputs, the markups it places are taken off as (a takeoff template's). */
  assemblyId?: string;
  assemblyInputs?: Record<string, number>;
  /** The takeoff template it was armed from, to show which one is armed. */
  takeoffTemplateId?: string;
  /** Signature image (data URL) and its width / height. */
  image?: string;
  aspect?: number;
  signature?: SignatureInfo;
  /** Stamp tool: the library stamp to place (its fields are filled in when placed). */
  stamp?: StampDef;
  /** Place one markup, then go back to Select (signatures). */
  once?: boolean;
  /** File Attachment tool: the file to embed. */
  attachment?: Attachment;
  /**
   * Exact markups saved in the Tool Library (geometry, text and all): each click places a copy
   * centred on the pointer instead of drawing a new shape.
   */
  template?: Markup[];
  /** Text that numbers on: each new markup's number follows the last one in the document. */
  sequence?: ToolSequence;
}

/** Per-tool metadata saved by "Set as Default" alongside the tool's style. */
export interface ToolDefaults {
  subject?: string;
  label?: string;
  layer?: string;
  assemblyId?: string;
  assemblyInputs?: Record<string, number>;
  measureUnit?: MeasureUnitOverride;
}

export interface ToolsState {
  tool: Tool;
  selected: ReadonlySet<string>;
  styles: Readonly<Record<MarkupType, MarkupStyle>>;
  defaults: Readonly<Partial<Record<MarkupType, ToolDefaults>>>;
  snap: boolean;
  /** A click-by-click measurement is in progress. */
  measuring: boolean;
  /** Cloud+ cloud is drawn; waiting for the click that places its text box. */
  placingCallout?: boolean;
  /** 3-point arc: armed and waiting for the point on the curve ('awaitMid') or the arc's end ('awaitEnd'). */
  arc: ArcMode;
  /** Draw hyperlink areas (they stay clickable either way). */
  showLinks: boolean;
  /** A Tool Library tool or signature in use: new markups of its type take its style, subject and image. */
  preset: (ToolPreset & { type: MarkupType }) | null;
  /** Subject, Label and Layer edited on the active drawing tool: the next markups placed take them, and the tool keeps running. */
  toolFields?: ToolFields;
  /** Format Painter: the markup whose look is being copied; Offset: the markup being offset. */
  painterSource: Markup | null;
  /** What Smart Fill makes from the region it finds. */
  fillAs: FillType;
  /** What Pick Line makes from the vector line or chain clicked. */
  pickAs: PickLineType;
  /** Preferred selection step for Pick Line (Tab cycles through available steps). */
  pickMode: VectorPickKind;
  /** How Set Elevation Datum selects the reference line: pick a PDF vector line (falling back to draw) or draw two points. */
  elevationCalibrateMode: 'pick' | 'draw';
  /** Draw to Size: the next segment (click-drawn tools) or box (after a click) can be typed. */
  sketch: SketchState | null;
  /** The cells selected in the one selected table, if any. */
  tableCells: TableSelection | null;
  /** The items (0-based, in click order) picked in the one selected count, for Split Count by Selected. */
  countItems: { id: string; indices: readonly number[] } | null;
  /** A CAD Modify tool (Trim, Fillet, Mirror...): the points picked so far, and why the last click did nothing. */
  cad: { picks: number; error: string | null } | null;
  /** The shape the Flowchart Shape tool draws (Diagram tab). */
  flowShape: FlowShapeKind;
  /** How new connectors bend: at right angles, or straight from shape to shape. */
  connectorRoute: 'elbow' | 'straight';
  /** PDF text the user selected by dragging over it: it stays highlighted until they copy it, mark it or click away. */
  textSelection: { text: string; pageIndex: number } | null;
  /** The active layer in the Layers panel: every new markup adopts it unless overridden on the tool. */
  activeLayer: string | null;
}

/** Where a 3-point arc is: off, or armed and waiting for its middle or end click (see `MarkupTools.toggleArc`). */
export type ArcMode = 'off' | 'awaitMid' | 'awaitEnd';

export interface SketchState {
  /** `segment`: a length (and angle) from `from`; `box`: a width and height from corner `from`. */
  mode: 'segment' | 'box';
  type: MarkupType;
  pageIndex: number;
  from: Point;
}

/** Drag-drawn shapes Draw to Size sizes by width and height after a click. */
const SKETCH_BOX_TYPES: readonly MarkupType[] = ['rect', 'ellipse', 'cloud'];
/** Draw to Scale: the Ellipse tool is set to draw circles from their centre. */
const sketchesCircle = (type: MarkupType) => type === 'ellipse' && settings.get().sketchEllipse !== 'ellipse';
/** Drag-drawn lines Draw to Size draws point to point, so their length and angle can be typed. */
const SKETCH_LINE_TYPES: readonly MarkupType[] = ['line', 'arrow'];
/** Click-drawn tools whose next point can be typed as a length and angle. */
const sketchesSegments = (type: MarkupType) => !['count', 'angle', 'arc', 'arcLength', 'manual'].includes(type);

/** Draw to Scale: a box type's first click, the markup it will become, and the pointer since. */
interface SketchAnchor {
  type: MarkupType;
  pageIndex: number;
  at: Point;
  markup: Markup;
  hover?: Point;
}

/** Markups Smart Fill can make from a region. */
/** Smart Fill's curve flags for the page's line work plus markup walls (`wallNumbers` coordinates, 4 per segment): one flag per segment, the walls' not curves. */
export function curveFlagsWith(curves: Uint8Array, wallNumbers: number): Uint8Array {
  const out = new Uint8Array(curves.length + wallNumbers / 4);
  out.set(curves);
  return out;
}

export const FILL_TYPES = ['area', 'perimeter', 'volume', 'polygon', 'space', 'polylength'] as const;
export type FillType = (typeof FILL_TYPES)[number];

/** Markups Pick Line can make from a vector PDF line, chain, or closed loop. */
export const PICK_LINE_TYPES = ['line', 'polyline', 'arrow', 'length', 'polylength', 'perimeter', 'area'] as const;
export type PickLineType = (typeof PICK_LINE_TYPES)[number];

interface Modifiers {
  shiftKey: boolean;
  altKey: boolean;
  /** Ctrl or ⌘: the Highlight tool draws a free stroke instead of marking words. */
  ctrlKey: boolean;
}

/** A table just drawn, waiting for its rows and columns (see `MarkupTools.addTable`). */
export interface TableDraft {
  markup: Markup;
  /** Clicked rather than dragged: the table gets a comfortable size for its cells. */
  tiny: boolean;
  /** The page's zoom when it was drawn. */
  zoom: number;
}

export interface MarkupToolsOptions {
  author: () => string;
  /** A text markup needs its text entered or edited. */
  onEditText: (id: string) => void;
  /** The user drew a calibration line `lengthPoints` long on `pageIndex`, starting at `at`. */
  onCalibrate: (pageIndex: number, lengthPoints: number, at: Point, delta: Point) => void;
  /** The user picked or drew a reference line for the page's elevation datum. */
  onCalibrateElevation?: (pageIndex: number, p0: Point, p1: Point) => void;
  /**
   * Scale to Length: the reference points are picked; ask what length they should be, then call
   * `scaleSelectionBy`, `pickScaleTarget` (pick two points on the page instead) or `cancel`.
   */
  onScaleToLength?: (pageIndex: number, ref: [Point, Point]) => void;
  /**
   * Scale to Length or a measuring tool was used where the page has no scale. The click is
   * ignored (the tool stays armed) so the page's scale can be set first. Without it, no scale is needed.
   */
  onScaleRequired?: (pageIndex: number, tool: Tool) => void;
  /** The user clicked PDF text with the `editText` tool. */
  onEditPdfText?: (pageIndex: number, at: Point) => void;
  /** The user drew an area to erase the PDF content in (the `eraseContent` tool). */
  onEraseContent?: (pageIndex: number, rect: PageRect, points?: Point[]) => void;
  /** The user drew where a new form field goes (the `formField` tool). */
  onFormFieldDrawn?: (pageIndex: number, rect: PageRect) => void;
  /** The user clicked a form field's widget to fill it in. */
  onFormField?: (widget: FormWidgetHit) => void;
  /** The user drew the area to crop pages to (the `cropArea` tool). */
  onCropArea?: (pageIndex: number, rect: PageRect) => void;
  /** The user drew a box around a symbol to find (the `visualSearch` tool). */
  onVisualSearch?: (pageIndex: number, rect: PageRect) => void;
  /** The user drew a viewport (the `viewport` tool). */
  onViewport?: (pageIndex: number, rect: PageRect) => void;
  /** The user clicked a hyperlink. */
  onFollowLink: (link: StoredLink) => void;
  /** The user clicked a hyperlink markup (not selected, no modifier keys). */
  onFollowHyperlink?: (m: Markup) => void;
  /** A hyperlink was drawn or double-clicked: choose its action. */
  onEditHyperlink?: (id: string) => void;
  /** Double-click on a stamp with fields: fill them in again. */
  onEditStamp?: (id: string) => void;
  /** A table was drawn: ask how many rows and columns, then place it with `addTable`. */
  onNewTable?: (draft: TableDraft) => void;
  /** A table's cell was double-clicked: edit its text. */
  onEditTableCell?: (id: string, row: number, col: number, text?: string) => void;
  /** Values new markups start with in the document's custom columns. */
  defaultFields?: () => Record<string, string> | undefined;
  /** A markup was drawn (for Recent Tools). */
  onCreated?: (m: Markup) => void;
  /** The user drew a page-label region (the `labelRegion` tool). */
  onRegion?: (pageIndex: number, rect: PageRect) => void;
  /** The user clicked both ends of a match line (the `matchLine` tool). */
  onMatchLine?: (pageIndex: number, p0: Point, p1: Point) => void;
  /** The user dragged an end of a hand-placed match line to a new place; false turns the edit down (the end goes back). */
  onMatchLineEdited?: (id: string, p0: Point, p1: Point) => boolean | void;
  /** Move Sheet: the pointer has dragged `delta` (world space) since the press; `done` on release. */
  onStitchDrag?: (delta: Point, done: boolean) => void;
  /** The Geospatial panel's model was dragged by an offset in its world (see GeoOverlay). */
  onGeoMoved?: (dx: number, dy: number) => void;
  /** A point (in the model's world) was picked for the Geospatial panel's alignment: on the model (its nearest vertex) or on the drawing (snapped). */
  onGeoPick?: (target: 'model' | 'page', p: Point) => void;
  /** The user outlined the part of a sheet holding the drawing, for stitching (`stitchRegion`, `stitchPolygon`). */
  onStitchRegion?: (pageIndex: number, points: Point[]) => void;
  /** The user outlined a portal (the `portalPolygon` tool): its linked pages are chosen next. */
  onPortalDrawn?: (pageIndex: number, points: Point[]) => void;
  /** A short message for the user (e.g. Smart Fill found no enclosed region). */
  onNotice?: (text: string) => void;
  /** A Space was drawn: it needs a name. */
  onSpaceDrawn?: (id: string) => void;
  /** A note needs its comment entered or edited. */
  onEditComment?: (id: string) => void;
  /** The Image tool was chosen without a picture: ask for one (null if the user cancels). */
  requestImage?: () => Promise<{ image: string; aspect: number } | null>;
  /** The File Attachment tool was chosen without a file: ask for one (null if the user cancels). */
  requestAttachment?: () => Promise<Attachment | null>;
  /** A file attachment was double-clicked: open or save its file. */
  onOpenAttachment?: (m: Markup) => void;
  /** A dimension's text or a Replace Text markup's new wording needs entering or editing. */
  onEditLabel?: (id: string) => void;
  /** A length or angle measurement was double-clicked: edit it in place (`segment` is set when a segment label was clicked). */
  onEditMeasure?: (id: string, segment?: number) => void;
  /** An on-screen dimension of a selected shape was double-clicked: edit it in place. */
  onEditDimension?: (id: string, key: string) => void;
  /** The user drew the area to cut from the PDF (copied as a picture, then erased). */
  onCutContent?: (pageIndex: number, rect: PageRect, points?: Point[]) => void;
  /** The user drew the area to copy as a picture (the `snapshot` tool). */
  onSnapshot?: (pageIndex: number, rect: PageRect) => void;
  /** The user dragged out the area to print (File › Print, Select window). */
  onPrintWindow?: (pageIndex: number, rect: PageRect) => void;
  /** The user outlined the area to copy as a picture, corner by corner (the `snapshot` tool, clicking point by point). */
  onSnapshotPolygon?: (pageIndex: number, points: Point[]) => void;
  /** The Stamp tool was chosen without a stamp: the one to use (e.g. the last used). */
  defaultStamp?: () => StampDef | null;
  /** File name and page label for a stamp's {File} and {Page} fields. */
  stampValues?: (pageIndex: number) => { file: string; page: string };
  /** Subject, label and assembly the Measurements panel applies to the next measurement. */
  measureDefaults?: () => { subject?: string; label?: string; assemblyId?: string; assemblyInputs?: Record<string, number> };
  /** Per-measurement scale/unit override for newly drawn measurements (undefined: inherit page default). */
  measureScale?: (pageIndex: number, anchor?: Point) => Scale | undefined;
  /** The typed quantity the Manual Quantity command armed for the next click; null when none (the click places nothing). */
  manualQuantity?: () => { manual: ManualQuantity; subject?: string; assemblyId?: string } | null;
  /** A manual quantity was placed (or the click was refused): the command is done. */
  onManualPlaced?: () => void;
}

/** Drawing with this type snaps its points to drawing geometry (not freehand, text or pictures). */
function snapsWhileDrawing(type: MarkupType): boolean {
  const info = TYPE_INFO[type];
  return (info.draw === 'drag' || info.draw === 'click') && !info.content;
}

/** Other markups' points this one can be snapped to (not freehand strokes, text or notes). */
function snapTarget(type: MarkupType): boolean {
  const info = TYPE_INFO[type];
  return info.draw !== 'freehand' && info.draw !== 'place' && info.content !== 'text';
}

/** Markups left out of snapping: one markup's id, or the ids of the markups being moved. */
type SnapExclude = string | ReadonlySet<string>;

function excluded(exclude: SnapExclude | undefined, id: string): boolean {
  return typeof exclude === 'string' ? exclude === id : !!exclude?.has(id);
}

/** Of `points`, the one nearest `at` (null for none). */
function nearestPoint(points: readonly Point[], at: Point): Point | null {
  let best: Point | null = null;
  let bestD = Infinity;
  for (const q of points) {
    const d = Math.hypot(q[0] - at[0], q[1] - at[1]);
    if (d < bestD) {
      best = q;
      bestD = d;
    }
  }
  return best;
}

/** How long the pointer rests on a snap before tracking picks it up, in milliseconds. */
const ACQUIRE_MS = 400;
/** An empty index, for snapping to markups alone when Snap to Content is off. */
const NO_LINES = new SnapIndex(new Float32Array(0));

/** Tools whose result is a real-world size, so they need the page's scale (angles and counts do not). */
function needsScale(tool: Tool): boolean {
  return tool === 'scaleLength' || tool === 'calibrateElevation' || (isMeasureKind(tool) && tool !== 'angle' && tool !== 'count' && tool !== 'manual');
}

/** Click-by-click point rules for a tool: measurements, calibration and click-drawn shapes. */
function clickSpec(tool: Tool): { min: number; fixed?: number; closes?: boolean } | null {
  if (tool === 'calibrate' || tool === 'calibrateElevation') return { min: 2, fixed: 2 };
  if (tool === 'matchLine') return { min: 2, fixed: 2 };
  if (tool === 'cutout' || tool === 'stitchPolygon' || tool === 'portalPolygon' || tool === 'cloudPlus' || POLYGON_REGION_TOOLS.has(tool)) return { min: 3, closes: true };
  // Draw to Size: lines go point to point (a drag still works), so the second point can be typed.
  if (SKETCH_LINE_TYPES.includes(tool as MarkupType) && settings.get().sketchToScale) return { min: 2, fixed: 2 };
  return (isMarkupTool(tool) && CLICK_SHAPES[tool]) || null;
}

/**
 * Viewer overlay implementing CAD-style markup and measurement tools. Committed markups
 * live in the MarkupStore; in-progress gestures are kept local and written once when finished,
 * so each gesture is a single undo step and a single sync update.
 */
export class MarkupTools implements ViewerOverlay {
  private store: (MarkupDocument & LinkFacet) | null = null;
  private unsubscribe: (() => void) | null = null;
  private gesture: Gesture | null = null;
  /** Transient live-preview style patch while hovering options in a style dropdown (never committed to the store). */
  private stylePreview: { ids: ReadonlySet<string>; patch: Partial<MarkupStyle>; tableCells?: { id: string; range: ReturnType<typeof tableRange> } | null } | null = null;
  private listeners = new Set<() => void>();
  /** Markups the Markups list's filter leaves out, and whether they show faintly or not at all. */
  private filteredOut: ((m: Markup) => boolean) | null = null;
  private filterMode: 'show' | 'dim' | 'hide' = 'show';
  /** Markup layers switched off in the Layers panel ('' is markups on no layer). */
  private hiddenLayers: ReadonlySet<string> = new Set();
  /** Called when which markups the drawing shows changes (see subscribeView). */
  private viewListeners = new Set<() => void>();
  /** Markup layers drawn faintly (the Layers Dial in Fade mode). */
  private fadedLayers: ReadonlySet<string> = new Set();
  /** The user picked "Create as" themselves, so the tab Pick Line starts from no longer changes it. */
  private pickAsChosen = false;
  private state: ToolsState = { tool: 'select', selected: new Set(), styles: loadToolStyles(), defaults: loadToolDefaults(), snap: settings.get().snapToGeometry, measuring: false, arc: 'off', showLinks: settings.get().showHyperlinks, preset: null, toolFields: {}, painterSource: null, fillAs: 'area', pickAs: 'line', pickMode: 'single', elevationCalibrateMode: 'pick', sketch: null, tableCells: null, countItems: null, cad: null, flowShape: 'process', connectorRoute: 'elbow', textSelection: null, activeLayer: null };
  /** Pick Line hover candidate and active Tab-cycle index. */
  private vectorPick: { pageIndex: number; at: Point; result: VectorPickResult; index: number } | null = null;
  /** Last pointer position while Pick Line is waiting for a page's snap index to load. */
  private pickHoverPos: { pageIndex: number; at: Point } | null = null;
  /** Live hover position while the Elevation tool is armed (for ghost preview + live readout). */
  private elevationHover: { pageIndex: number; at: Point } | null = null;
  /** The lines of the selected PDF text (see `ToolsState.textSelection`). */
  private pickedText: Markup | null = null;
  /** Where a Tool Library copy would land, previewed under the pointer. */
  private ghost: { pageIndex: number; at: Point } | null = null;
  /** The pointer while drawing or dragging a connector end: the shape under it shows its connection points. */
  private connectHover: { pageIndex: number; at: Point } | null = null;
  /** Where the connector being drawn began (its first point is moved onto the shape it glues to). */
  private connectStart: Point | null = null;
  /** A CAD Modify tool's steps: the page, the points picked so far and where the pointer is. */
  private cad: CadSession | null = null;
  /** A mirror is turning its pictures over before it is made (`commitMirroredPictures`). */
  private cadPending = false;
  /** The markups the pointer is over that the tool's next click would pick (highlighted so it is clear what a click takes). */
  private pickIds: string[] = [];
  /**
   * Linking to markup values on the drawing: while set, clicking a markup hands it to `onPick`
   * (which adds it to, or takes it from, a field's link) instead of selecting it, and the markups
   * `picked` returns stay highlighted. Clicks off markups pan as usual.
   */
  private linkPick: { picked: () => ReadonlySet<string>; onPick: (id: string) => void } | null = null;
  private hoveredLink: string | null = null;
  /** The markup Shift+Space picked: while it stays selected, the pointer takes it over those above it. */
  private cycled: string | null = null;
  /** The markup whose comment pop-up shows (after the pointer rests on it for a moment). */
  private popup: { id: string; timer: ReturnType<typeof setTimeout> | null; shown: boolean } | null = null;
  private regions: readonly PageRect[] = [];
  private flashing: { pageIndex: number; rect: PageRect; until: number } | null = null;
  /** Search matches to highlight, and which one is current. */
  private highlights: { pageIndex: number; rects: PageRect[] }[] = [];
  private activeHighlight = -1;
  private snapSource: ((pageIndex: number) => Promise<SnapIndex>) | null = null;
  /** The document Smart Fill draws scanned pages from, and the last page it drew. */
  private scanDoc: Pick<PdfDocument, 'pages' | 'renderTile'> | null = null;
  private scanCache: { pageIndex: number; k: number; image: Promise<GrayImage> } | null = null;
  private textSource: ((pageIndex: number) => Promise<readonly WordBox[]>) | null = null;
  private pageWords = new Map<number, readonly WordBox[] | 'loading'>();
  private snapIndexes = new Map<number, SnapIndex | 'loading'>();
  /** Snap indexes of vector Snapshots' line work, by markup id, for where the markup is (`key`). */
  private pictureIndexes = new Map<string, { key: string; index: SnapIndex | 'loading' }>();
  /** Snap target under the cursor, drawn as an indicator. */
  private snapHit: Snap | null = null;
  /** The selection and page `draw` last started loading vector Snapshot snap geometry for, so a selection does it once. */
  private warmedSelection: ReadonlySet<string> | null = null;
  private warmedPages = new Set<number>();
  /** The snap target is a grid point (no name shown beside it). */
  private snapIsGrid = false;
  private snapPage = -1;
  /**
   * Object snap tracking: points picked up by resting the pointer on a snap (with the directions
   * of the lines they end, for extensions), and line directions picked up for parallel, on `page`.
   */
  private tracking: { page: number; points: TrackPoint[]; parallels: { at: Point; dir: Point }[] } = { page: -1, points: [], parallels: [] };
  /** The alignment the pointer is locked onto (no snap under it), drawn as dotted paths. */
  private tracked: Tracked | null = null;
  /** The snap the pointer is resting on, and the timer that picks it up. */
  private dwell: { key: string; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Markup outlines as snap lines, worked out once per markup version. */
  private outlineCache = new WeakMap<Markup, number[]>();
  /** Page the current pointer event is on (pages differ across a stitched view). */
  private page = 0;
  /** Most recent pointer position on a page, used so Add Leader sticks to the cursor immediately. */
  private lastPointer: { pageIndex: number; at: Point } | null = null;
  /** While a press that landed on a selected markup's overhang runs: the page it landed on and the markup's own page. */
  private overhang: { from: number; to: number } | null = null;

  constructor(
    private viewer: TileViewer,
    private options: MarkupToolsOptions,
  ) {
    this.disposers.push(onImageLoad(() => this.viewer.invalidate()));
    setVectorPainter(vectorPictures.paint);
    // Grid and snapping preferences change what is drawn; Show Spaces changes which markups show.
    this.disposers.push(settings.subscribe(() => {
      this.refreshSketch();
      for (const l of this.viewListeners) l();
    }));
    // Keys go to the window the page is shown in, which may be a second window for the document.
    // A MarkupTools lives in one window, like its viewer: it is recreated, not rebound, when a pane moves.
    this.keyWindow = this.viewer.hostWindow ?? window;
    trackModifiers(this.keyWindow);
    this.keyWindow.addEventListener('keydown', this.onModifierKey);
    this.keyWindow.addEventListener('keyup', this.onModifierKey);
  }

  private keyWindow: Window;

  /** What to undo when the tools go: without it a closed window's canvas and document stay alive. */
  private disposers: (() => void)[] = [];

  /** Drops the modifier-key listener and the subscriptions. */
  dispose() {
    for (const drop of this.disposers.splice(0)) drop();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.keyWindow.removeEventListener('keydown', this.onModifierKey);
    this.keyWindow.removeEventListener('keyup', this.onModifierKey);
  }

  /**
   * Ctrl (and ⌘) change whether Highlight marks words or draws a stroke, so the cursor follows
   * the key even when the pointer stays still. The global modifier record is updated first.
   */
  private onModifierKey = (e: KeyboardEvent) => {
    if (e.repeat || (e.key !== 'Control' && e.key !== 'Meta' && e.key !== 'Shift' && e.key !== 'Alt')) return;
    this.viewer.refreshPointerCursor();
  };

  // --- state for React -------------------------------------------------------------------

  getState = (): ToolsState => this.state;
  /**
   * The kind of pointer last pressed: fingers get larger hit areas, drag thresholds and handles
   * than a mouse or pen. Starts from the device's main pointer (coarse on phones and tablets).
   */
  private pointerKind: string = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches ? 'touch' : 'mouse';
  private get hitPx() {
    return this.pointerKind === 'touch' ? 14 : this.pointerKind === 'pen' ? 7 : HIT_PX;
  }
  private get dragPx() {
    return this.pointerKind === 'touch' ? 10 : DRAG_PX;
  }
  /** A markup is being drawn, moved or edited (a multi-point shape, a sketch, a drag). */
  get inProgress(): boolean {
    return !!this.gesture || !!this.state.sketch;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private setState(patch: Partial<ToolsState>) {
    // A tool finishing (or changing) lets go of its snap marker and tracking lines.
    if (patch.tool !== undefined && patch.tool !== this.state.tool) {
      this.snapHit = null;
      this.clearTracking();
      this.pickIds = [];
    }
    this.state = { ...this.state, ...patch };
    if (this.cycled && !this.state.selected.has(this.cycled)) this.cycled = null;
    // Cells stay selected only while their table is the one thing selected.
    const cells = this.state.tableCells;
    if (cells && (this.state.selected.size !== 1 || !this.state.selected.has(cells.id) || this.state.tool !== 'select')) this.state = { ...this.state, tableCells: null };
    // Picked items stay only while their count is the one thing selected, in Select mode.
    const items = this.state.countItems;
    if (items && (this.state.selected.size !== 1 || !this.state.selected.has(items.id) || this.state.tool !== 'select')) this.state = { ...this.state, countItems: null };
    for (const l of this.listeners) l();
    this.viewer.invalidate();
  }

  private setGesture(g: Gesture | null) {
    this.gesture = g;
    if (!g) this.overhang = null;
    // Finishing or dropping a shape lets go of what tracking had picked up, and of an arc not yet placed.
    if (!g) {
      this.clearTracking();
      this.arcMid = null;
      if (this.state.arc !== 'off') this.state = { ...this.state, arc: 'off' };
    }
    if (g) this.sketchAnchor = null;
    const measuring = g?.kind === 'multi';
    const placingCallout = g?.kind === 'calloutPlace' && !!g.cloud;
    const sketch = this.sketchState();
    if (measuring !== this.state.measuring || placingCallout !== !!this.state.placingCallout || !sameSketch(sketch, this.state.sketch)) this.setState({ measuring, placingCallout, sketch });
    else this.viewer.invalidate();
  }

  /** Box types: the corner (a circle's centre) a click placed, waiting for its size. */
  private sketchAnchor: SketchAnchor | null = null;
  /** The markup tool (and its Tool Library preset) that was armed when Symbol Search was picked. */
  private armedBeforeSearch: { tool: Tool; preset: ToolPreset | null } | null = null;

  /** The tool armed before Symbol Search, so the counts it makes are that tool's (a Duplex Outlet count, say). */
  toolBeforeSearch(): { tool: Tool; preset: ToolPreset | null } | null {
    return this.armedBeforeSearch;
  }

  private sketchState(): SketchState | null {
    if (!settings.get().sketchToScale) return null;
    const g = this.gesture;
    if (g?.kind === 'multi' && !g.calibrate && sketchesSegments(g.markup.type) && g.markup.points.length) {
      return { mode: 'segment', type: g.markup.type, pageIndex: g.markup.pageIndex, from: g.markup.points.at(-1)! };
    }
    const a = this.sketchAnchor;
    return a ? { mode: 'box', type: a.type, pageIndex: a.pageIndex, from: a.at } : null;
  }

  /** What typed angles are measured from: east, or with Relative rotation input the last segment's direction. */
  private sketchBaseAngle(points: readonly Point[], k = 1): number {
    if (settings.get().rotationInput !== 'relative' || points.length < 2) return 0;
    const [a, b] = [points.at(-2)!, points.at(-1)!];
    return segmentPolar([a[0], a[1] * k], [b[0], b[1] * k]).angle;
  }

  private refreshSketch() {
    const sketch = this.sketchState();
    if (!sameSketch(sketch, this.state.sketch)) this.setState({ sketch });
    else this.viewer.invalidate();
  }

  /**
   * Draw to Size: places the next point `length` points from the last one, at `angle` degrees
   * (counter-clockwise from east, as on paper; with Preferences › Sketch › Rotation Input set to
   * Relative, from the direction of the segment before), or toward the pointer when no angle is given.
   */
  sketchSegment(length: number, angle: number | null) {
    const g = this.gesture;
    if (g?.kind !== 'multi' || !g.markup.points.length || !(length > 0)) return;
    const from = g.markup.points.at(-1)!;
    const h = g.hover;
    // The length is across-the-page points and the angle a real one: worked out with the page
    // stretched by a separate Y scale, then mapped back.
    const k = yStretchOf(this.store?.scaleAt(g.markup.pageIndex, from));
    const fromS: Point = [from[0], from[1] * k];
    const toward = h && Math.hypot(h[0] - from[0], h[1] * k - from[1] * k) > 1e-6 ? segmentPolar(fromS, [h[0], h[1] * k]).angle : 0;
    const stretched = polarPoint(fromS, length, angle === null ? toward : angle + this.sketchBaseAngle(g.markup.points, k));
    const p: Point = [stretched[0], stretched[1] / k];
    g.markup.points = [...g.markup.points, p];
    g.down = p;
    g.hover = p;
    this.commitResumed(g);
    this.completeIfFixed();
    this.refreshSketch();
  }

  /**
   * Draw to Scale: draws the anchored box type `width` by `height` points, toward the pointer
   * (right and down when it has not moved).
   */
  sketchBox(width: number, height: number) {
    const a = this.sketchAnchor;
    if (!a || !(width > 0) || !(height > 0)) return;
    const h = a.hover;
    const sx = h && h[0] < a.at[0] ? -1 : 1;
    const sy = h && h[1] < a.at[1] ? -1 : 1;
    this.placeSketchBox([a.at, [a.at[0] + sx * width, a.at[1] + sy * height]]);
  }

  /** Draw to Scale: draws the anchored circle `radius` points about its centre. */
  sketchCircle(radius: number) {
    const a = this.sketchAnchor;
    if (!a || !(radius > 0)) return;
    this.placeSketchBox(circleBox(a.at, radius));
  }

  /**
   * Draw to Scale: the anchored box's points with the pointer (or a click) at `to`: the opposite
   * corner, or for a circle a point on it.
   */
  private sketchBoxPoints(a: SketchAnchor, to: Point): Point[] {
    return sketchesCircle(a.type) ? circleBox(a.at, Math.hypot(to[0] - a.at[0], to[1] - a.at[1])) : [a.at, to];
  }

  /** Draw to Scale: finishes the anchored box with its two corners. */
  private placeSketchBox(points: Point[]) {
    const a = this.sketchAnchor;
    if (!a || !this.store) return;
    this.sketchAnchor = null;
    const now = Date.now();
    const m: Markup = { ...a.markup, points, createdAt: now, modifiedAt: now };
    this.store.checkpoint();
    this.store.add(m);
    this.options.onCreated?.(m);
    this.refreshSketch();
  }

  /** Drops a waiting Draw to Size corner. */
  cancelSketch() {
    if (!this.sketchAnchor) return;
    this.sketchAnchor = null;
    this.refreshSketch();
  }

  setStore(store: (MarkupDocument & LinkFacet) | null) {
    this.unsubscribe?.();
    this.store = store;
    this.setGesture(null);
    this.unsubscribe =
      store?.subscribe(() => {
        // Drop selections of markups that were deleted (locally, by undo, or by a collaborator).
        this.syncResumed(store);
        const alive = [...this.state.selected].filter((id) => store.get(id));
        if (alive.length !== this.state.selected.size) this.setState({ selected: new Set(alive) });
        else this.viewer.invalidate();
      }) ?? null;
    this.setState({ selected: new Set() });
  }

  /** Where page vector geometry comes from; resets cached snap indexes (new document). */
  setSnapSource(source: ((pageIndex: number) => Promise<SnapIndex>) | null) {
    this.snapSource = source;
    this.snapIndexes.clear();
    this.pictureIndexes.clear();
    this.snapHit = null;
    this.scanCache = null;
  }

  /** The document Smart Fill reads pixels from on scanned pages (no line work to follow). */
  setScanSource(doc: Pick<PdfDocument, 'pages' | 'renderTile'> | null) {
    this.scanDoc = doc;
    this.scanCache = null;
  }

  /** Where page text comes from, for the text markup tools; resets cached words (new document). */
  setTextSource(source: ((pageIndex: number) => Promise<readonly WordBox[]>) | null) {
    this.textSource = source;
    this.pageWords.clear();
  }

  /** A page's words, loading them in the background on first use. */
  private wordsFor(pageIndex: number): readonly WordBox[] | null {
    const cached = this.pageWords.get(pageIndex);
    if (cached && cached !== 'loading') return cached;
    if (!cached && this.textSource) {
      this.pageWords.set(pageIndex, 'loading');
      const source = this.textSource;
      source(pageIndex).then(
        (words) => {
          if (this.textSource !== source) return;
          this.pageWords.set(pageIndex, words);
          const g = this.gesture;
          if (g?.kind === 'pendingHighlight' && g.markup.pageIndex === pageIndex) this.resolvePendingHighlight(g, g.markup.points.at(-1) ?? g.from);
          this.viewer.refreshPointerCursor();
        },
        (err) => {
          console.error('Loading page text failed', err);
          this.pageWords.delete(pageIndex);
        },
      );
    }
    return null;
  }

  /** True when `p` sits on a word of the page. Words still loading count as not. */
  private overText(pageIndex: number, p: Point): boolean {
    const words = this.wordsFor(pageIndex);
    return !!words && wordAt(words, p, TEXT_REACH_PX / this.viewer.zoomFor(pageIndex)) >= 0;
  }

  /**
   * Starts a Highlight drag. Over a word it marks the text; with no words loaded yet the stroke
   * is kept until they arrive. Returns false to draw a free stroke (off the text, or Ctrl held).
   */
  private startHighlighter(e: PointerEvent, pageIndex: number, p: Point): boolean {
    if (e.button !== 0 || e.ctrlKey || e.metaKey) return false;
    if (!this.wordsFor(pageIndex)) {
      this.setGesture({ kind: 'pendingHighlight', markup: this.newMarkup('highlighter', pageIndex, [p]), from: p });
      return true;
    }
    if (!this.overText(pageIndex, p)) return false;
    this.setGesture({ kind: 'textMark', markup: this.textHighlightFromTool(pageIndex), from: p });
    return true;
  }

  /** A text highlight in the Highlight tool's colour and opacity. */
  private textHighlightFromTool(pageIndex: number): Markup {
    const markup = this.newMarkup('textHighlight', pageIndex, []);
    const preset = this.state.preset?.type === 'highlighter' ? this.state.preset : null;
    const look = preset?.style ?? this.state.styles.highlighter;
    markup.style = { ...markup.style, stroke: look.stroke, opacity: look.opacity };
    return markup;
  }

  /** Lets go of the selected PDF text. */
  clearTextSelection() {
    if (!this.pickedText) return;
    this.pickedText = null;
    this.setState({ textSelection: null });
  }

  /** The selected PDF text, to copy. */
  selectedPdfText(): string | null {
    return this.pickedText?.comment ?? null;
  }

  /** Turns the selected PDF text into a text markup (highlight, underline, strikeout or squiggly). */
  markSelectedText(type: 'textHighlight' | 'underline' | 'strikeout' | 'squiggly') {
    const picked = this.pickedText;
    if (!picked || !this.store || this.store.readOnly) return;
    const markup = type === 'textHighlight' ? this.textHighlightFromTool(picked.pageIndex) : this.newMarkup(type, picked.pageIndex, []);
    markup.points = picked.points;
    // Preferences › Markup › Copy Highlighted Text into Markup Comment (the words marked are kept otherwise).
    markup.comment = settings.get().copyHighlightedText ? picked.comment : undefined;
    this.store.checkpoint();
    this.store.add({ ...markup, createdAt: Date.now(), modifiedAt: Date.now() });
    this.options.onCreated?.(markup);
    this.clearTextSelection();
  }

  /** The words from `from` to `to` become `markup`'s lines and comment. */
  private applyTextMark(markup: Markup, from: Point, to: Point) {
    const words = this.wordsFor(markup.pageIndex);
    const reach = TEXT_REACH_PX / this.viewer.zoomFor(markup.pageIndex);
    const { points, text } = lineRects(words ? selectRange(words, from, to, reach) : []);
    markup.points = points;
    markup.comment = text;
  }

  /**
   * When the page's words have arrived, a pending Highlight drag becomes a text highlight if it
   * began on a word, otherwise the free stroke already drawn. Returns false while the words are unknown.
   */
  private resolvePendingHighlight(g: { markup: Markup; from: Point }, at: Point): boolean {
    const pageIndex = g.markup.pageIndex;
    if (!this.wordsFor(pageIndex)) return false;
    if (this.overText(pageIndex, g.from)) {
      const markup = this.textHighlightFromTool(pageIndex);
      this.applyTextMark(markup, g.from, at);
      this.setGesture({ kind: 'textMark', markup, from: g.from });
    } else this.setGesture({ kind: 'draw', markup: g.markup });
    return true;
  }

  setShowLinks(showLinks: boolean) {
    this.setState({ showLinks });
  }

  /** Briefly highlights a page area, e.g. the detail a hyperlink jumped to. */
  flash(pageIndex: number, rect: PageRect) {
    this.flashing = { pageIndex, rect, until: performance.now() + FLASH_MS };
    this.viewer.invalidate();
  }

  /** Highlights search matches; `active` is the index of the current one. */
  setHighlights(hits: { pageIndex: number; rects: PageRect[] }[], active = -1) {
    this.highlights = hits;
    this.activeHighlight = active;
    this.viewer.invalidate();
  }

  setSnap(snap: boolean) {
    this.snapHit = null;
    this.setState({ snap });
  }

  /** Chooses a tool; `preset` arms it with a tool library look or a signature image. */
  setTool(tool: Tool, preset?: ToolPreset) {
    this.stylePreview = null;
    // Pan and the zoom tools are the viewer's own.
    if (tool !== this.state.tool) this.clearTextSelection();
    this.viewer.setNavTool(tool === 'pan' || tool === 'zoomBox' || tool === 'dynamicZoom' ? tool : null);
    if (tool === 'stamp' && !preset?.stamp && !preset?.template) {
      const stamp = this.options.defaultStamp?.();
      if (stamp) this.setTool('stamp', { ...preset, stamp });
      return;
    }
    if (tool === 'attachment' && !preset?.attachment && !preset?.template) {
      void this.options.requestAttachment?.().then((file) => {
        if (file) this.setTool('attachment', { ...preset, attachment: file, once: true });
      });
      return;
    }
    if (tool === 'image' && !preset?.image && !preset?.template) {
      // An image needs a picture first; the tool is armed once the user has chosen one.
      void this.options.requestImage?.().then((picked) => {
        if (picked) this.setTool('image', { ...preset, image: picked.image, aspect: picked.aspect });
      });
      return;
    }
    if (tool === 'visualSearch' && this.state.tool !== 'visualSearch') this.armedBeforeSearch = isMarkupTool(this.state.tool) ? { tool: this.state.tool, preset: this.state.preset } : null;
    // Switching tools completes a measurement in progress (e.g. a count) rather than losing it.
    if (this.gesture?.kind === 'multi') this.finish();
    this.sketchAnchor = null;
    this.setGesture(null);
    this.snapHit = null;
    this.ghost = null;
    this.vectorPick = null;
    this.pickHoverPos = null;
    this.elevationHover = null;
    if ((tool === 'elevation' || tool === 'calibrateElevation') && this.store && !this.store.hasScale(this.page) && !this.store.allViewports().some((v) => v.pageIndex === this.page)) {
      this.options.onScaleRequired?.(this.page, tool);
    }
    if (tool === 'elevation' && this.store && !this.store.elevationDatum(this.page)) {
      this.options.onNotice?.(msg('Set a reference elevation level first: select a PDF line or draw a line'));
      tool = 'calibrateElevation';
    }
    this.cad = isCadTool(tool) ? { tool, pageIndex: this.page, picks: [], hover: null, shift: false } : null;
    if (tool === 'offset') {
      // Offset copies the one selected line or shape; with nothing suitable selected, the first click picks it.
      const [id] = this.state.selected;
      const source = this.state.selected.size === 1 && id ? this.store?.get(id) : undefined;
      this.setState({ tool, preset: null, toolFields: {}, painterSource: source && canOffset(source) ? structuredClone(source) : null, cad: null });
      return;
    }
    if (tool === 'painter') {
      // The Format Painter copies the look of the one selected markup.
      const [id] = this.state.selected;
      const source = this.state.selected.size === 1 && id ? this.store?.get(id) : undefined;
      if (!source) return;
      this.setState({ tool, preset: null, toolFields: {}, painterSource: structuredClone(source) });
      return;
    }
    // Cloud+ draws its cloud with the preset (a Tool Library Cloud+); the callout keeps its own style.
    const drawn = tool === 'cloudPlus' ? 'cloud' : tool;
    const armed = !isMarkupTool(drawn) || !preset ? null : { ...preset, type: drawn, ...(preset.style ? { style: { ...preset.style } } : {}) };
    const keepSelection = tool === 'select' || tool === 'lasso' || tool === 'scaleLength' || tool === 'cropImage' || isCadTool(tool);
    this.setState({ tool, selected: keepSelection ? this.state.selected : new Set(), preset: armed, toolFields: {}, painterSource: null, cad: this.cad ? { picks: 0, error: null } : null });
    // Highlight decides from the words under the pointer, so load them as soon as the tool is picked.
    if (tool === 'highlighter') this.wordsFor(this.page);
    this.viewer.refreshPointerCursor();
  }

  /** Shows markups the Markups list filters out faintly ('dim'), not at all ('hide') or normally. */
  setFilterView(filteredOut: ((m: Markup) => boolean) | null, mode: 'show' | 'dim' | 'hide') {
    this.filteredOut = filteredOut;
    this.filterMode = filteredOut ? mode : 'show';
    this.viewChanged();
  }

  /** Hides the markups on these layers ('' for markups on no layer). */
  setHiddenLayers(layers: ReadonlySet<string>) {
    this.hiddenLayers = layers;
    this.viewChanged();
  }

  /** Sets the active layer that new markups adopt automatically (null for none). */
  setActiveLayer(layer: string | null) {
    const next = layer || null;
    if (this.state.activeLayer === next) return;
    this.setState({ activeLayer: next });
  }

  /**
   * Calls `listener` when which markups the drawing shows changes: layers switched off, the Markups
   * list's filter in hide mode, or Show Spaces. Returns the unsubscribe.
   */
  subscribeView(listener: () => void): () => void {
    this.viewListeners.add(listener);
    return () => this.viewListeners.delete(listener);
  }

  private viewChanged() {
    this.viewer.invalidate();
    for (const l of this.viewListeners) l();
  }

  /** Shows the comment pop-up of markup `id` once the pointer has rested on it; null hides it. */
  private hoveredDimension: string | null = null;

  private hoverPopup(id: string | null) {
    if (this.popup?.id === id) return;
    this.hidePopup();
    if (!id) return;
    const popup: NonNullable<typeof this.popup> = { id, timer: null, shown: false };
    popup.timer = setTimeout(() => {
      popup.timer = null;
      popup.shown = true;
      this.viewer.invalidate();
    }, POPUP_DELAY_MS);
    this.popup = popup;
  }

  private hidePopup() {
    if (!this.popup) return;
    if (this.popup.timer) clearTimeout(this.popup.timer);
    const shown = this.popup.shown;
    this.popup = null;
    if (shown) this.viewer.invalidate();
  }

  /** Draws the markups on these layers faintly ('' for markups on no layer). */
  setFadedLayers(layers: ReadonlySet<string>) {
    if (layers.size === this.fadedLayers.size && [...layers].every((l) => this.fadedLayers.has(l))) return;
    this.fadedLayers = layers;
    this.viewer.invalidate();
  }

  /**
   * The markups whose handles show and drag: the one selected markup. A whole selected group has the
   * handles of its box instead (see `groupSelection`); click one of its members to edit that alone.
   */
  private groupAngles = new Map<string, { angle: number; sig: string }>();

  private handleTargets(): Markup[] {
    const store = this.store;
    if (!store || this.state.selected.size === 0) return [];
    const ms = [...this.state.selected].map((id) => store.get(id)).filter((m): m is Markup => !!m);
    if (ms.length !== this.state.selected.size) return [];
    // No handles on what this person may not change.
    if (!ms.every((m) => store.mayEdit(m))) return [];
    if (ms.length === 1) return ms;
    // A Cloud+ (a cloud and its callout) keeps the handles of both; a callout comes first so its arrow
    // tip wins where it sits on a corner of the cloud.
    return isCloudPlus(ms) ? ms.sort((a, b) => Number(b.type === 'callout') - Number(a.type === 'callout')) : [];
  }

  /**
   * The group selected as a whole (every member, and nothing else, on one page): its members and the
   * box around them. `editable` is false when someone may not change a member, so no handles show.
   */
  private groupSelection(): { ids: string[]; groupId: string; markups: Markup[]; frame: GroupFrame; editable: boolean } | null {
    const store = this.store;
    if (!store || this.state.selected.size < 2) return null;
    const ms = [...this.state.selected].map((id) => store.get(id)).filter((m): m is Markup => !!m);
    if (ms.length !== this.state.selected.size) return null;
    const groupId = ms[0]!.groupId;
    if (!groupId || ms.some((m) => m.groupId !== groupId || m.pageIndex !== ms[0]!.pageIndex)) return null;
    // Only the whole group counts; a group selected along with other markups moves as one.
    if (store.all().some((m) => m.groupId === groupId && !this.state.selected.has(m.id))) return null;
    if (isCloudPlus(ms)) return null;
    return { ids: ms.map((m) => m.id), groupId, markups: ms, frame: groupFrame(ms, this.groupAngle(groupId, ms)), editable: !store.readOnly && ms.every((m) => !this.frozen(m)) };
  }

  /**
   * The groups selected whole on a page when `groupSelection` has no single box to give: several
   * groups, or a group among other markups. Each shows a box without handles around its members.
   */
  private selectedGroups(pageIndex: number): { groupId: string; markups: Markup[] }[] {
    // One markup, or a Cloud+ alone, keeps its own handles.
    if (!this.store || this.state.selected.size < 2 || this.handleTargets().length || this.groupSelection()) return [];
    const groups = new Map<string, Markup[]>();
    const partial = new Set<string>();
    for (const m of this.store.all()) {
      if (!m.groupId) continue;
      if (!this.state.selected.has(m.id)) partial.add(m.groupId);
      else if (m.pageIndex === pageIndex) groups.set(m.groupId, [...(groups.get(m.groupId) ?? []), m]);
    }
    return [...groups].filter(([id, ms]) => ms.length > 1 && !partial.has(id)).map(([groupId, markups]) => ({ groupId, markups }));
  }

  /** How far a group's box is turned: kept while its members stay as that turn left them (an undo or edit resets it). */
  private groupAngle(groupId: string, ms: readonly Markup[]): number {
    const kept = this.groupAngles.get(groupId);
    return kept && kept.sig === groupSig(ms) ? kept.angle : 0;
  }

  /** The group a single selected member belongs to (two or more members), for getting back to editing it whole. */
  private parentGroup(): { ids: string[]; frame: GroupFrame } | null {
    const store = this.store;
    if (!store || this.state.selected.size !== 1) return null;
    const m = store.get([...this.state.selected][0]!);
    if (!m?.groupId) return null;
    const mates = store.all().filter((x) => x.groupId === m.groupId && x.pageIndex === m.pageIndex);
    if (mates.length < 2 || isCloudPlus(mates)) return null;
    return { ids: mates.map((x) => x.id), frame: groupFrame(mates.map((x) => this.previewOf(x)), this.groupAngle(m.groupId, mates)) };
  }

  /** The picked items of a count (0-based), still inside it. */
  countItemsOf(id: string): number[] {
    const picked = this.state.countItems;
    const n = this.store?.get(id)?.points.length ?? 0;
    return picked?.id === id ? picked.indices.filter((i) => i < n) : [];
  }

  /** The item of count `id` under `at` (0-based), or -1. */
  countItemAt(id: string, at: Point): number {
    const m = this.store?.get(id);
    if (m?.type !== 'count') return -1;
    const tol = this.hitPx / this.viewer.zoomFor(m.pageIndex);
    return m.points.findIndex(([x, y]) => Math.abs(x - at[0]) <= tol && Math.abs(y - at[1]) <= tol);
  }

  /** Picks an item of a count: just it, toggled in or out of the picked ones, or everything from the last picked to it. */
  pickCountItem(id: string, index: number, how: 'set' | 'toggle' | 'range' = 'set') {
    const m = this.store?.get(id);
    if (m?.type !== 'count' || index < 0 || index >= m.points.length) return;
    const now = this.countItemsOf(id);
    let next: number[];
    if (how === 'toggle') next = now.includes(index) ? now.filter((i) => i !== index) : [...now, index];
    else if (how === 'range' && now.length) {
      const [a, b] = [Math.min(now.at(-1)!, index), Math.max(now.at(-1)!, index)];
      next = [...new Set([...now, ...Array.from({ length: b - a + 1 }, (_, i) => a + i)])];
    } else next = [index];
    this.setState({ countItems: next.length ? { id, indices: next.sort((x, y) => x - y) } : null });
  }

  /** Whether the count may be split here: one the user can edit. */
  canSplitCount(id: string): boolean {
    const m = this.store?.get(id);
    return m?.type === 'count' && !this.store!.readOnly && !this.frozen(m);
  }

  /** Split Count from Here: item `index` and the ones after it become a new count; the earlier ones stay. */
  splitCountFrom(id: string, index: number): boolean {
    const m = this.store?.get(id);
    return !!m && this.splitCountItems(id, itemsFrom(m, index));
  }

  /** Split Count by Selected: the picked items become a new count; the rest stay. */
  splitCountBySelected(id: string): boolean {
    return this.splitCountItems(id, this.countItemsOf(id));
  }

  /** Delete Selected from Count: takes the items at `indices` out; the rest stay one markup, renumbered. */
  deleteCountItems(id: string, indices: readonly number[]): boolean {
    const store = this.store;
    const m = store?.get(id);
    if (!store || !m || !this.canSplitCount(id)) return false;
    const points = removeCountItems(m, indices);
    if (!points) return false;
    store.checkpoint();
    store.update(id, { points, modifiedAt: Date.now() });
    this.setState({ countItems: null });
    return true;
  }

  private splitCountItems(id: string, indices: readonly number[]): boolean {
    const store = this.store;
    const m = store?.get(id);
    if (!store || !m || !this.canSplitCount(id)) return false;
    const now = Date.now();
    const split = splitCount(m, indices, crypto.randomUUID(), now);
    if (!split) return false;
    store.checkpoint();
    store.batch(() => {
      store.update(id, { points: split.keep, modifiedAt: now });
      store.add({ ...split.moved, status: 'none', author: this.options.author() });
    });
    this.select([split.moved.id]);
    return true;
  }

  /** The 1, 2, 3... beside each item of a selected count, and a ring on the picked ones. */
  private drawCountNumbers(ctx: CanvasRenderingContext2D, m: Markup, zoom: number) {
    const px = 1 / zoom;
    const r = markerSize(m);
    const picked = new Set(this.state.selected.has(m.id) ? this.countItemsOf(m.id) : []);
    ctx.save();
    ctx.font = `600 ${11 * px}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.lineJoin = 'round';
    m.points.forEach(([x, y], i) => {
      if (picked.has(i)) {
        ctx.beginPath();
        ctx.arc(x, y, r + 3 * px, 0, Math.PI * 2);
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = 2 * px;
        ctx.stroke();
      }
      const label = String(i + 1);
      ctx.lineWidth = 3 * px;
      ctx.strokeStyle = '#ffffff';
      ctx.strokeText(label, x + r, y - r);
      ctx.fillStyle = picked.has(i) ? '#2563eb' : '#111827';
      ctx.fillText(label, x + r, y - r);
    });
    ctx.restore();
  }

  /**
   * Midpoint knobs between the vertices of a selected outline or path: drag one to add a vertex. A
   * polylength showing its segment lengths has a knob on each length instead, to drag it aside.
   */
  private drawVertexKnobs(ctx: CanvasRenderingContext2D, m: Markup, zoom: number) {
    if (this.frozen(m)) return;
    const px = 1 / zoom;
    ctx.save();
    ctx.lineWidth = px;
    ctx.strokeStyle = '#3b82f6';
    const labels = segmentLabels(m);
    ctx.fillStyle = labels.length ? '#facc15' : 'rgba(59, 130, 246, 0.35)';
    for (const { at } of labels.length ? labels : midpoints(m)) {
      ctx.beginPath();
      ctx.arc(at[0], at[1], 3 * px, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  /** A diamond on each middle segment of a selected elbow connector: drag one to move the segment. */
  private drawSegmentHandles(ctx: CanvasRenderingContext2D, m: Markup, zoom: number) {
    const r = 4 / zoom;
    ctx.save();
    ctx.lineWidth = 1 / zoom;
    ctx.strokeStyle = '#a16207';
    ctx.fillStyle = '#facc15';
    for (const { at } of routeHandles(m.points, m.connect?.bends)) {
      ctx.beginPath();
      ctx.moveTo(at[0], at[1] - r);
      ctx.lineTo(at[0] + r, at[1]);
      ctx.lineTo(at[0], at[1] + r);
      ctx.lineTo(at[0] - r, at[1]);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Picks a Tool Library tool: its markup type, drawing with its own style until another tool is chosen. */
  /** Arms the Flowchart Shape tool with `kind` (Diagram tab). */
  setFlowShape(kind: FlowShapeKind) {
    this.setTool('flowShape');
    this.setState({ flowShape: kind });
  }

  /** Diagram › Change Shape: the selected flowchart shapes become `kind`, keeping their box, text and connectors. */
  changeFlowShape(kind: FlowShapeKind) {
    const store = this.store;
    const changing = this.editable().filter((m) => m.type === 'flowShape' && (m.flowShape ?? 'process') !== kind);
    if (!store || store.readOnly || !changing.length) return;
    store.checkpoint();
    store.batch(() => {
      for (const m of changing) store.update(m.id, { flowShape: kind });
    });
  }

  /** Whether a connector's segments can be moved by hand: an elbow connector that can be edited. */
  private reroutable(m: Markup): boolean {
    return m.type === 'connector' && (m.connect?.route ?? 'elbow') === 'elbow' && !this.frozen(m) && !this.store?.readOnly;
  }

  /** The connector with a hand-set route (or none: routed automatically again), its points routed by it. */
  private withBends(m: Markup, bends: ManualRoute | undefined): Markup {
    const { bends: _, ...rest } = m.connect ?? {};
    const connect: ConnectorLinks = bends ? { ...rest, bends } : rest;
    const next = { ...m, connect };
    return { ...next, points: routeConnector(next, (id) => this.store?.get(id)) };
  }

  private setBends(m: Markup, bends: ManualRoute | undefined) {
    const next = this.withBends(m, bends);
    this.store?.update(m.id, { connect: next.connect, points: next.points });
  }

  /**
   * One connector's route, whatever else is selected: right angles, straight, or `reset` to drop the
   * segments set by hand and route it automatically again.
   */
  setRouteOf(id: string, route: 'elbow' | 'straight' | 'reset') {
    const store = this.store;
    const m = store?.get(id);
    if (!store || store.readOnly || !m || m.type !== 'connector' || this.frozen(m)) return;
    store.checkpoint();
    if (route === 'reset') return this.setBends(m, undefined);
    const next = { ...m, connect: { ...m.connect, route } };
    store.update(id, { connect: next.connect, points: routeConnector(next, (x) => store.get(x)) });
  }

  /** How connectors bend: new ones, and the selected ones as one undo step. */
  setConnectorRoute(route: 'elbow' | 'straight') {
    this.setState({ connectorRoute: route });
    const store = this.store;
    const targets = this.editable().filter((m) => m.type === 'connector' && (m.connect?.route ?? 'elbow') !== route);
    if (!store || store.readOnly || !targets.length) return;
    store.checkpoint();
    store.batch(() => {
      for (const m of targets) store.update(m.id, { connect: { ...m.connect, route } });
    });
  }

  /**
   * The shape a connector end at `p` glues to, and the side when it is dropped on one of the
   * shape's connection points (else the side facing the other end is used, and changes as they move).
   */
  private glueAt(pageIndex: number, p: Point, exclude?: string): { shape: Markup; side?: Side } | null {
    const zoom = this.viewer.zoomFor(pageIndex);
    const reach = (this.hitPx * 1.6) / zoom;
    const shapes = this.pageMarkups(pageIndex)
      .filter((m) => m.id !== exclude && canConnect(m))
      .reverse();
    for (const shape of shapes) {
      const near = anchorsOf(shape).find((a) => Math.hypot(a.at[0] - p[0], a.at[1] - p[1]) <= reach);
      if (near) return { shape, side: near.side };
    }
    const hit = shapes.find((m) => hitTest(m, p, this.hitPx / zoom));
    return hit ? { shape: hit } : null;
  }

  /** A connector drawn from `from` to `to`, its ends glued to the shapes there and routed between them. */
  private connectorBetween(m: Markup, from: Point, to: Point): Markup {
    const a = this.glueAt(m.pageIndex, from);
    const b = this.glueAt(m.pageIndex, to, a?.shape.id);
    const connect: ConnectorLinks = { route: m.connect?.route ?? this.state.connectorRoute };
    if (a) connect.from = { id: a.shape.id, ...(a.side ? { side: a.side } : {}) };
    if (b) connect.to = { id: b.shape.id, ...(b.side ? { side: b.side } : {}) };
    const next = { ...m, points: [from, to], connect };
    return { ...next, points: routeConnector(next, (id) => this.store?.get(id)) };
  }

  /** A connector with end `end` (0 the start, 1 the end) dragged to `p`: glued to the shape there, or loose. */
  private connectorEndMoved(m: Markup, end: number, p: Point): Markup {
    const key = end === 0 ? 'from' : 'to';
    const other = m.connect?.[end === 0 ? 'to' : 'from'];
    const glue = this.glueAt(m.pageIndex, p, other?.id);
    const connect: ConnectorLinks = { ...m.connect };
    if (glue) connect[key] = { id: glue.shape.id, ...(glue.side ? { side: glue.side } : {}) };
    else delete connect[key];
    // A route set by hand was for the old end: glued elsewhere, the connector is routed afresh.
    const was = m.connect?.[key];
    if (connect.bends && (was?.id !== connect[key]?.id || was?.side !== connect[key]?.side)) delete connect.bends;
    const next = { ...m, points: end === 0 ? [p, m.points[m.points.length - 1]!] : [m.points[0]!, p], connect };
    return { ...next, points: routeConnector(next, (id) => this.store?.get(id)) };
  }

  /** The one selected markup a connector can glue to, if that is what is selected. */
  private selectedShape(): Markup | null {
    const ms = this.editable();
    return ms.length === 1 && canConnect(ms[0]!) ? ms[0]! : null;
  }

  /**
   * Adds a Process step beside the selected shape (toward `side`), joined to it by a connector,
   * and starts typing its text: a flowchart grows a step at a time (Change Shape makes it a
   * decision or another shape). It moves on past shapes already there.
   */
  addNextShape(side: Side): boolean {
    const store = this.store;
    const from = this.selectedShape();
    if (!store || store.readOnly || !from) return false;
    const kind: FlowShapeKind = 'process';
    const b = boundsOf(from.points);
    const [w, h] = from.type === 'flowShape' && (from.flowShape ?? 'process') === kind ? [b.w, b.h] : (FLOW_SHAPES.find((s) => s.kind === kind)?.size ?? [120, 60]);
    const gap = 40;
    const [dx, dy] = side === 'bottom' ? [0, 1] : side === 'top' ? [0, -1] : side === 'right' ? [1, 0] : [-1, 0];
    let x = dx ? (dx > 0 ? b.x + b.w + gap : b.x - gap - w) : b.x + b.w / 2 - w / 2;
    let y = dy ? (dy > 0 ? b.y + b.h + gap : b.y - gap - h) : b.y + b.h / 2 - h / 2;
    const others = this.pageMarkups(from.pageIndex).filter((m) => m.id !== from.id && canConnect(m)).map((m) => boundsOf(m.points));
    const overlaps = () => others.some((r) => r.x < x + w && x < r.x + r.w && r.y < y + h && y < r.y + r.h);
    for (let i = 0; i < 50 && overlaps(); i++) {
      x += dx * (w + gap);
      y += dy * (h + gap);
    }
    const shape = this.newMarkup('flowShape', from.pageIndex, [[x, y], [x + w, y + h]]);
    shape.flowShape = kind;
    // A step after a flowchart shape looks like it.
    if (from.type === 'flowShape') shape.style = { ...from.style };
    const connector = this.newMarkup('connector', from.pageIndex, [[b.x + b.w / 2, b.y + b.h / 2], [x + w / 2, y + h / 2]]);
    connector.connect = { from: { id: from.id }, to: { id: shape.id }, route: this.state.connectorRoute };
    connector.createdAt = shape.createdAt + 1;
    store.checkpoint();
    store.batch(() => {
      store.add(shape);
      store.add(connector);
    });
    this.setState({ tool: 'select', selected: new Set([shape.id]) });
    this.options.onEditText(shape.id);
    return true;
  }

  /**
   * Joins the selected shapes one after another with connectors, in reading order: top to bottom
   * when they are spread more up and down, else left to right. Pairs already joined are skipped.
   */
  connectSelected(): number {
    const store = this.store;
    const shapes = this.editable().filter((m) => canConnect(m));
    if (!store || store.readOnly || shapes.length < 2) return 0;
    const centre = (m: Markup): Point => {
      const b = boundsOf(m.points);
      return [b.x + b.w / 2, b.y + b.h / 2];
    };
    const cs = shapes.map(centre);
    const spread = (i: 0 | 1) => Math.max(...cs.map((c) => c[i])) - Math.min(...cs.map((c) => c[i]));
    const [major, minor] = spread(1) >= spread(0) ? [1, 0] : [0, 1];
    // Shapes in line to within the tolerance (a point: clicks rarely line up exactly) count as in line, so the other axis decides.
    // A tolerance of 0 still groups shapes exactly level.
    const tolerance = settings.get().connectInLineTolerance;
    // Grouping from each group's first shape keeps that a consistent order; comparing pairs would not be.
    const byMajor = [...shapes].sort((a, b) => centre(a)[major]! - centre(b)[major]!);
    const ordered: Markup[] = [];
    for (let i = 0; i < byMajor.length; ) {
      let j = i + 1;
      while (j < byMajor.length) {
        const delta = centre(byMajor[j]!)[major]! - centre(byMajor[i]!)[major]!;
        if (delta !== 0 && !(delta < tolerance)) break;
        j++;
      }
      ordered.push(...byMajor.slice(i, j).sort((a, b) => centre(a)[minor]! - centre(b)[minor]!));
      i = j;
    }
    const joined = new Set(
      store
        .forPage(ordered[0]!.pageIndex)
        .filter((m) => m.type === 'connector' && m.connect?.from && m.connect.to)
        .flatMap((m) => [`${m.connect!.from!.id}>${m.connect!.to!.id}`, `${m.connect!.to!.id}>${m.connect!.from!.id}`]),
    );
    const made: Markup[] = [];
    for (let i = 1; i < ordered.length; i++) {
      const [a, b] = [ordered[i - 1]!, ordered[i]!];
      if (a.pageIndex !== b.pageIndex || joined.has(`${a.id}>${b.id}`)) continue;
      const c = this.newMarkup('connector', a.pageIndex, [centre(a), centre(b)]);
      c.connect = { from: { id: a.id }, to: { id: b.id }, route: this.state.connectorRoute };
      c.createdAt += i;
      made.push(c);
    }
    if (!made.length) return 0;
    store.checkpoint();
    store.batch(() => {
      for (const c of made) store.add(c);
    });
    return made.length;
  }

  usePreset(preset: { id: string; type: MarkupType; style: MarkupStyle; subject?: string }) {
    this.setTool(preset.type, preset);
  }

  /** Updates the armed Tool Library preset's subject when that tool is renamed while active. */
  renamePreset(id: string, subject: string) {
    const { preset } = this.state;
    if (!preset || preset.id !== id) return;
    this.setState({
      preset: {
        ...preset,
        subject,
        ...(preset.template ? { template: preset.template.map((m) => ({ ...m, subject })) } : {}),
      },
    });
  }

  /**
   * Ctrl-click on a vertex: smooth (curves through it as arcs of the circle through it and its
   * neighbours) or corner (both segments straight). It counts as smooth when both segments meeting
   * there are curved; anything else is made smooth. The ends of an open path have one segment and
   * are left alone.
   */
  private toggleSmooth(m: Markup, index: number) {
    const store = this.store;
    if (!store) return;
    const hv = holeVertexAt(m, index);
    const ring = hv ? m.holes![hv.hole]! : m.points;
    const vi = hv ? hv.vertex : index;
    const n = ring.length;
    const closed = hv ? n > 2 : TYPE_INFO[m.type].closed && n > 2;
    if (!closed && (vi <= 0 || vi >= n - 1)) return;
    const before = (vi - 1 + n) % n;
    const curBulges = hv ? m.holeBulges?.[hv.hole] ?? undefined : m.bulges;
    const smooth = !!curBulges?.[before] && !!curBulges?.[vi];
    const next = smooth ? { before: 0, after: 0 } : smoothBulgesAt(ring, vi, closed);
    if (!next) return;
    const edges = closed ? n : n - 1;
    const out = Array.from({ length: edges }, (_, i) => (i === before ? next.before : i === vi ? next.after : (curBulges?.[i] ?? 0)));
    store.checkpoint();
    store.update(m.id, hv ? withHoleBulgeList(m, hv.hole, out) : { bulges: out.some(Boolean) ? out : undefined });
    store.checkpoint();
  }

  /** Which segment of a measurement is under a page point (within the usual reach), for the right-click menu. */
  segmentAt(id: string, pt: Point): { segment: number; curved: boolean; hole?: number } | null {
    const m = this.store?.get(id);
    if (!m || !ARC_TYPES.has(m.type) || !canEditVertices(m)) return null;
    const hit = segmentHit(m, pt, (this.hitPx * 1.5) / this.viewer.zoomFor(m.pageIndex));
    if (!hit) return null;
    const curved = hit.hole !== undefined ? !!m.holeBulges?.[hit.hole]?.[hit.segment] : !!m.bulges?.[hit.segment];
    return hit.hole !== undefined ? { hole: hit.hole, segment: hit.segment, curved } : { segment: hit.segment, curved };
  }

  /** Right-click › Convert to Arc / Line: curves a measurement's segment (outward on a closed shape), or straightens it. */
  setSegmentCurve(id: string, segment: number, curved: boolean, hole?: number) {
    const store = this.store;
    const m = store?.get(id);
    if (!store || store.readOnly || !m || this.frozen(m) || !ARC_TYPES.has(m.type) || !canEditVertices(m)) return;
    const ring = hole !== undefined ? m.holes?.[hole] : m.points;
    if (!ring?.length) return;
    let sign = 1;
    if ((hole !== undefined || TYPE_INFO[m.type].closed) && ring.length > 2) {
      let twice = 0;
      ring.forEach((a, i) => {
        const b = ring[(i + 1) % ring.length]!;
        twice += a[0] * b[1] - b[0] * a[1];
      });
      // A positive bulge adds area on a positive outline, so that is outward.
      sign = twice < 0 ? -1 : 1;
    }
    store.checkpoint();
    store.update(id, withRingBulge(m, segment, curved ? sign * DEFAULT_BULGE : 0, hole));
    store.checkpoint();
  }

  /** The markup under a screen position (for context menus), or undefined. */
  markupAtClient(clientX: number, clientY: number): Markup | undefined {
    if (!this.store) return undefined;
    const page = this.viewer.pageNearClient(clientX, clientY);
    this.page = page;
    const p = toPoint(this.viewer.clientToPage(clientX, clientY, page));
    return this.hitAt(p) ?? this.overhangMarkupAt(p, page)?.markup;
  }

  /** Selects markups, together with the rest of any group they belong to. */
  select(ids: Iterable<string>) {
    this.stylePreview = null;
    this.setState({ selected: this.withGroups(ids) });
  }

  /** Selects exactly these markups, even part of a group (to edit one member of it alone). */
  selectOnly(ids: Iterable<string>) {
    this.stylePreview = null;
    this.setState({ selected: new Set(ids) });
  }

  /**
   * Shift+Space: selects the next markup down among those stacked under the pointer, starting with
   * the top one and wrapping round. A group counts as one markup.
   */
  selectNextUnderPointer(): boolean {
    const at = this.lastPointer;
    const { tool } = this.state;
    if (!at || this.gesture || (tool !== 'select' && tool !== 'pan' && tool !== 'selectText')) return false;
    this.page = at.pageIndex;
    const seen = new Set<string>();
    const stack = this.hitsAt(at.at).filter((m) => {
      const key = m.groupId ?? m.id;
      return !seen.has(key) && !!seen.add(key);
    });
    if (!stack.length) return false;
    // Where the selection is in the stack now (-1: nothing here is selected, so start at the top).
    const current = stack.findIndex((m) => this.state.selected.has(m.id));
    const next = stack[(current + 1) % stack.length]!;
    this.select([next.id]);
    this.cycled = next.id;
    this.viewer.refreshPointerCursor();
    return true;
  }

  /** Whether these tools are editing this drawing (the one on screen in their pane). */
  owns(store: MarkupDocument): boolean {
    return this.store === store;
  }

  /**
   * Places a markup the way finishing its tool does: the armed tool's defaults, one undo step,
   * then the new markup is selected. A note, flag, or typewriter given one point grows a box
   * sized for the current zoom.
   */
  place(type: MarkupType, pageIndex: number, points: Point[], extras?: { text?: string; comment?: string; subject?: string }): Markup {
    const store = this.store;
    if (!store) throw new Error(msg('No document is open.'));
    if (store.readOnly) throw new Error(msg('This drawing is read-only.'));
    const zoom = this.viewer.zoomFor(pageIndex) || 1;
    let placed = points;
    if (points.length === 1 && (type === 'note' || type === 'flag' || type === 'typewriter')) {
      const a = points[0]!;
      if (type === 'typewriter') {
        const size = (this.state.preset?.type === type ? this.state.preset.style?.fontSize : undefined) ?? this.state.styles[type]?.fontSize ?? 12;
        placed = [a, [a[0] + size * 4, a[1] + size * 1.2 + 8]];
      } else {
        const s = NOTE_PX / zoom;
        placed = [a, [a[0] + s * (type === 'flag' ? 0.8 : 1), a[1] + s]];
      }
    }
    const markup = this.newMarkup(type, pageIndex, placed);
    if (extras?.text) markup.text = extras.text;
    if (extras?.comment) markup.comment = extras.comment;
    if (extras?.subject) markup.subject = extras.subject;
    store.checkpoint();
    store.add(markup);
    this.options.onCreated?.(markup);
    this.select([markup.id]);
    return store.get(markup.id) ?? markup;
  }

  /** `ids` plus every markup sharing a group with one of them. */
  private withGroups(ids: Iterable<string>): Set<string> {
    const out = new Set(ids);
    if (!this.store) return out;
    const groups = new Set([...out].map((id) => this.store!.get(id)?.groupId).filter((g): g is string => !!g));
    if (groups.size) for (const m of this.store.all()) if (m.groupId && groups.has(m.groupId)) out.add(m.id);
    return out;
  }

  /**
   * Locked, or someone else's markup this person may not edit (in a Live Session): it cannot be
   * moved, reshaped, restyled or deleted.
   */
  private frozen(m: Markup): boolean {
    return !!m.locked || (!!this.store && !this.store.mayEdit(m));
  }

  /** Selected markups that exist and can be edited (not frozen). */
  private editable(): Markup[] {
    if (!this.store) return [];
    return [...this.state.selected].map((id) => this.store!.get(id)).filter((m): m is Markup => !!m && !this.frozen(m));
  }

  /** Writes new points for markups as one undo step. */
  private movePoints(moves: Map<string, Partial<Markup>>) {
    if (!this.store || this.store.readOnly || !moves.size) return;
    const store = this.store;
    store.checkpoint();
    store.batch(() => {
      for (const [id, geometry] of moves) store.update(id, geometry);
    });
  }

  /** Moves the selected markups by a page-space offset (points) as one undo step. */
  nudgeSelected(dxPts: number, dyPts: number) {
    if (!dxPts && !dyPts) return;
    const moves = new Map<string, Geometry>();
    for (const m of this.editable()) moves.set(m.id, moved(m, dxPts, dyPts));
    this.movePoints(moves);
  }

  /**
   * Arrow-key nudge: one step in a screen direction (-1, 0 or 1 per axis). A step is 5 screen px
   * (50 with `large`), or one grid spacing (ten with `large`) when snapping to the grid. Turned into
   * page space the way a drag is, so it follows the zoom and any view rotation; markups on different
   * pages each get the offset of their own page, all as one undo step.
   */
  nudgeScreen(sx: -1 | 0 | 1, sy: -1 | 0 | 1, large: boolean) {
    const s = settings.get();
    const grid = s.snapToGrid ? gridSpacingPoints(s) : 0;
    const px = large ? 50 : 5;
    const offsets = new Map<number, Point>();
    const offsetFor = (page: number): Point => {
      let o = offsets.get(page);
      if (!o) {
        const a = this.viewer.clientToPage(0, 0, page);
        const b = this.viewer.clientToPage(sx * px, sy * px, page);
        o = [b[0] - a[0], b[1] - a[1]];
        if (grid) {
          // Whole grid squares along the page axis the screen direction maps onto.
          const step = grid * (large ? 10 : 1);
          o = Math.abs(o[0]) >= Math.abs(o[1]) ? [Math.sign(o[0]) * step, 0] : [0, Math.sign(o[1]) * step];
        }
        offsets.set(page, o);
      }
      return o;
    };
    const moves = new Map<string, Geometry>();
    for (const m of this.editable()) {
      const [dx, dy] = offsetFor(m.pageIndex);
      if (dx || dy) moves.set(m.id, moved(m, dx, dy));
    }
    this.movePoints(moves);
  }

  /** Lines the selected markups up on an edge or centre line of their combined bounds. */
  alignSelected(how: Alignment) {
    this.movePoints(align(this.editable(), how));
  }

  /** Spaces three or more selected markups evenly. */
  distributeSelected(axis: Axis) {
    this.movePoints(distribute(this.editable(), axis));
  }

  /** Moves the selected markups, keeping their layout, so their combined centre is the centre of the page (each page's own selection on its own page). */
  centerSelectedOnPage() {
    const byPage = new Map<number, Markup[]>();
    for (const m of this.editable()) byPage.set(m.pageIndex, [...(byPage.get(m.pageIndex) ?? []), m]);
    const moves = new Map<string, Geometry>();
    for (const [page, ms] of byPage) {
      const size = this.viewer.pageSize(page);
      if (!size) continue;
      for (const [id, g] of centerOnPage(ms, size.width, size.height)) moves.set(id, g);
    }
    this.movePoints(moves);
  }

  /**
   * Resizes the selected markups to the width, height or both of the first one selected (the one
   * clicked first; the selection keeps its click order), each group as one object. That one sets
   * the size even when it is locked; a group with a locked member is not resized.
   */
  matchSizeSelected(kind: 'width' | 'height' | 'both') {
    const selected = [...this.state.selected].map((id) => this.store?.get(id)).filter((m): m is Markup => !!m);
    this.movePoints(matchSize(selected, kind, (m) => this.frozen(m)));
  }

  /**
   * Mirrors the selected markups across their centre. A picture is mirrored too, since a plain
   * rectangle turned over about its own centre would look exactly as it did.
   */
  flipSelected(axis: Axis) {
    const ms = this.editable();
    this.movePoints(flip(ms, axis));
    const store = this.store;
    if (!store) return;
    for (const m of ms) {
      if (!isImageType(m.type) || !m.image) continue;
      // A cropped picture is turned over with its crop, so the same part stays shown.
      const crop = cropOf(m);
      // A vector Snapshot is turned over as it is drawn, not in its PDF.
      const vector = hasVector(m) ? mirrorVector(m.vector, axis) : undefined;
      void mirrorDataUrl(m.image, axis).then((image) => image && store.update(m.id, { image, ...(crop ? { crop: mirrorCrop(crop, axis) } : {}), ...(vector ? { vector } : {}) }), () => undefined);
    }
  }

  /**
   * The picture Crop Image works on: the one selected, or else the topmost unlocked picture on the
   * page under the middle of the box drawn.
   */
  private cropTarget(pageIndex: number, middle: Point): Markup | null {
    const picked = this.editable().filter((m) => m.type === 'image' && m.image && m.pageIndex === pageIndex);
    if (picked.length === 1) return picked[0]!;
    if (!this.store) return null;
    const under = this.store
      .all()
      .filter((m) => m.type === 'image' && m.image && m.pageIndex === pageIndex && !this.frozen(m) && inBox(boundsOf(m.points), unrotate(m, middle)));
    return under[under.length - 1] ?? null;
  }

  /** Crop Image: keeps the part of the picture between two corners, as one undo step, and selects it. */
  private cropImageTo(pageIndex: number, a: Point, b: Point) {
    const target = this.cropTarget(pageIndex, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
    const change = target ? cropImage(target, a, b) : null;
    if (!target || !change || !this.store) {
      this.setState({ tool: 'select' });
      return;
    }
    this.store.checkpoint();
    this.store.update(target.id, { ...change, modifiedAt: Date.now() });
    this.setState({ tool: 'select', selected: new Set([target.id]) });
  }

  /** Reset Crop: shows the selected cropped pictures whole again, at the same size, as one undo step. */
  resetCropSelected() {
    const store = this.store;
    const ms = this.editable().filter((m) => m.type === 'image' && cropOf(m));
    if (!store || !ms.length) return;
    store.checkpoint();
    store.batch(() => {
      for (const m of ms) {
        const change = uncropImage(m);
        if (change) store.update(m.id, { ...change, modifiedAt: Date.now() });
      }
    });
  }

  /** Turns the selected rotatable markups to an angle, in degrees clockwise, as one undo step. */
  setRotation(degrees: number) {
    const ms = this.editable().filter((m) => ROTATABLE.has(m.type));
    if (!this.store || !ms.length || !Number.isFinite(degrees)) return;
    const rotation = ((Math.round(degrees * 100) / 100) % 360 + 360) % 360;
    const store = this.store;
    store.checkpoint();
    store.batch(() => {
      for (const m of ms) store.update(m.id, turnedTo(m, rotation));
    });
  }

  /** Joins the selected markups into one group (selected, moved and deleted together). */
  group() {
    const ms = this.editable();
    if (!this.store || this.store.readOnly || ms.length < 2) return;
    const groupId = crypto.randomUUID();
    const store = this.store;
    store.checkpoint();
    store.batch(() => {
      for (const m of ms) store.update(m.id, { groupId });
    });
  }

  /** Splits the selected groups back into separate markups. */
  ungroup() {
    if (!this.store || this.store.readOnly) return;
    const grouped = this.editable().filter((m) => m.groupId);
    if (!grouped.length) return;
    const store = this.store;
    store.checkpoint();
    store.batch(() => {
      for (const m of grouped) store.update(m.id, { groupId: undefined });
    });
  }

  /** Locks or unlocks the selected markups. */
  setLocked(locked: boolean) {
    if (!this.store || this.store.readOnly) return;
    const store = this.store;
    store.checkpoint();
    store.batch(() => {
      for (const id of this.state.selected) if (store.get(id)) store.update(id, { locked: locked || undefined });
    });
  }

  /** Copies the selected markups onto every other page at the same position. */
  applyToAllPages(pageCount: number) {
    this.applyToPages(Array.from({ length: pageCount }, (_, i) => i));
  }

  /** Copies the selected markups onto `pages` (0-based) at the same position, skipping each one's own page. */
  applyToPages(pages: readonly number[]) {
    const ms = this.editable();
    if (!this.store || this.store.readOnly || !ms.length) return;
    const now = Date.now();
    const store = this.store;
    store.checkpoint();
    let n = 0;
    store.batch(() => {
      for (const page of pages) {
        const groups = new Map<string, string>();
        const onPage = ms.filter((m) => m.pageIndex !== page);
        const ids = new Map(onPage.map((m) => [m.id, crypto.randomUUID()]));
        for (const m of relinkCopies(onPage, ids)) {
          const groupId = m.groupId ? (groups.get(m.groupId) ?? groups.set(m.groupId, crypto.randomUUID()).get(m.groupId)!) : undefined;
          store.add({ ...structuredClone(m), id: ids.get(m.id)!, pageIndex: page, groupId, status: 'none', author: this.options.author(), createdAt: now + n, modifiedAt: now + n });
          n++;
        }
      }
    });
  }

  /**
   * Copies the selection into a grid of `rows` × `columns` (the original is the top-left cell),
   * `gapX` / `gapY` points apart. The copies become the selection.
   */
  multiply(rows: number, columns: number, gapX: number, gapY: number) {
    const ms = this.editable();
    if (!this.store || this.store.readOnly || !ms.length || rows * columns < 2) return;
    const all = ms.map(shapeBounds);
    const x0 = Math.min(...all.map((b) => b.x));
    const y0 = Math.min(...all.map((b) => b.y));
    const bounds = { x: x0, y: y0, w: Math.max(...all.map((b) => b.x + b.w)) - x0, h: Math.max(...all.map((b) => b.y + b.h)) - y0 };
    const now = Date.now();
    const ids: string[] = [];
    const store = this.store;
    store.checkpoint();
    store.batch(() => {
      for (const [dx, dy] of multiplyOffsets(bounds, rows, columns, gapX, gapY)) {
        const groups = new Map<string, string>();
        const copyOf = new Map(ms.map((m) => [m.id, crypto.randomUUID()]));
        for (const m of relinkCopies(ms, copyOf)) {
          const id = copyOf.get(m.id)!;
          ids.push(id);
          const groupId = m.groupId ? (groups.get(m.groupId) ?? groups.set(m.groupId, crypto.randomUUID()).get(m.groupId)!) : undefined;
          store.add({ ...structuredClone(m), id, groupId, ...moved(m, dx, dy), status: 'none', author: this.options.author(), createdAt: now + ids.length, modifiedAt: now + ids.length });
        }
      }
    });
    this.select([...this.state.selected, ...ids]);
  }

  /** Temporarily previews a style patch on the selected markups (or selected table cells) without mutating the store. */
  previewStyle(patch: Partial<MarkupStyle> | null, type?: MarkupType) {
    if (!patch) {
      if (!this.stylePreview) return;
      this.stylePreview = null;
      this.viewer.invalidate();
      return;
    }
    const store = this.store;
    if (!store || !this.state.selected.size) return;
    if (type === 'table' && this.state.tableCells && Object.keys(patch).every(isCellStyleKey)) {
      const s = this.tableSelection();
      if (!s || this.frozen(s.markup)) return;
      this.stylePreview = { ids: new Set([s.markup.id]), patch, tableCells: { id: s.markup.id, range: s.range } };
      this.viewer.invalidate();
      return;
    }
    const ids = new Set<string>();
    for (const id of this.state.selected) {
      const m = store.get(id);
      if (m && !this.frozen(m) && (!type || m.type === type)) ids.add(id);
    }
    if (!ids.size) {
      if (this.stylePreview) {
        this.stylePreview = null;
        this.viewer.invalidate();
      }
      return;
    }
    this.stylePreview = { ids, patch };
    this.viewer.invalidate();
  }

  /** Updates the style for `type` (future markups) and applies it to selected markups of that type. */
  setStyle(type: MarkupType, patch: Partial<MarkupStyle>) {
    this.stylePreview = null;
    // With cells selected, the text settings are theirs: the table and the tool's defaults stay as they are.
    if (type === 'table' && this.state.tableCells && Object.keys(patch).every(isCellStyleKey)) {
      this.applyCellStyle(patch as Partial<CellFormat>);
      return;
    }
    const { preset } = this.state;
    // Restyling selected markups changes only them (as in Revu): the tool's default changes when
    // nothing of the type is selected, or with Set as Default.
    const restyling = [...this.state.selected].some((id) => this.store?.get(id)?.type === type);
    // A Tool Library tool keeps its own style; changing it leaves the type's defaults alone.
    if (restyling) {
      // The tool's default stays as it is.
    } else if (preset?.type === type && preset.style) this.setState({ preset: { ...preset, style: mergeStyle(preset.style, patch) } });
    else {
      const styles = { ...this.state.styles, [type]: mergeStyle(this.state.styles[type], patch) };
      this.setState({ styles });
      saveToolStyles(styles);
    }
    const store = this.store;
    if (!store) return;
    store.checkpoint();
    store.batch(() => {
      for (const id of this.state.selected) {
        const m = store.get(id);
        if (m && m.type === type && !this.frozen(m)) store.update(id, { style: mergeStyle(m.style, patch), ...tableOwnStyleCleared(m, patch) });
      }
    });
  }

  /** Changes the default style for new markups of `type`, without touching existing markups. */
  setDefaultStyle(type: MarkupType, patch: Partial<MarkupStyle>) {
    // A text highlight is made by the Highlight tool: it takes that tool's colour and opacity.
    if (type === 'textHighlight') {
      const look: Partial<MarkupStyle> = { stroke: patch.stroke, opacity: patch.opacity };
      type = 'highlighter';
      patch = Object.fromEntries(Object.entries(look).filter(([, v]) => v !== undefined));
    }
    this.setState({ styles: { ...this.state.styles, [type]: mergeStyle(this.state.styles[type], patch) } });
    saveToolStyles(this.state.styles);
  }

  /**
   * Saves a markup's style and metadata (subject, label, layer, and for measurements its assembly)
   * as the default for new markups of its tool, without touching existing markups.
   */
  setDefaultFromMarkup(m: Pick<Markup, 'type' | 'style' | 'subject' | 'label' | 'text' | 'layer' | 'assemblyId' | 'assemblyInputs' | 'measureScale'>) {
    this.setDefaultStyle(m.type, { ...m.style });
    const key = defaultTypeFor(m.type);
    const subject = (m.subject ?? '').trim() || undefined;
    const label = markupLabel(m) || undefined;
    const layer = m.layer || undefined;
    const assemblyId = isMeasureKind(m.type) && m.type !== 'angle' && m.type !== 'manual' && m.assemblyId ? m.assemblyId : undefined;
    const assemblyInputs = assemblyId && m.assemblyInputs && Object.keys(m.assemblyInputs).length ? { ...m.assemblyInputs } : undefined;
    const ms = isMeasureKind(m.type) && m.type !== 'count' && m.type !== 'angle' && m.type !== 'manual' ? m.measureScale : undefined;
    const measureUnit: MeasureUnitOverride | undefined = ms
      ? {
          unit: ms.unit,
          feetInches: ms.feetInches,
          precision: ms.precision,
          ...(ms.areaUnit !== undefined ? { areaUnit: ms.areaUnit } : {}),
          ...(ms.areaPrecision !== undefined ? { areaPrecision: ms.areaPrecision } : {}),
          ...(ms.volumeUnit !== undefined ? { volumeUnit: ms.volumeUnit } : {}),
          ...(ms.volumePrecision !== undefined ? { volumePrecision: ms.volumePrecision } : {}),
        }
      : undefined;
    const meta: ToolDefaults = {
      ...(subject ? { subject } : {}),
      ...(label ? { label } : {}),
      ...(layer ? { layer } : {}),
      ...(assemblyId ? { assemblyId } : {}),
      ...(assemblyInputs ? { assemblyInputs } : {}),
      ...(measureUnit ? { measureUnit } : {}),
    };
    const next = { ...this.state.defaults };
    if (Object.keys(meta).length) next[key] = meta;
    else delete next[key];
    this.setState({ defaults: next });
    saveToolDefaults(next);
  }

  /** Clears any saved default metadata (subject, label, layer, assembly) for `type`. */
  clearDefaultMetadata(type: MarkupType) {
    const key = defaultTypeFor(type);
    if (!(key in this.state.defaults)) return;
    const next = { ...this.state.defaults };
    delete next[key];
    this.setState({ defaults: next });
    saveToolDefaults(next);
  }

  /** Applies a style change to specific markups (of any type). Rapid changes merge into one undo step. */
  applyStyle(ids: Iterable<string>, patch: Partial<MarkupStyle>) {
    this.stylePreview = null;
    const store = this.store;
    if (!store) return;
    store.batch(() => {
      for (const id of ids) {
        const m = store.get(id);
        if (m && !this.frozen(m)) store.update(id, { style: mergeStyle(m.style, patch), ...tableOwnStyleCleared(m, patch) });
      }
    });
  }

  /**
   * Sets text style and background on the selected table cells, as in a spreadsheet: a field set to
   * undefined goes back to the table's. Rapid changes merge into one undo step.
   */
  applyCellStyle(patch: Partial<CellFormat>) {
    this.stylePreview = null;
    const s = this.tableSelection();
    const store = this.store;
    if (!s || !store || store.readOnly || this.frozen(s.markup)) return;
    store.batch(() => store.update(s.markup.id, { table: formatTableCells(s.markup, s.range, patch) }));
  }

  /** Takes every setting of its own off the selected cells, so they look like the rest of the table. */
  clearCellFormatting() {
    const s = this.tableSelection();
    const store = this.store;
    if (!s || !store || store.readOnly || this.frozen(s.markup)) return;
    store.checkpoint();
    store.update(s.markup.id, { table: clearTableFormats(s.markup, undefined, s.range) });
  }

  /** The text style of the selected cell (the first of several), with the table's under it. */
  selectedCellStyle(): MarkupStyle | null {
    const s = this.tableSelection();
    return s ? tableCellStyle(s.markup, s.range.row, s.range.col) : null;
  }

  /** The markup a click at a point on a page would take (for right-click menus). */
  markupAt(pt: PagePoint, pageIndex: number): Markup | undefined {
    return this.hitAt(pt as Point, pageIndex) ?? this.overhangMarkupAt(pt, pageIndex)?.markup;
  }

  /** Copies of the selected markups, for the clipboard. */
  copySelected(): Markup[] {
    if (!this.store) return [];
    return [...this.state.selected].map((id) => this.store!.get(id)).filter((m): m is Markup => !!m).map((m) => structuredClone(m));
  }

  /**
   * Pastes markups as new ones on `pageIndex`: with their top-left corner at `at`, exactly where
   * they were copied from (`'inPlace'`), or nudged from there (null). They become the selection.
   */
  paste(markups: readonly Markup[], pageIndex: number, at: PagePoint | 'inPlace' | null) {
    if (!this.store || this.store.readOnly || !markups.length) return;
    const all = markups.flatMap((m) => m.points);
    const minX = Math.min(...all.map((p) => p[0]));
    const minY = Math.min(...all.map((p) => p[1]));
    const [dx, dy] = at === 'inPlace' ? [0, 0] : at ? [at[0] - minX, at[1] - minY] : [12, 12];
    const groups = new Map<string, string>();
    const now = Date.now();
    const ids = markups.map(() => crypto.randomUUID());
    // Pasted connectors join the pasted copies of their shapes.
    const copyOf = new Map(markups.map((m, i) => [m.id, ids[i]!]));
    markups = relinkCopies(markups, copyOf);
    // On a server a reply is a response of its own, so a pasted markup's replies are made as new ones
    // after it, in the same step (the preference Bring replies when pasting markups). Off, the markup
    // is added as it was copied, and the document says its replies are not copied.
    const store = this.store;
    const replyStore = hasReplyFacet(store) && settings.get().pasteReplies ? store : null;
    const replying = replyStore !== null && markups.some((m) => m.replies?.length);
    this.store.checkpoint();
    const pasteAll = () => {
      markups.forEach((m, i) => {
        const id = ids[i]!;
        // Pasted groups stay grouped, as new groups of their own.
        const groupId = m.groupId ? (groups.get(m.groupId) ?? groups.set(m.groupId, crypto.randomUUID()).get(m.groupId)!) : undefined;
        this.store!.add({
          ...structuredClone(m),
          id,
          ...(replyStore ? { replies: undefined } : {}),
          pageIndex,
          groupId,
          locked: undefined,
          // A copy is a plain markup: the 3D issue stays shown by the original.
          bcf: undefined,
          // Preferences › Markup › Retain Layer Information when copying Markups.
          layer: settings.get().retainLayerOnCopy ? m.layer : (this.state.activeLayer ?? undefined),
          ...moved(m, dx, dy),
          status: 'none',
          author: this.options.author(),
          createdAt: now + i,
          modifiedAt: now + i,
        });
      });
      // Markups of one group (or sharing an issue) each carry that issue's whole thread: it is copied once,
      // in thread order, onto the first of them that carries it. Every pasted markup is in before any reply,
      // so a group's new issue is raised for all of them.
      const copyId = new Map<string, string>();
      let order = markups.length;
      markups.forEach((m, i) => {
        if (!replyStore || !m.replies?.length) return;
        const fresh = m.replies.filter((r) => !copyId.has(r.id));
        for (const r of fresh) copyId.set(r.id, crypto.randomUUID());
        const isFresh = new Set(fresh.map((r) => r.id));
        // The thread's order puts a reply after the one it answers; each gets a new id, and what it said.
        threadReplies(m.replies).forEach(({ reply }) => {
          if (!isFresh.has(reply.id)) return;
          replyStore.addReply(ids[i]!, {
            id: copyId.get(reply.id)!,
            author: this.options.author(),
            text: reply.text,
            createdAt: now + order++,
            ...(reply.parentId && copyId.has(reply.parentId) ? { parentId: copyId.get(reply.parentId) } : {}),
          });
        });
      });
    };
    if (replying) store.batch(pasteAll);
    else pasteAll();
    this.setTool('select');
    this.select(ids);
  }

  /**
   * Places copies of Tool Library markups on `pageIndex`, centred on `at`. They become the
   * selection unless the tool stays armed for more.
   */
  placeTemplate(template: readonly Markup[], pageIndex: number, at: PagePoint, keepTool = false, sequence = this.state.preset?.sequence) {
    if (!this.store || this.store.readOnly || !template.length) return;
    if (sequence) template = numberTemplate(template, sequence, this.store.all());
    const b = boundsOf(template.flatMap((m) => m.points));
    const dx = at[0] - (b.x + b.w / 2);
    const dy = at[1] - (b.y + b.h / 2);
    const now = Date.now();
    const fields = this.options.defaultFields?.();
    const ids = template.map(() => crypto.randomUUID());
    template = relinkCopies(template, new Map(template.map((m, i) => [m.id, ids[i]!])));
    // Each placement gets its own groups, so two copies of a Cloud+ do not move as one.
    const groups = new Map<string, string>();
    this.store.checkpoint();
    template.forEach((m, i) => {
      const id = ids[i]!;
      const groupId = m.groupId ? (groups.get(m.groupId) ?? groups.set(m.groupId, crypto.randomUUID()).get(m.groupId)!) : undefined;
      this.store!.add({
        ...structuredClone(m),
        id,
        groupId,
        pageIndex,
        ...moved(m, dx, dy),
        status: 'none',
        author: this.options.author(),
        createdAt: now + i,
        modifiedAt: now + i,
        ...(m.fields || !fields || !Object.keys(fields).length ? {} : { fields }),
        ...this.toolFieldsFor(m, this.state.preset),
      });
    });
    if (keepTool) return;
    this.setTool('select');
    this.select(ids);
  }

  /** Bring to front / forward / backward / send to back: markups draw in creation order. */
  arrange(ids: Iterable<string>, where: 'front' | 'back' | 'forward' | 'backward') {
    if (!this.store) return;
    const chosen = [...ids].map((id) => this.store!.get(id)).filter((m): m is Markup => !!m);
    if (!chosen.length) return;
    if (where === 'forward' || where === 'backward') {
      const moves = restack(this.store.forPage(chosen[0]!.pageIndex), new Set(chosen.map((m) => m.id)), where);
      if (!moves.size) return;
      const store = this.store;
      store.checkpoint();
      store.batch(() => {
        for (const [id, createdAt] of moves) store.update(id, { createdAt });
      });
      return;
    }
    const page = this.store.forPage(chosen[0]!.pageIndex).map((m) => m.createdAt);
    const edge = where === 'front' ? Math.max(...page) + 1 : Math.min(...page) - chosen.length;
    const store = this.store;
    store.checkpoint();
    store.batch(() => chosen.sort((a, b) => a.createdAt - b.createdAt).forEach((m, i) => store.update(m.id, { createdAt: edge + i })));
  }

  /**
   * Starts adding a leader to a callout (or turning a text box into a callout with one): the new
   * arrow tip follows the pointer until clicked (Escape or right-click cancels).
   */
  addCalloutLeader(id: string) {
    const m = this.store?.get(id);
    if (!this.store || this.store.readOnly || !m || !canAddLeader(m) || this.frozen(m)) return;
    const tip = this.lastPointer?.pageIndex === m.pageIndex ? this.lastPointer.at : null;
    this.setState({ tool: 'select', selected: new Set([id]) });
    this.setGesture({ kind: 'calloutLeader', id, tip });
  }

  /** Takes away a callout's most recently added leader (the first one stays). */
  removeCalloutLeader(id: string) {
    const m = this.store?.get(id);
    if (!this.store || !m || m.type !== 'callout' || this.frozen(m) || m.points.length < 6) return;
    this.store.checkpoint();
    this.store.update(id, { points: m.points.slice(0, m.points.length - 2) });
  }

  /** The selected markups a Delete takes away: none locked, and only what may be removed. */
  private deletable(): string[] {
    const store = this.store;
    if (!store) return [];
    const open = this.editable().map((m) => m.id);
    if (open.length || !hasReplyFacet(store)) return open;
    // Sent to another side and no longer open to change: a position carried here can still be taken off.
    return [...this.state.selected].filter((id) => !store.get(id)?.locked && store.mayRemove(id));
  }

  /** Whether Delete does anything to the selection, for the menus to say the same as the key. */
  canDeleteSelected(): boolean {
    return this.deletable().length > 0;
  }

  /** Deletes the selected markups, except locked ones (which stay selected). */
  deleteSelected() {
    if (!this.store || !this.state.selected.size) return;
    const doomed = this.deletable();
    if (!doomed.length) {
      // What was sent to another side cannot go; asking the document to says why.
      const store = this.store;
      const held = hasReplyFacet(store) ? [...this.state.selected].filter((id) => !store.get(id)?.locked && store.releaseHold(id)) : [];
      if (held.length) store.remove(held);
      return;
    }
    this.store.checkpoint();
    this.store.remove(doomed);
    this.setState({ selected: new Set([...this.state.selected].filter((id) => !doomed.includes(id))) });
  }

  /** Whether Resume works on this markup: a count or an open path, one the user may edit. */
  canResumeMarkup(id: string): boolean {
    const m = this.store?.get(id);
    return !!m && !!this.store && !this.store.readOnly && canResume(m) && !this.frozen(m);
  }

  /**
   * Resume: carries on a finished count or open line. New points go into the same markup (its
   * subject, label, layer, style and total stay), one undo step each. A line grows from the end
   * nearest `near` (default: its last point); when that is the first point the point order, and
   * the curves between points, are turned around first. Escape, Enter, a double-click or another
   * tool ends it.
   */
  resume(id: string, near?: Point): boolean {
    const store = this.store;
    const m = store?.get(id);
    if (!store || !m || !this.canResumeMarkup(id)) return false;
    let points = m.points.map((p): Point => [p[0], p[1]]);
    let bulges = m.bulges ? [...m.bulges] : undefined;
    if (m.type !== 'count' && near && points.length > 1) {
      const first = points[0]!;
      const last = points.at(-1)!;
      if (Math.hypot(near[0] - first[0], near[1] - first[1]) < Math.hypot(near[0] - last[0], near[1] - last[1])) {
        const turned = reversedMarkup(m);
        points = turned.points!.map((p): Point => [p[0], p[1]]);
        bulges = turned.bulges;
        store.checkpoint();
        store.update(id, { points, ...(bulges ? { bulges } : {}), modifiedAt: Date.now() });
      }
    }
    this.setTool(m.type);
    if (this.state.tool !== m.type) return false;
    this.select([id]);
    const at = points.at(-1)!;
    this.setGesture({ kind: 'multi', markup: { ...structuredClone(m), points, ...(bulges ? { bulges } : {}) }, hover: at, down: at, calibrate: false, resume: { id, base: points.length, origin: points[0]! } });
    return true;
  }

  /** A point added to a resumed markup goes straight into the store, as its own undo step. */
  private commitResumed(g: Extract<Gesture, { kind: 'multi' }>) {
    if (!g.resume || !this.store) return;
    this.store.checkpoint();
    this.store.update(g.resume.id, { points: g.markup.points.map((p): Point => [p[0], p[1]]), modifiedAt: Date.now() });
  }

  /** Keeps a resumed markup's gesture in step with the store (undo takes points off; deleting it ends the resume). */
  private syncResumed(store: MarkupDocument & LinkFacet) {
    const g = this.gesture;
    if (g?.kind !== 'multi' || !g.resume) return;
    const m = store.get(g.resume.id);
    // Undone back past where it was resumed (or deleted): nothing left to continue.
    if (!m || m.points.length < g.resume.base || (m.points.length === g.resume.base && (m.points[0]![0] !== g.resume.origin[0] || m.points[0]![1] !== g.resume.origin[1]))) {
      this.setGesture(null);
      return;
    }
    if (m.points.length !== g.markup.points.length) {
      g.markup = { ...structuredClone(m) };
      g.down = m.points.at(-1)!;
    }
  }

  /** Escape: finish a markup in progress and leave the tool, else abandon the gesture, else leave the tool, else clear the selection. */
  cancel() {
    if (this.pickedText) {
      this.clearTextSelection();
      return;
    }
    if (this.cad?.picks.length) {
      // Escape steps back to the tool's first pick, then leaves it.
      this.cad.picks = [];
      this.setState({ cad: { picks: 0, error: null } });
      return;
    }
    const g = this.gesture;
    // A 3-point arc not yet placed is dropped; the measurement carries on.
    if (this.state.arc !== 'off' && (!g || g.kind === 'multi')) {
      this.setArc('off');
      return;
    }
    // A markup being drawn is kept as it is, and the command ends.
    if (g?.kind === 'multi' && !g.calibrate && (g.resume || isMarkupTool(this.state.tool))) {
      if (g.dragRect?.length) {
        g.markup.points = g.dragRect;
        g.dragRect = undefined;
      }
      this.finish();
      if (this.state.tool !== 'select') this.setTool('select');
      return;
    }
    if (g?.kind === 'draw' && (isMarkupTool(this.state.tool) || this.state.tool === 'cloudPlus')) {
      this.setGesture(null);
      this.store?.checkpoint();
      this.commitDraft(g.markup);
      this.setTool('select');
      return;
    }
    // A dragged line end goes back, and a dragged sheet back to where the store has it.
    if (g?.kind === 'guideEnd') {
      const line = this.stitchGuides?.lines.find((l) => l.id === g.id);
      if (line) line[g.end ? 'p1' : 'p0'] = g.from;
    } else if (g?.kind === 'stitchMove') this.options.onStitchDrag?.([0, 0], false);
    if (g?.kind === 'geoMove') this.viewer.invalidate();
    if (g) {
      this.setGesture(null);
      this.snapHit = null;
    } else if (this.state.tool !== 'select') this.setTool('select');
    else this.select([]);
  }

  /**
   * A press the viewer took back (a second finger turned it into a pinch, or it became a long
   * press): undo what it started. A click-by-click shape loses only the point that press added.
   */
  pointerCancel() {
    const g = this.gesture;
    if (!g) return;
    if (g.kind === 'multi' && g.resume) {
      if (g.markup.points.length > g.resume.base) this.store?.undo();
      return;
    }
    // The press was a 3-point arc's middle click: take just that back.
    if (g.kind === 'multi' && g.arcPress && this.state.arc === 'awaitEnd') {
      g.arcPress = false;
      this.setArc('awaitMid');
      return;
    }
    if (g.kind === 'multi' && g.markup.points.length > 1) {
      g.markup.points = g.markup.points.slice(0, -1);
      g.curve = undefined;
      g.arcPress = false;
      trimBulges(g.markup);
      g.down = g.markup.points.at(-1)!;
      this.refreshSketch();
      this.viewer.invalidate();
      return;
    }
    this.setGesture(null);
    this.snapHit = null;
  }

  /** Enter / double-click: complete a click-by-click measurement. */
  finish() {
    const g = this.gesture;
    if (g?.kind !== 'multi' || !this.store) return;
    this.setGesture(null);
    // A resumed markup already holds its points in the store: finishing just ends the gesture.
    if (g.resume) return;
    const zoom = this.viewer.zoomFor(g.markup.pageIndex);
    // A double-click lands two clicks on the same spot; collapse consecutive near-duplicates.
    const points = g.markup.points.filter((p, i, all) => i === 0 || Math.hypot(p[0] - all[i - 1]![0], p[1] - all[i - 1]![1]) * zoom > 2);
    if (this.state.tool === 'matchLine') {
      // The tool stays on, for the next sheet's line.
      if (points.length >= 2) this.options.onMatchLine?.(g.markup.pageIndex, points[0]!, points[1]!);
      return;
    }
    if (this.state.tool === 'stitchPolygon') {
      if (points.length >= 3) this.options.onStitchRegion?.(g.markup.pageIndex, points);
      return;
    }
    if (this.state.tool === 'portalPolygon') {
      if (points.length >= 3) {
        this.setState({ tool: 'select' });
        this.options.onPortalDrawn?.(g.markup.pageIndex, points);
      }
      return;
    }
    if (POLYGON_REGION_TOOLS.has(this.state.tool)) {
      if (points.length < 3) return;
      const pageIndex = g.markup.pageIndex;
      if (this.state.tool === 'snapshot') {
        this.options.onSnapshotPolygon?.(pageIndex, points);
        this.setState({ tool: 'select' });
      } else if (this.state.tool === 'eraseContent') {
        // The tool stays on, for erasing several areas.
        this.options.onEraseContent?.(pageIndex, boundsOf(points), points);
      } else {
        this.options.onCutContent?.(pageIndex, boundsOf(points), points);
        this.setState({ tool: 'select' });
      }
      return;
    }
    if (g.calibrate) {
      if (this.state.tool === 'calibrateElevation') {
        if (points.length >= 2) this.options.onCalibrateElevation?.(g.markup.pageIndex, points[0]!, points[1]!);
        return;
      }
      if (points.length >= 2) this.options.onCalibrate(g.markup.pageIndex, pathLength(points.slice(0, 2)), points[0]!, [points[1]![0] - points[0]![0], points[1]![1] - points[0]![1]]);
      return;
    }
    if (this.state.tool === 'cutout') {
      this.addCutout(points);
      return;
    }
    if (this.state.tool === 'cloudPlus') {
      const minPts = g.markup.type === 'cloud' ? 2 : 3;
      if (points.length < minPts) return;
      this.startCloudPlusCallout({ ...g.markup, points, createdAt: Date.now(), modifiedAt: Date.now() });
      return;
    }
    const spec = clickSpec(g.markup.type);
    if (!spec || points.length < spec.min) return;
    if (g.markup.type === 'manual') {
      // Nothing armed (the tool was chosen some other way): place nothing, leave the tool.
      if (g.markup.manual) {
        this.store.checkpoint();
        const placed = { ...g.markup, points, createdAt: Date.now(), modifiedAt: Date.now() };
        this.store.add(placed);
        this.options.onCreated?.(placed);
        this.setState({ tool: 'select', selected: new Set([placed.id]) });
      } else this.setState({ tool: 'select' });
      this.options.onManualPlaced?.();
      return;
    }
    this.store.checkpoint();
    const done = { ...g.markup, points, createdAt: Date.now(), modifiedAt: Date.now() };
    // An outline keeps its closing segment's bulge (a 3-point arc ended on the first vertex).
    trimBulges(done, points.length === g.markup.points.length ? edgeCount(done) : points.length - 1);
    this.store.add(done);
    this.options.onCreated?.(done);
    if (done.type === 'space') this.options.onSpaceDrawn?.(done.id);
  }

  /** Edits the Subject, Label, Layer, slope or depth the active tool gives its next markups (the command carries on). */
  setToolFields(patch: ToolFields) {
    this.setState({ toolFields: { ...(this.state.toolFields ?? {}), ...patch } });
    const g = this.gesture;
    if (g?.kind === 'multi' && !g.calibrate && !g.resume) {
      Object.assign(g.markup, toolFieldsPatch(g.markup, patch));
      this.viewer.invalidate();
    }
  }

  setFillAs(fillAs: FillType) {
    this.setState({ fillAs });
  }

  /** Sets the markup/measurement type Pick Line creates on click. */
  setPickAs(pickAs: PickLineType) {
    this.pickAsChosen = true;
    this.setState({ pickAs });
    this.viewer.invalidate();
  }

  /** Pick Line was started from the Markup tab or a measuring tab: its default "Create as" follows, unless the user chose one. */
  setPickOrigin(origin: PickOrigin) {
    if (this.pickAsChosen) return;
    const pickAs = pickAsForOrigin(origin, this.state.pickAs);
    if (pickAs !== this.state.pickAs) this.setState({ pickAs });
    this.viewer.invalidate();
  }

  /** Sets the preferred Pick Line selection step (Single, Chain, or Loop). */
  setPickMode(pickMode: VectorPickKind) {
    if (this.vectorPick) {
      const idx = this.vectorPick.result.candidates.findIndex((c) => c.kind === pickMode);
      if (idx >= 0) this.vectorPick.index = idx;
    }
    this.setState({ pickMode });
    this.viewer.invalidate();
  }

  /**
   * Revit-style Tab cycling for Pick Line: steps through the hovered segment's available
   * candidates (single -> chain -> loop). Returns true when handled.
   */
  cycleVectorPick(delta = 1): boolean {
    if (this.state.tool !== 'pickLine' || !this.vectorPick) return false;
    const { candidates } = this.vectorPick.result;
    if (candidates.length <= 1) return true;
    const n = candidates.length;
    const nextIndex = ((this.vectorPick.index + delta) % n + n) % n;
    this.vectorPick.index = nextIndex;
    const nextKind = candidates[nextIndex]!.kind;
    if (this.state.pickMode !== nextKind) this.setState({ pickMode: nextKind });
    this.viewer.invalidate();
    return true;
  }

  /** Resolves the concrete markup type for a Pick Line candidate, promoting single-line types on chains. */
  private resolvePickType(cand: VectorPickCandidate): PickLineType {
    const base = this.state.pickAs;
    const isMulti = cand.points.length > 2 || cand.closed;
    if (base === 'line' && isMulti) return 'polyline';
    if (base === 'length' && isMulti) return 'polylength';
    return base;
  }

  /** Sets how Set Elevation Datum picks its reference line: vector line pick or 2-point draw. */
  setElevationCalibrateMode(mode: 'pick' | 'draw') {
    this.vectorPick = null;
    this.setState({ elevationCalibrateMode: mode });
    this.viewer.invalidate();
  }

  /** Updates the Pick Line hover preview at `(pageIndex, at)` using the cached snap index. */
  private updateVectorPickHover(pageIndex: number, at: Point, singleOnly = false): boolean {
    this.pickHoverPos = { pageIndex, at };
    const index = this.snapIndexFor(pageIndex);
    if (!index) {
      if (this.vectorPick) {
        this.vectorPick = null;
        this.viewer.invalidate();
      }
      return false;
    }
    const radius = 8 / this.viewer.zoomFor(pageIndex);
    const result = pickVectorCandidates(index, at, radius);
    if (!result) {
      if (this.vectorPick) {
        this.vectorPick = null;
        this.viewer.invalidate();
      }
      return false;
    }
    let idx = 0;
    if (singleOnly) {
      idx = 0;
    } else if (this.vectorPick && this.vectorPick.pageIndex === pageIndex && this.vectorPick.result.seed === result.seed) {
      idx = Math.min(this.vectorPick.index, result.candidates.length - 1);
    } else {
      const preferred = result.candidates.findIndex((c) => c.kind === this.state.pickMode);
      idx = preferred >= 0 ? preferred : 0;
    }
    this.vectorPick = { pageIndex, at, result, index: idx };
    this.viewer.invalidate();
    return true;
  }

  /** Places a markup over the hovered (or clicked) vector PDF line, chain, or loop. */
  private async pickLineAt(pageIndex: number, at: Point): Promise<{ markup?: Markup; error?: string }> {
    const store = this.store;
    if (!store || !this.snapSource) return { error: msg('Pick Line is not ready on this page.') };
    let cand: VectorPickCandidate | null = null;
    if (this.vectorPick && this.vectorPick.pageIndex === pageIndex) {
      cand = this.vectorPick.result.candidates[this.vectorPick.index] ?? null;
    }
    if (!cand) {
      let index: SnapIndex;
      try {
        const cached = this.snapIndexes.get(pageIndex);
        index = cached && cached !== 'loading' ? cached : await this.snapSource(pageIndex);
      } catch {
        return { error: msg('Could not read the drawing on this page.') };
      }
      const res = pickVectorCandidates(index, at, 8 / this.viewer.zoomFor(pageIndex));
      if (!res) return { error: msg('No vector line found there.') };
      const preferred = res.candidates.findIndex((c) => c.kind === this.state.pickMode);
      cand = res.candidates[preferred >= 0 ? preferred : 0] ?? null;
    }
    if (!cand || cand.points.length < 2) return { error: msg('No vector line found there.') };
    const type = this.resolvePickType(cand);
    if (type === 'area' && !cand.closed) {
      return { error: msg('Press Tab to select a closed loop for an area measurement.') };
    }
    if (needsScale(type) && this.options.onScaleRequired && !store.isScaledAt(pageIndex, at)) {
      this.options.onScaleRequired(pageIndex, 'pickLine');
      return {};
    }
    const pts = cand.points.map(([x, y]): Point => [x, y]);
    const points = cand.closed && (type === 'polyline' || type === 'polylength') ? [...pts, pts[0]!] : pts;
    const m = this.newMarkup(type, pageIndex, points);
    store.checkpoint();
    store.add(m);
    this.options.onCreated?.(m);
    if (!settings.get().reuseTool) {
      this.vectorPick = null;
      this.pickHoverPos = null;
      this.setState({ tool: 'select', selected: new Set([m.id]) });
    }
    return { markup: store.get(m.id) ?? m };
  }

  /**
   * Smart Fill: finds the region enclosed by the drawing's lines (and markups, so a drawn line
   * can close a gap) around a point and makes it the chosen kind of markup.
   */
  private async fillAt(pageIndex: number, at: Point, extras?: { text?: string; comment?: string; subject?: string }): Promise<{ markup?: Markup; error?: string }> {
    const store = this.store;
    const size = this.viewer.pageSize(pageIndex);
    if (!store || !size || !this.snapSource) return { error: msg('Smart Fill is not ready on this page.') };
    let index: SnapIndex;
    try {
      const cached = this.snapIndexes.get(pageIndex);
      index = cached && cached !== 'loading' ? cached : await this.snapSource(pageIndex);
    } catch {
      return { error: msg('Could not read the drawing on this page.') };
    }
    const walls: number[] = [];
    for (const m of store.forPage(pageIndex)) if (m.type !== 'space' && !TYPE_INFO[m.type].content && TYPE_INFO[m.type].draw !== 'text') walls.push(...markupSegments(m));
    // Vector Snapshots' line work bounds areas too.
    for (const pic of this.pictureIndexesFor(pageIndex)) walls.push(...pic.segments);
    const segments = walls.length ? Float32Array.from([...index.segments, ...walls]) : index.segments;
    // One flag per segment: the markups' walls (4 numbers each) are not curves.
    const curves = index.curves && walls.length ? curveFlagsWith(index.curves, walls.length) : index.curves;
    // The gap tolerance: screen pixels, or a real length on a scaled page.
    const gap = gapToPoints(settings.get().fillGap, this.viewer.zoomFor(pageIndex), store.isScaledAt(pageIndex, at) ? store.scaleAt(pageIndex, at) : null);
    if (gap === null) return { error: msg('Smart Fill cannot read the gap size: type a number of screen pixels, or a length with a unit on a page with a scale.') };
    let polygon: Point[] | null = dynamicFill(segments, at, { width: size.width, height: size.height, ...(gap !== undefined ? { gap } : {}), ...(curves ? { curves } : {}) })?.map(([x, y]): Point => [x, y]) ?? null;
    // No line work around the point: read the page's pixels (a scanned drawing).
    if (!polygon && this.scanDoc && this.scanDoc.pages[pageIndex]) {
      const prefs = settings.get();
      const k = scanScale(size.width, size.height, prefs.fillScanDpi, prefs.fillScanMaxSide);
      if (this.scanCache?.pageIndex !== pageIndex || this.scanCache.k !== k) this.scanCache = { pageIndex, k, image: pageGray(this.scanDoc, pageIndex, k) };
      let image: GrayImage;
      try {
        image = await this.scanCache.image;
      } catch {
        this.scanCache = null;
        return { error: msg('Could not read the drawing on this page.') };
      }
      // Marks smaller than the speck size (text, specks, stipple) are not walls.
      const found = scanFill(image, [at[0] * k, at[1] * k], { gap: (gap ?? 1) * k, ...scanFillPrefs(prefs, k), segments: walls.map((v) => v * k) });
      polygon = found?.map(([x, y]): Point => [x / k, y / k]) ?? null;
    }
    if (!polygon) return { error: msg('No enclosed area there: click inside a closed outline, or draw a line to close the gap.') };
    const type = this.state.fillAs;
    const m = this.newMarkup(type, pageIndex, type === 'polylength' ? [...polygon, polygon[0]!] : polygon);
    if (extras?.text) m.text = extras.text;
    if (extras?.comment) m.comment = extras.comment;
    if (extras?.subject) m.subject = extras.subject;
    store.checkpoint();
    store.add(m);
    this.options.onCreated?.(m);
    if (type === 'space') this.options.onSpaceDrawn?.(m.id);
    return { markup: store.get(m.id) ?? m };
  }

  /** Smart Fill at a point, for the assistant: the markup the armed fill type makes, or the reason it could not. */
  async fill(pageIndex: number, at: Point, extras?: { text?: string; comment?: string; subject?: string }): Promise<Markup> {
    const { markup, error } = await this.fillAt(pageIndex, at, extras);
    if (!markup) throw new Error(error ?? msg('Smart Fill found nothing there.'));
    return markup;
  }

  /** Area or volume whose next cutout the Cutout tool draws. */
  private cutoutTarget: string | null = null;

  /** Starts drawing a cutout (a hole) in an area or volume measurement. */
  startCutout(id: string) {
    const m = this.store?.get(id);
    if (!m || this.frozen(m)) return;
    this.cutoutTarget = id;
    this.setTool('cutout');
    this.select([id]);
  }

  private addCutout(points: Point[]) {
    const m = this.store?.get(this.cutoutTarget ?? '');
    const id = this.cutoutTarget;
    this.cutoutTarget = null;
    this.setState({ tool: 'select' });
    if (!m || !id || points.length < 3) return;
    this.store!.checkpoint();
    this.store!.update(id, { holes: [...(m.holes ?? []), points] });
    this.select([id]);
  }

  /**
   * Space finishes a click-by-click measurement like Enter does. Space does nothing special when a
   * text field, dropdown or editable region has focus (the page then gets no say). There is no
   * hold-Space-to-pan, so a tap is all there is to tell apart. Returns whether the key was used.
   */
  finishKey(key: string, target?: unknown): boolean {
    if (key !== ' ' && key !== 'Spacebar') return false;
    if (this.gesture?.kind !== 'multi') return false;
    const t = target as { tagName?: string; isContentEditable?: boolean; getAttribute?: (n: string) => string | null } | null | undefined;
    const tag = t?.tagName?.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t?.isContentEditable || t?.getAttribute?.('role') === 'combobox') return false;
    this.finish();
    return true;
  }

  /** A right-click that stayed put finishes a measurement when "Right-click finishes markup" is on; true if it did. */
  rightClickFinish(): boolean {
    if (!settings.get().rightClickFinishes || this.gesture?.kind !== 'multi') return false;
    this.finish();
    return true;
  }

  /** A 3-point arc's middle click, once placed (see `toggleArc`). */
  private arcMid: Point | null = null;

  /** Whether a 3-point arc can be armed: a curving measurement is being drawn, or its tool is active. */
  canArc(): boolean {
    const g = this.gesture;
    if (g?.kind === 'multi') return !g.calibrate && ARC_TYPES.has(g.markup.type);
    return !g && isMarkupTool(this.state.tool) && ARC_TYPES.has(this.state.tool);
  }

  /**
   * 3-point arc: arms (or disarms) the next segment as an arc. The next click is a point on the
   * curve and the one after that the arc's end; the segment from the last vertex to the end bends
   * through the middle point. Drawing then goes back to straight segments. Armed before the first
   * vertex, it applies to the segment after it.
   */
  toggleArc() {
    if (this.state.arc !== 'off') {
      this.setArc('off');
      return;
    }
    if (!this.canArc()) return;
    this.setArc('awaitMid');
  }

  private setArc(arc: ArcMode, mid: Point | null = null) {
    this.arcMid = arc === 'awaitEnd' ? mid : null;
    if (arc !== this.state.arc) this.setState({ arc });
    else this.viewer.invalidate();
  }

  /** The bulge of an arc from `a` through `mid` to `b`: straight when the three points do not make one. */
  private arcBulge(a: Point, mid: Point, b: Point): number {
    const zoom = this.viewer.zoomFor(this.page);
    const near = (p: Point, q: Point) => Math.hypot(p[0] - q[0], p[1] - q[1]) * zoom < 2;
    if (near(a, mid) || near(mid, b) || near(a, b)) return 0;
    const bulge = bulgeThroughPoint(a, b, mid);
    // Nearly straight snaps straight; at most three-quarters of a circle (as Ctrl-dragging).
    return !Number.isFinite(bulge) || Math.abs(bulge) < 0.02 ? 0 : Math.max(-2.4, Math.min(2.4, bulge));
  }

  /** Backspace during a measurement removes the last placed point (a pending 3-point arc is dropped first). */
  removeLastPoint() {
    const g = this.gesture;
    if (this.state.arc !== 'off') {
      this.setArc('off');
      return;
    }
    if (g?.kind !== 'multi') return;
    if (g.resume) {
      // Only the points added since resuming go: each is one undo step.
      if (g.markup.points.length > g.resume.base) this.store?.undo();
      return;
    }
    g.markup.points = g.markup.points.slice(0, -1);
    g.curve = undefined;
    trimBulges(g.markup);
    if (!g.markup.points.length) this.setGesture(null);
    else this.refreshSketch();
  }

  /**
   * Ctrl+Z / Undo while clicking out a polyline, polygon or measurement removes the last placed
   * point when "Undo Removes Last Point while Drawing" is on; returns true if handled.
   */
  undoLastPoint(): boolean {
    if (!settings.get().undoRemovesLastPoint || this.gesture?.kind !== 'multi') return false;
    this.removeLastPoint();
    return true;
  }

  // --- ViewerOverlay ---------------------------------------------------------------------

  draw(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    if (!this.store) return;
    // Load snap geometry as soon as a drawing tool is in use, or a markup is selected to be moved, so the very first click or drag snaps.
    if ((this.state.tool !== 'select' || this.state.selected.size) && this.state.snap) {
      this.snapIndexFor(pageIndex);
      // With a drawing tool, as before, every frame; with only a selection, once per selection (and page),
      // as building each Snapshot's cache key is not free.
      if (this.warmedSelection !== this.state.selected) {
        this.warmedSelection = this.state.selected;
        this.warmedPages.clear();
      }
      if (this.state.tool !== 'select' || !this.warmedPages.has(pageIndex)) {
        this.warmedPages.add(pageIndex);
        this.pictureIndexesFor(pageIndex);
      }
    }
    const scale = this.store.scaleFor(pageIndex);
    if (settings.get().showGrid) drawGrid(ctx, this.viewer.pageSize(pageIndex), gridSpacingPoints(settings.get()), zoom);
    const store = this.store;
    const legends = { all: () => store.all(), scaleFor: (p: number) => store.scaleFor(p), scaleOf: (m: Markup) => store.scaleOf(m) };
    this.drawViewports(ctx, pageIndex, zoom);
    const editable = new Set(this.handleTargets().map((t) => t.id));
    const group = this.groupSelection();
    const boxed = this.selectedGroups(pageIndex);
    const inBox = new Set(boxed.flatMap((g) => g.markups.map((m) => m.id)));
    for (const m of this.pageMarkups(pageIndex)) {
      const shown = this.previewOf(m);
      // Markups the list's filter leaves out show faintly (or not at all, see setFilterView).
      const faint = ((this.filterMode === 'dim' && this.filteredOut?.(m)) || this.fadedLayers.has(m.layer ?? '')) && !this.state.selected.has(m.id);
      if (faint) {
        ctx.save();
        ctx.globalAlpha = settings.get().filteredDim / 100;
      }
      const seen = this.onScreen(shown);
      drawMarkup(ctx, seen, zoom, store.scaleOf(shown), legends);
      if (faint) ctx.restore();
      if (m.replies?.length && settings.get().replyIndicators) drawReplyIndicator(ctx, shown, zoom);
      // A group selected whole shows one box around it (below) instead of a box on each member.
      if (this.state.selected.has(m.id) && !group && !inBox.has(m.id)) {
        drawSelection(ctx, seen, zoom, this.pointerKind === 'touch' ? 14 : 6);
        if (editable.has(m.id)) this.drawVertexKnobs(ctx, seen, zoom);
        if (editable.has(m.id) && this.reroutable(m)) this.drawSegmentHandles(ctx, shown, zoom);
        if (this.state.tableCells?.id === m.id) this.drawTableCells(ctx, shown, this.state.tableCells, zoom);
      }
      if (m.type === 'count' && this.state.tool === 'select' && (this.state.selected.has(m.id) || settings.get().showCountNumbers === 'always')) this.drawCountNumbers(ctx, shown, zoom);
    }
    this.drawShapeDimensions(ctx, pageIndex, zoom);
    const drag = this.gesture;
    if (drag?.kind === 'move' && drag.copy && (drag.dx || drag.dy)) {
      // Ctrl-drag: the copies travel with the pointer while the originals stay put.
      ctx.save();
      ctx.globalAlpha = 0.7;
      for (const m of this.pageMarkups(pageIndex)) {
        if (!this.state.selected.has(m.id) || this.frozen(m)) continue;
        const shown = { ...m, ...moved(m, drag.dx, drag.dy) };
        drawMarkup(ctx, this.onScreen(shown), zoom, store.scaleOf(shown), legends);
      }
      ctx.restore();
    }
    const handlePx = this.pointerKind === 'touch' ? 14 : 6;
    for (const g of boxed) {
      const live = g.markups.map((m) => this.previewOf(m));
      drawGroupBox(ctx, live, groupFrame(live, this.groupAngle(g.groupId, g.markups)), zoom, handlePx, false);
    }
    if (group && group.markups[0]!.pageIndex === pageIndex) {
      // The box follows the members as they move, turn or stretch.
      const live = group.markups.map((m) => this.previewOf(m));
      drawGroupBox(ctx, live, groupFrame(live, this.gesture?.kind === 'groupXform' ? this.gesture.angle : group.frame.angle), zoom, handlePx, group.editable);
    } else {
      // A member picked out of its group: the group's box stays faintly, and its outline selects the group again.
      const parent = this.parentGroup();
      if (parent && store.get([...this.state.selected][0]!)?.pageIndex === pageIndex) {
        const f = parent.frame;
        ctx.save();
        ctx.lineWidth = 1 / zoom;
        ctx.strokeStyle = 'rgba(59, 130, 246, 0.6)';
        ctx.setLineDash([6 / zoom, 4 / zoom]);
        ctx.translate(f.c[0], f.c[1]);
        ctx.rotate((f.angle * Math.PI) / 180);
        ctx.strokeRect(-f.w / 2, -f.h / 2, f.w, f.h);
        ctx.restore();
      }
    }
    const popup = this.popup?.shown ? store.get(this.popup.id) : undefined;
    if (popup?.pageIndex === pageIndex && popup.comment?.trim()) drawPopup(ctx, popup, zoom);
    this.drawFormWidgets(ctx, pageIndex);
    this.drawLinks(ctx, pageIndex, zoom);
    this.drawSuggested(ctx, pageIndex, zoom);
    this.drawRegions(ctx, zoom);
    this.drawStitchGuides(ctx, pageIndex, zoom);
    this.drawPortals(ctx, pageIndex, zoom);
    this.drawModelOverlay(ctx, pageIndex, zoom);
    this.drawGeoOverlay(ctx, pageIndex, zoom);
    const g = this.gesture;
    if (this.pickedText?.pageIndex === pageIndex && !g) {
      ctx.save();
      ctx.fillStyle = 'rgba(59, 130, 246, 0.35)';
      for (const r of markupLines(this.pickedText.points)) ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.restore();
    }
    if (g?.kind === 'textMark' && g.markup.pageIndex === pageIndex && g.markup.type !== 'textHighlight') {
      // The words under the pointer show as a highlight while an underline, strikeout or other text tool drags.
      ctx.save();
      ctx.fillStyle = 'rgba(59, 130, 246, 0.3)';
      for (const r of markupLines(g.markup.points)) ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.restore();
    }
    if (g?.kind === 'calloutPlace' && g.cloud && g.cloud.pageIndex === pageIndex) drawMarkup(ctx, g.cloud, zoom, store.scaleOf(g.cloud), legends);
    if ((g?.kind === 'draw' || g?.kind === 'calloutPlace' || g?.kind === 'textMark' || g?.kind === 'pendingHighlight') && g.markup.pageIndex === pageIndex && g.markup.points.length) drawMarkup(ctx, this.onScreen(unfinishedLook(g.markup)), zoom, store.scaleOf(g.markup), legends);
    if (g?.kind === 'multi' && g.markup.pageIndex === pageIndex) {
      const { markup, hover } = g;
      let live = g.dragRect ? { ...markup, points: g.dragRect } : hover && markup.type !== 'count' ? { ...markup, points: [...markup.points, hover] } : markup;
      // 3-point arc: the rubber band bends from the last vertex through the middle click to the pointer.
      const mid = this.state.arc === 'awaitEnd' ? this.arcMid : null;
      if (mid && hover && !g.dragRect && markup.points.length) {
        const n = markup.points.length;
        const bulge = this.arcBulge(markup.points[n - 1]!, mid, hover);
        if (bulge) live = { ...live, bulges: Array.from({ length: n }, (_, i) => (i === n - 1 ? bulge : (markup.bulges?.[i] ?? 0))) };
      }
      drawMarkup(ctx, this.onScreen(unfinishedLook(live)), zoom, store.scaleOf(live));
      if (this.state.arc !== 'off' && hover) drawArcMarker(ctx, mid ?? hover, zoom, !!mid);
      // Draw to Size: the length and angle of the segment under the pointer (measurements label themselves).
      const from = markup.points.at(-1);
      if (this.state.sketch && from && hover && !isMeasureKind(markup.type)) {
        const scale = store.scaleAt(pageIndex, from);
        // Angles are real ones: measured with the page stretched by a separate Y scale.
        const k = yStretchOf(scale);
        const { length, angle: absolute } = segmentPolar([from[0], from[1] * k], [hover[0], hover[1] * k]);
        // The readout shows angles as they are typed: relative to the last segment when set so.
        const angle = settings.get().rotationInput === 'relative' && markup.points.length >= 2 ? ((((absolute - this.sketchBaseAngle(markup.points, k)) % 360) + 540) % 360) - 180 : absolute;
        if (length * zoom >= 2) drawSketchReadout(ctx, `${formatLength(realLengthAlong(scale, hover[0] - from[0], hover[1] - from[1]), scale)}  ∠ ${angle.toFixed(1)}°`, hover, zoom);
      }
    }
    // Draw to Scale: the box from its first corner to the pointer, with its width and height.
    const anchor = this.sketchAnchor;
    if (!g && anchor?.pageIndex === pageIndex && anchor.hover) {
      const [a, b] = [anchor.at, anchor.hover];
      drawMarkup(ctx, this.onScreen({ ...anchor.markup, points: this.sketchBoxPoints(anchor, b) }), zoom, store.scaleOf(anchor.markup));
      const scale = store.scaleAt(pageIndex, a);
      // Widths count across the page, heights up it, a radius along the pointer's own direction.
      const wide = (d: number) => formatLength(realLengthAlong(scale, d, 0), scale);
      const high = (d: number) => formatLength(realLengthAlong(scale, 0, d), scale);
      const radius = realLengthAlong(scale, b[0] - a[0], b[1] - a[1]);
      const r = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (r * zoom >= 2) {
        if (sketchesCircle(anchor.type)) {
          // The radius, from the centre out to the pointer.
          ctx.save();
          ctx.strokeStyle = '#2563eb';
          ctx.lineWidth = 1 / zoom;
          ctx.setLineDash([4 / zoom, 3 / zoom]);
          ctx.beginPath();
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
          ctx.stroke();
          ctx.restore();
          drawSketchReadout(ctx, settings.get().sketchEllipse === 'diameter' ? `Ø ${formatLength(2 * radius, scale)}` : `R ${formatLength(radius, scale)}`, b, zoom);
        } else drawSketchReadout(ctx, `${wide(Math.abs(b[0] - a[0]))} × ${high(Math.abs(b[1] - a[1]))}`, b, zoom);
      }
    }
    if (g?.kind === 'scaleRef' && g.pageIndex === pageIndex) {
      const scale = store.scaleAt(pageIndex, g.ref[0]!);
      const size = (a: Point, b: Point) => formatLength(realLengthAlong(scale, b[0] - a[0], b[1] - a[1]), scale);
      const ref = g.ref.length === 2 ? g.ref : g.stage === 'ref' && g.hover ? [g.ref[0]!, g.hover] : g.ref;
      drawScaleLine(ctx, ref, '#2563eb', zoom);
      if (ref.length === 2 && g.stage === 'ref') drawSketchReadout(ctx, `Reference ${size(ref[0]!, ref[1]!)}`, ref[1]!, zoom);
      if (g.stage === 'target') {
        const target = g.target.length === 1 && g.hover ? [g.target[0]!, g.hover] : g.target;
        drawScaleLine(ctx, target, '#ea580c', zoom);
        const factor = scaleFactor(g);
        if (target.length === 2 && factor) drawSketchReadout(ctx, `${size(target[0]!, target[1]!)}  ×${+factor.toFixed(4)}`, target[1]!, zoom);
      }
    }
    if (this.tracking.page === pageIndex) drawAcquired(ctx, this.tracking.points, this.tracking.parallels, zoom);
    if (this.tracked && this.snapPage === pageIndex) {
      const tracked = this.tracked;
      drawTracked(ctx, tracked, zoom);
      const scale = store.scaleAt(pageIndex, tracked.point);
      const one = tracked.paths.length === 1 ? tracked.paths[0]! : null;
      const distance = one ? `: ${formatLength(realLengthAlong(scale, tracked.point[0] - one.origin[0], tracked.point[1] - one.origin[1]), scale)}` : '';
      const paths = tracked.paths.map((q) => `${PATH_NAMES()[q.kind]}${one ? distance : ''} < ${+q.angle.toFixed(1)}°`).join(', ');
      drawSnapTip(ctx, tracked.onLine ? `Intersection, ${paths}` : paths, tracked.point, zoom);
    }
    if (this.snapHit && this.snapPage === pageIndex) {
      drawSnapIndicator(ctx, this.snapHit, zoom);
      if (!this.snapIsGrid) drawSnapTip(ctx, SNAP_NAMES()[this.snapHit.kind], this.snapHit.point, zoom);
    }
    if (g?.kind === 'handle' && g.calloutSnap && store.get(g.id)?.pageIndex === pageIndex) {
      const [sx, sy] = g.calloutSnap;
      const r = 5 / zoom;
      ctx.save();
      ctx.strokeStyle = '#2563eb';
      ctx.fillStyle = 'rgba(37, 99, 235, 0.2)';
      ctx.lineWidth = 1.5 / zoom;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
    if (this.ghost?.pageIndex === pageIndex && this.state.tool === 'eraser') {
      const [x, y] = this.ghost.at;
      ctx.save();
      ctx.strokeStyle = '#e11d48';
      ctx.lineWidth = 1 / zoom;
      ctx.beginPath();
      ctx.arc(x, y, ERASER_PX[settings.get().eraserSize] / zoom, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    const offsetSource = this.state.tool === 'offset' ? this.state.painterSource : null;
    if (offsetSource && this.ghost?.pageIndex === pageIndex && offsetSource.pageIndex === pageIndex) {
      ctx.save();
      ctx.globalAlpha = 0.5;
      for (const points of this.offsetCopiesAt(offsetSource, this.ghost.at)) drawMarkup(ctx, this.onScreen({ ...offsetSource, points }), zoom, scale);
      ctx.restore();
    }
    this.drawPickTargets(ctx, pageIndex, zoom);
    this.drawConnectionPoints(ctx, pageIndex, zoom);
    this.drawCad(ctx, pageIndex, zoom);
    this.drawElevationOverlay(ctx, pageIndex, zoom, scale);
    this.drawVectorPick(ctx, pageIndex, zoom);
    if (g?.kind === 'box' && pageIndex === this.page) drawSelectionOutline(ctx, [g.start, [g.end[0], g.start[1]], g.end, [g.start[0], g.end[1]]], zoom, isCrossing(g));
    if (g?.kind === 'lasso' && g.pageIndex === pageIndex) drawSelectionOutline(ctx, g.path, zoom, true);
    const template = this.state.preset?.template;
    if (template && this.ghost?.pageIndex === pageIndex) {
      ctx.save();
      ctx.globalAlpha = 0.5;
      for (const m of templateAt(template, this.ghost.at)) drawMarkup(ctx, this.onScreen(m), zoom, scale);
      ctx.restore();
    }
  }

  /** Draws the page's elevation datum guide line and live spot-elevation hover preview. */
  private drawElevationOverlay(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number, scale: Scale) {
    const tool = this.state.tool;
    if (tool !== 'elevation' && tool !== 'calibrateElevation') return;
    const datum = this.store?.elevationDatum(pageIndex);
    if (datum?.line) {
      const [a, b] = datum.line;
      ctx.save();
      ctx.strokeStyle = '#0284c7';
      ctx.lineWidth = 1.5 / zoom;
      ctx.setLineDash([6 / zoom, 4 / zoom]);
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
      ctx.setLineDash([]);
      const mid: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      drawSnapTip(ctx, msg('Datum {elevation}', { elevation: formatElevation(datum.elevation, scale) }), mid, zoom);
      ctx.restore();
    }
    if (tool === 'elevation' && datum && this.elevationHover?.pageIndex === pageIndex && !this.gesture) {
      const preview = this.newMarkup('elevation', pageIndex, [this.elevationHover.at]);
      const previewScale = preview.measureScale ? { ...preview.measureScale, elevationDatum: datum } : scale;
      ctx.save();
      ctx.globalAlpha = 0.7;
      drawMarkup(ctx, this.onScreen(preview), zoom, previewScale);
      ctx.restore();
    }
  }

  /** Highlights the hovered PDF vector line, chain, or loop for Pick Line, with a Tab-cycle tip. */
  private drawVectorPick(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    if (this.state.tool !== 'pickLine' && this.state.tool !== 'calibrateElevation') return;
    const vp = this.vectorPick;
    if (!vp || vp.pageIndex !== pageIndex) return;
    const cand = vp.result.candidates[vp.index];
    if (!cand || cand.points.length < 2) return;

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(cand.points[0]![0], cand.points[0]![1]);
      for (let i = 1; i < cand.points.length; i++) ctx.lineTo(cand.points[i]![0], cand.points[i]![1]);
      if (cand.closed) ctx.closePath();
    };
    if (cand.closed) {
      trace();
      ctx.fillStyle = 'rgba(37, 99, 235, 0.12)';
      ctx.fill();
    }
    // Outer glow halo so the highlight stands out over dark CAD walls.
    trace();
    ctx.strokeStyle = 'rgba(37, 99, 235, 0.32)';
    ctx.lineWidth = 7 / zoom;
    ctx.stroke();
    // Crisp centre highlight.
    trace();
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 2.5 / zoom;
    ctx.stroke();
    // Endpoint markers.
    const r = 3.5 / zoom;
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 1.5 / zoom;
    const ends = cand.closed ? [cand.points[0]!] : [cand.points[0]!, cand.points[cand.points.length - 1]!];
    for (const [x, y] of ends) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    if (this.state.tool === 'calibrateElevation') {
      drawSnapTip(ctx, msg('Click to set elevation reference line'), vp.at, zoom);
      return;
    }

    // Compact tooltip showing the active step, next Tab step (if any), and live measurement when scaled.
    const kindLabel = (k: VectorPickKind) => (k === 'single' ? msg('Line') : k === 'chain' ? msg('Chain') : msg('Loop'));
    const cur = kindLabel(cand.kind);
    const hasMore = vp.result.candidates.length > 1;
    const next = hasMore ? kindLabel(vp.result.candidates[(vp.index + 1) % vp.result.candidates.length]!.kind) : null;
    const resolved = this.resolvePickType(cand);
    const scale = this.store && isMeasureKind(resolved) && this.store.isScaledAt(pageIndex, vp.at) ? this.store.scaleAt(pageIndex, vp.at) : null;
    let readout = '';
    if (scale && (resolved !== 'area' || cand.closed)) {
      const pts = cand.closed && resolved === 'polylength' ? [...cand.points, cand.points[0]!] : cand.points;
      readout = measureLabel(resolved as MeasureKind, pts, scale);
    }
    const tip =
      readout && next
        ? msg('{kind} ({value}) · Tab: {next}', { kind: cur, value: readout, next })
        : readout
          ? msg('{kind} ({value})', { kind: cur, value: readout })
          : next
            ? msg('{kind} · Tab: {next}', { kind: cur, next })
            : cur;
    drawSnapTip(ctx, tip, vp.at, zoom);
  }

  /** With the Connector tool, or dragging a connector's end: the connection points of the shape under the pointer. */
  private drawConnectionPoints(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const hover = this.connectHover;
    const g = this.gesture;
    const dragging = g?.kind === 'handle' && this.store?.get(g.id)?.type === 'connector' ? this.store.get(g.id)! : null;
    const drawing = g?.kind === 'draw' && g.markup.type === 'connector' ? g.markup : null;
    if (hover?.pageIndex !== pageIndex || (this.state.tool !== 'connector' && !dragging)) return;
    // Not the shape the other end is glued to.
    const other = drawing?.connect?.from?.id ?? (dragging && g?.kind === 'handle' ? dragging.connect?.[g.index === 0 ? 'to' : 'from']?.id : undefined);
    const glue = this.glueAt(pageIndex, hover.at, other);
    if (!glue) return;
    const r = 4 / zoom;
    ctx.save();
    ctx.lineWidth = 1.5 / zoom;
    ctx.strokeStyle = '#2563eb';
    const b = boundsOf(glue.shape.points);
    ctx.setLineDash([3 / zoom, 2 / zoom]);
    ctx.save();
    if (glue.shape.rotation) {
      const c = rotationCentre(glue.shape);
      ctx.translate(c[0], c[1]);
      ctx.rotate((glue.shape.rotation * Math.PI) / 180);
      ctx.translate(-c[0], -c[1]);
    }
    ctx.strokeRect(b.x - 2 / zoom, b.y - 2 / zoom, b.w + 4 / zoom, b.h + 4 / zoom);
    ctx.restore();
    ctx.setLineDash([]);
    for (const { side, at } of anchorsOf(glue.shape)) {
      ctx.beginPath();
      ctx.arc(at[0], at[1], side === glue.side ? r * 1.4 : r, 0, Math.PI * 2);
      ctx.fillStyle = side === glue.side ? '#2563eb' : '#ffffff';
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  /** The selected cells of a table: tinted, with a heavier outline round the block. */
  private drawTableCells(ctx: CanvasRenderingContext2D, m: Markup, sel: TableSelection, zoom: number) {
    const r = tableRegionRect(m, tableRange(m, sel.anchor, sel.focus));
    ctx.save();
    ctx.fillStyle = 'rgba(37, 99, 235, 0.16)';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 2 / zoom;
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    ctx.restore();
  }

  /** The cells selected in the selected table, as the block of cells they cover (merged cells taken whole). */
  tableSelection(): { markup: Markup; cell: TableCell; range: ReturnType<typeof tableRange> } | null {
    const sel = this.state.tableCells;
    const m = sel && this.store?.get(sel.id);
    if (!sel || !m || m.type !== 'table') return null;
    const range = tableRange(m, sel.anchor, sel.focus);
    return { markup: m, cell: { row: range.row, col: range.col }, range };
  }

  /** Selects one cell of a table (selecting the table if need be). */
  selectTableCell(id: string, cell: TableCell) {
    this.setState({ tool: 'select', selected: new Set([id]), tableCells: { id, anchor: cell, focus: cell } });
  }

  /** Whether the selected cells can be merged: more than one cell, and not exactly one merged cell already. */
  canMergeCells(): boolean {
    const sel = this.state.tableCells;
    const s = this.tableSelection();
    return !!s && !!sel && !!mergeTableCells(s.markup, sel.anchor, sel.focus);
  }

  /** Whether any of the selected cells is a merged cell. */
  canSplitCells(): boolean {
    const s = this.tableSelection();
    return !!s && (tableOf(s.markup).merges ?? []).some((g) => g.row < s.range.row + s.range.rowSpan && g.row + g.rowSpan > s.range.row && g.col < s.range.col + s.range.colSpan && g.col + g.colSpan > s.range.col);
  }

  /** Merges the selected cells into one. Returns false when fewer than two cells are selected (or the table is locked). */
  mergeSelectedCells(): boolean {
    const s = this.tableSelection();
    const sel = this.state.tableCells;
    if (!s || !sel || !this.store || this.store.readOnly || this.frozen(s.markup)) return false;
    const table = mergeTableCells(s.markup, sel.anchor, sel.focus);
    if (!table) return false;
    this.store.checkpoint();
    this.store.update(s.markup.id, { table });
    this.setState({ tableCells: { id: s.markup.id, anchor: s.cell, focus: s.cell } });
    return true;
  }

  /** Splits the merged cells within the selected cells back into single cells. Returns false when none was merged. */
  splitSelectedCells(): boolean {
    const s = this.tableSelection();
    if (!s || !this.store || this.store.readOnly || this.frozen(s.markup)) return false;
    let table = tableOf(s.markup);
    let any = false;
    for (let row = s.range.row; row < s.range.row + s.range.rowSpan; row++) {
      for (let col = s.range.col; col < s.range.col + s.range.colSpan; col++) {
        const g = tableRegion(table, row, col);
        if (g.rowSpan * g.colSpan < 2) continue;
        const next = splitTableCell({ table }, row, col);
        if (next) {
          table = next;
          any = true;
        }
      }
    }
    if (!any) return false;
    this.store.checkpoint();
    this.store.update(s.markup.id, { table });
    return true;
  }

  /** Edits the text of the selected cell (the first of several), starting with `text` already typed. */
  editSelectedCell(text?: string): boolean {
    const s = this.tableSelection();
    if (!s || !this.store || this.store.readOnly || this.frozen(s.markup)) return false;
    this.options.onEditTableCell?.(s.markup.id, s.cell.row, s.cell.col, text);
    return true;
  }

  /** Viewports: dashed outlines with their name and scale, so measurements inside are explained. */
  private drawViewports(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const viewports = this.store?.allViewports().filter((v) => v.pageIndex === pageIndex) ?? [];
    if (!viewports.length) return;
    const px = 1 / zoom;
    ctx.save();
    ctx.font = `${11 * px}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    for (const v of viewports) {
      const { x, y, w, h } = v.rect;
      ctx.strokeStyle = '#0d9488';
      ctx.lineWidth = px;
      ctx.setLineDash([6 * px, 4 * px]);
      ctx.strokeRect(x, y, w, h);
      const label = `${v.name} · ${v.scale.label}`;
      const tw = ctx.measureText(label).width + 8 * px;
      ctx.fillStyle = 'rgba(13, 148, 136, 0.85)';
      ctx.fillRect(x, y, tw, 16 * px);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, x + 4 * px, y + 2.5 * px);
    }
    ctx.restore();
  }

  /** Page-label regions to outline on every page (they apply at the same place on each sheet). */
  setRegions(regions: readonly PageRect[]) {
    this.regions = regions;
    this.viewer.invalidate();
  }

  private drawRegions(ctx: CanvasRenderingContext2D, zoom: number) {
    if (!this.regions.length) return;
    ctx.save();
    ctx.lineWidth = 1.5 / zoom;
    ctx.setLineDash([6 / zoom, 4 / zoom]);
    ctx.font = `600 ${12 / zoom}px system-ui, sans-serif`;
    this.regions.forEach((r, i) => {
      ctx.strokeStyle = REGION_STYLE.stroke;
      ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      const tag = String(i + 1);
      const s = 16 / zoom;
      ctx.fillStyle = REGION_STYLE.stroke;
      ctx.fillRect(r.x, r.y - s, s, s);
      ctx.fillStyle = '#fff';
      ctx.fillText(tag, r.x + 4 / zoom, r.y - 4 / zoom);
    });
    ctx.restore();
  }

  private geoOverlay: GeoOverlay | null = null;
  /** Open 3D models' linework on geospatial sheets (see setModelOverlay). */
  private modelOverlay: ((pageIndex: number) => readonly { bounds: Point[]; paths: Point[][] }[]) | null = null;

  /**
   * Shows (or, with null, hides) open 3D models' linework on the sheets: `layersFor` gives a page's
   * layers, each clipped to the geospatial region it was placed through. Display only.
   */
  setModelOverlay(layersFor: ((pageIndex: number) => readonly { bounds: Point[]; paths: Point[][] }[]) | null) {
    this.modelOverlay = layersFor;
    this.viewer.invalidate();
  }

  private drawModelOverlay(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const layers = this.modelOverlay?.(pageIndex);
    if (!layers?.length) return;
    ctx.save();
    ctx.strokeStyle = 'rgba(232, 89, 12, 0.85)';
    ctx.lineWidth = 1 / zoom;
    ctx.lineJoin = 'round';
    for (const layer of layers) {
      ctx.save();
      ctx.beginPath();
      layer.bounds.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.closePath();
      ctx.clip();
      ctx.beginPath();
      for (const path of layer.paths) path.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  /** Shows (or, with null, hides) the Geospatial panel's model over its sheets. */
  setGeoOverlay(overlay: GeoOverlay | null) {
    this.geoOverlay = overlay;
    this.viewer.invalidate();
  }

  private geoLayer(pageIndex: number) {
    return this.geoOverlay?.layers.find((l) => l.pageIndex === pageIndex) ?? null;
  }

  /** The model vertex nearest a page point, within reach on screen. */
  private geoVertexAt(p: Point, pageIndex: number): Point | null {
    const layer = this.geoLayer(pageIndex);
    if (!layer) return null;
    const reach = (this.hitPx * 2.5) / this.viewer.zoomFor(pageIndex);
    let best: Point | null = null;
    let dist = reach;
    const consider = (q: Point) => {
      const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (d <= dist) {
        dist = d;
        best = q;
      }
    };
    for (const path of layer.paths) for (const q of path) consider(q);
    for (const q of layer.points) consider(q);
    return best;
  }

  /** The drag so far, as an offset on one sheet (through the world, from the sheet pressed). */
  private geoDragOn(pageIndex: number): Point {
    const g = this.gesture;
    if (g?.kind !== 'geoMove' || (!g.dx && !g.dy)) return [0, 0];
    const from = this.geoLayer(g.pageIndex);
    const to = this.geoLayer(pageIndex);
    if (!from || !to) return [0, 0];
    const vec = (m: Affine, [x, y]: Point): Point => {
      const o = applyAffine(m, [0, 0]);
      const v = applyAffine(m, [x, y]);
      return [v[0] - o[0], v[1] - o[1]];
    };
    return vec(to.fromWorld, vec(from.toWorld, [g.dx, g.dy]));
  }

  private drawGeoOverlay(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const o = this.geoOverlay;
    const layer = this.geoLayer(pageIndex);
    if (!o || !layer) return;
    const [dx, dy] = this.geoDragOn(pageIndex);
    ctx.save();
    const outline = () => {
      ctx.beginPath();
      layer.bounds.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.closePath();
    };
    if (layer.bounds.length) {
      ctx.strokeStyle = '#0891b2';
      ctx.lineWidth = 1 / zoom;
      ctx.setLineDash([4 / zoom, 4 / zoom]);
      outline();
      ctx.stroke();
      ctx.setLineDash([]);
      if (o.clip) {
        outline();
        ctx.clip();
      }
    }
    ctx.translate(dx, dy);
    ctx.strokeStyle = 'rgba(8, 145, 178, 0.9)';
    ctx.lineWidth = 1.25 / zoom;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (const path of layer.paths) path.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    ctx.stroke();
    ctx.fillStyle = 'rgba(8, 145, 178, 0.9)';
    const r = 2 / zoom;
    for (const p of layer.points) ctx.fillRect(p[0] - r, p[1] - r, 2 * r, 2 * r);
    ctx.translate(-dx, -dy);
    // Alignment pairs: the model's point (cyan ring), the drawing's (red cross), joined by a line.
    ctx.font = `600 ${11 / zoom}px system-ui, sans-serif`;
    const onPage = (w: Point): Point => applyAffine(layer.fromWorld, w);
    o.pairs.forEach((pair, i) => {
      const model = pair.model && onPage(pair.model);
      const page = pair.page && onPage(pair.page);
      if (model && page) {
        ctx.strokeStyle = '#7c3aed';
        ctx.lineWidth = 1 / zoom;
        ctx.setLineDash([3 / zoom, 3 / zoom]);
        ctx.beginPath();
        ctx.moveTo(model[0], model[1]);
        ctx.lineTo(page[0], page[1]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (model) {
        ctx.strokeStyle = '#0891b2';
        ctx.lineWidth = 2 / zoom;
        ctx.beginPath();
        ctx.arc(model[0], model[1], 6 / zoom, 0, 2 * Math.PI);
        ctx.stroke();
        ctx.fillStyle = '#0891b2';
        ctx.fillText(`M${i + 1}`, model[0] + 8 / zoom, model[1] - 8 / zoom);
      }
      if (page) {
        const sz = 7 / zoom;
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 2 / zoom;
        ctx.beginPath();
        ctx.moveTo(page[0] - sz, page[1]);
        ctx.lineTo(page[0] + sz, page[1]);
        ctx.moveTo(page[0], page[1] - sz);
        ctx.lineTo(page[0], page[1] + sz);
        ctx.stroke();
        ctx.fillStyle = '#dc2626';
        ctx.fillText(`P${i + 1}`, page[0] + 8 / zoom, page[1] + 14 / zoom);
      }
    });
    ctx.restore();
  }

  private portalGuides: readonly PortalGuide[] = [];

  /** Portals to outline on their linked pages (Experimental). */
  setPortalGuides(guides: readonly PortalGuide[]) {
    this.portalGuides = guides;
    this.viewer.invalidate();
  }

  private drawPortals(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const shown = this.portalGuides.filter((p) => p.pages.includes(pageIndex) && p.points.length >= 3);
    if (!shown.length) return;
    ctx.save();
    ctx.lineWidth = 1.5 / zoom;
    ctx.setLineDash([8 / zoom, 4 / zoom]);
    ctx.font = `600 ${11 / zoom}px system-ui, sans-serif`;
    for (const p of shown) {
      ctx.beginPath();
      p.points.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])));
      ctx.closePath();
      ctx.fillStyle = 'rgba(13, 148, 136, 0.06)';
      ctx.fill();
      ctx.strokeStyle = '#0d9488';
      ctx.stroke();
      const top = p.points.reduce((a, b) => (b[1] < a[1] || (b[1] === a[1] && b[0] < a[0]) ? b : a));
      ctx.fillStyle = '#0d9488';
      ctx.fillText(`${p.name} (${p.pages.length} pages)`, top[0] + 4 / zoom, top[1] - 4 / zoom);
    }
    ctx.restore();
  }

  private stitchGuides: StitchGuides | null = null;

  /** Shows (or, with null, hides) the hand-placed match lines and stitch regions. */
  setStitchGuides(guides: StitchGuides | null) {
    this.stitchGuides = guides;
    this.viewer.invalidate();
  }

  /** The end of a shown match line under a page point, if any. */
  private guideEndAt(p: Point, pageIndex: number): { id: string; end: 0 | 1 } | null {
    const tol = this.hitPx / this.viewer.zoomFor(pageIndex);
    for (const l of this.stitchGuides?.lines ?? []) {
      if (l.pageIndex !== pageIndex) continue;
      if (Math.hypot(p[0] - l.p0[0], p[1] - l.p0[1]) <= tol) return { id: l.id, end: 0 };
      if (Math.hypot(p[0] - l.p1[0], p[1] - l.p1[1]) <= tol) return { id: l.id, end: 1 };
    }
    return null;
  }

  private drawStitchGuides(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const guides = this.stitchGuides;
    if (!guides) return;
    ctx.save();
    const region = guides.regions[pageIndex];
    const size = this.viewer.pageSize(pageIndex);
    if (region?.length && size) {
      // Shade what the stitch leaves out (title block, legend...), and outline what it keeps.
      ctx.beginPath();
      ctx.rect(0, 0, size.width, size.height);
      region.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.closePath();
      ctx.fillStyle = 'rgba(100, 116, 139, 0.28)';
      ctx.fill('evenodd');
      ctx.beginPath();
      region.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.closePath();
      ctx.strokeStyle = '#7c3aed';
      ctx.lineWidth = 1.5 / zoom;
      ctx.setLineDash([6 / zoom, 4 / zoom]);
      ctx.stroke();
    }
    ctx.font = `600 ${12 / zoom}px system-ui, sans-serif`;
    for (const l of guides.lines) {
      if (l.pageIndex !== pageIndex) continue;
      const colour = l.problem ? '#d97706' : l.paired ? '#16a34a' : '#dc2626';
      ctx.strokeStyle = colour;
      ctx.fillStyle = colour;
      ctx.lineWidth = (l.id === guides.selected ? 4 : 2.5) / zoom;
      ctx.setLineDash([10 / zoom, 5 / zoom]);
      ctx.beginPath();
      ctx.moveTo(l.p0[0], l.p0[1]);
      ctx.lineTo(l.p1[0], l.p1[1]);
      ctx.stroke();
      ctx.setLineDash([]);
      // An arrow from the middle of the line into the side this sheet keeps.
      const [dx, dy] = [l.p1[0] - l.p0[0], l.p1[1] - l.p0[1]];
      const length = Math.hypot(dx, dy) || 1;
      const [nx, ny] = [(-dy / length) * l.contentSide, (dx / length) * l.contentSide];
      const mid: Point = [(l.p0[0] + l.p1[0]) / 2, (l.p0[1] + l.p1[1]) / 2];
      const tip: Point = [mid[0] + (nx * 28) / zoom, mid[1] + (ny * 28) / zoom];
      const back = 8 / zoom;
      ctx.beginPath();
      ctx.moveTo(mid[0], mid[1]);
      ctx.lineTo(tip[0], tip[1]);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(tip[0] + nx * 2 / zoom, tip[1] + ny * 2 / zoom);
      ctx.lineTo(tip[0] - nx * back + (dx / length) * back * 0.6, tip[1] - ny * back + (dy / length) * back * 0.6);
      ctx.lineTo(tip[0] - nx * back - (dx / length) * back * 0.6, tip[1] - ny * back - (dy / length) * back * 0.6);
      ctx.closePath();
      ctx.fill();
      for (const end of [l.p0, l.p1]) {
        ctx.beginPath();
        ctx.arc(end[0], end[1], 4 / zoom, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillText(l.name, tip[0] + 4 / zoom, tip[1] - 4 / zoom);
    }
    ctx.restore();
  }

  /** While a measurement is being clicked out, pointer positions are wanted in its page's space. */
  activePage(): number | null {
    return this.gesture?.kind === 'multi' ? this.gesture.markup.pageIndex : null;
  }

  /** Whether the current drag gesture should pan the view when the pointer reaches its edge. */
  canAutoPan(): boolean {
    const g = this.gesture;
    if (!g) return false;
    if (g.kind === 'link' || g.kind === 'formField' || g.kind === 'scaleRef') return false;
    if (g.kind === 'draw' && TYPE_INFO[g.markup.type].draw === 'place') return false;
    return true;
  }

  /**
   * A markup belongs to one page but can hang over the edge onto the next. A pointer on that next page is
   * in the wrong page's space for it, so a press on the selected markup's overhang (its handle or stroke)
   * is taken into the markup's own page, and the gesture it starts follows in that space until release.
   */
  private overhangRoute(pt: PagePoint, pageIndex: number, press: boolean): { pt: PagePoint; pageIndex: number } {
    if (!this.store) return { pt, pageIndex };
    if (!press) {
      const o = this.overhang;
      return o && this.gesture && pageIndex === o.from ? { pt: this.viewer.mapPoint(o.from, o.to, pt), pageIndex: o.to } : { pt, pageIndex };
    }
    this.overhang = null;
    const hit = this.overhangTarget(pt, pageIndex);
    if (!hit) return { pt, pageIndex };
    this.overhang = { from: pageIndex, to: hit.pageIndex };
    return hit;
  }

  /**
   * Finds the topmost visible markup belonging to another placed page whose shape or label reaches
   * `pt` on `pageIndex` (for example, a markup straddling two pages in continuous view).
   */
  private overhangMarkupAt(pt: PagePoint, pageIndex: number): { markup: Markup; pt: PagePoint } | null {
    const store = this.store;
    if (!store || !this.viewer.isPlaced(pageIndex)) return null;
    const mapped = new Map<number, { q: Point; tol: number; size: { width: number; height: number } | null }>();
    const stitched = this.viewer.isStitched;
    const candidates: Markup[] = [];
    for (const m of store.all()) {
      if (m.pageIndex === pageIndex || !this.viewer.isPlaced(m.pageIndex)) continue;
      let entry = mapped.get(m.pageIndex);
      if (!entry) {
        const next = {
          q: toPoint(this.viewer.mapPoint(pageIndex, m.pageIndex, pt)),
          tol: this.hitPx / this.viewer.zoomFor(m.pageIndex),
          size: this.viewer.pageSize(m.pageIndex),
        };
        mapped.set(m.pageIndex, next);
        entry = next;
      }
      const { q, tol, size } = entry;
      // Outside stitched views, pages do not overlap, so a hit on another page's markup lies outside
      // that page's own bounds. (This also avoids false cross-page hits when a test viewer maps
      // every point to itself.)
      if (!stitched && size && q[0] >= 0 && q[0] <= size.width && q[1] >= 0 && q[1] <= size.height) continue;
      if (hitTest(m, q, tol) || labelHit(this.onScreen(m), q, store.scaleOf(m), tol / 2)) candidates.push(m);
    }
    if (!candidates.length) return null;
    const top = this.shownMarkups(candidates).at(-1);
    return top ? { markup: top, pt: mapped.get(top.pageIndex)!.q } : null;
  }

  /** Where a press on `pageIndex` lands on a markup that hangs over onto it, in that markup's page. */
  private overhangTarget(pt: PagePoint, pageIndex: number): { pt: PagePoint; pageIndex: number; selected: boolean } | null {
    const { tool } = this.state;
    if (!this.store || (tool !== 'select' && tool !== 'pan' && tool !== 'selectText') || this.gesture) return null;
    const onPage = this.hitAt(toPoint(pt), pageIndex);
    const single = this.handleTargets();
    // Several selected markups on one page move together by their strokes (the group frame's own handles stay on its page).
    const selectedTargets = single.length ? single : tool === 'select' ? [...this.state.selected].map((id) => this.store!.get(id)).filter((m): m is Markup => !!m) : [];
    const targets = single.length || (selectedTargets.length >= 2 && selectedTargets.every((m) => m.pageIndex === selectedTargets[0]!.pageIndex)) ? selectedTargets : [];
    for (const m of targets) {
      // Only between two pages the view lays out together (otherwise a point maps to itself), and never
      // for a locked markup, which has no handles to grab.
      if (m.pageIndex === pageIndex || this.frozen(m) || !this.viewer.isPlaced(pageIndex) || !this.viewer.isPlaced(m.pageIndex)) continue;
      const q = this.viewer.mapPoint(pageIndex, m.pageIndex, pt);
      const zoom = this.viewer.zoomFor(m.pageIndex);
      const tol = this.hitPx / zoom;
      const near = (at: readonly number[], reach = tol) => Math.abs(at[0]! - q[0]) <= reach && Math.abs(at[1]! - q[1]) <= reach;
      const text = !this.store.readOnly ? labelHandles(this.onScreen(m), zoom) : null;
      const onHandle = single.length > 0 && (
        handlePositions(m).some(([x, y]) => near([x, y])) ||
        (!this.store.readOnly && ((): boolean => {
          const knob = rotateHandle(m, zoom);
          const total = labelMoveKnob(this.onScreen(m));
          return !!(knob && near(knob.at, tol * 1.5)) || !!(text && (near(text.rotate.at, tol * 1.5) || near(text.move, tol * 1.5))) ||
            !!(total && near(total, tol * 1.5)) || segmentLabels(this.onScreen(m)).some(({ at }) => near(at)) || curveHandles(m).some((c) => near(c.at, tol * 1.2));
        })())
      );
      // A handle wins; a stroke only when no markup on the pressed page is drawn over that spot.
      if (onHandle || (hitTest(m, toPoint(q), tol) && !onPage)) return { pt: q, pageIndex: m.pageIndex, selected: true };
    }
    // Unselected markups hanging over onto this page are selectable too, unless a markup on this page sits on top.
    if (!onPage) {
      const over = this.overhangMarkupAt(pt, pageIndex);
      if (over && !(this.state.selected.has(over.markup.id) && this.frozen(over.markup))) {
        return { pt: over.pt, pageIndex: over.markup.pageIndex, selected: this.state.selected.has(over.markup.id) };
      }
    }
    return null;
  }

  /**
   * The page a moved markup (or group of markups) lands on when its centre drops on another sheet
   * placed with `from`. Returns `null` when it stays on `from` (or falls in a gap between sheets).
   */
  private dropPage(from: number, movedMarkups: readonly Markup[]): number | null {
    if (!movedMarkups.length || !this.viewer.isPlaced(from)) return null;
    const rects = movedMarkups.map(shapeBounds);
    const x0 = Math.min(...rects.map((r) => r.x));
    const y0 = Math.min(...rects.map((r) => r.y));
    const x1 = Math.max(...rects.map((r) => r.x + r.w));
    const y1 = Math.max(...rects.map((r) => r.y + r.h));
    const target = this.viewer.pageUnder(from, [(x0 + x1) / 2, (y0 + y1) / 2]);
    return target !== null && target !== from && this.viewer.isPlaced(target) ? target : null;
  }

  /**
   * The affine mapping from page `from` into page `to`, derived from `viewer.mapPoint`.
   * Handles continuous vertical offsets, side-by-side layouts, and stitched sheet rotations/scales.
   */
  private pageAffine(from: number, to: number): MarkupAffine {
    const o = this.viewer.mapPoint(from, to, [0, 0]);
    const ex = this.viewer.mapPoint(from, to, [1, 0]);
    const ey = this.viewer.mapPoint(from, to, [0, 1]);
    return { a: ex[0] - o[0], b: ex[1] - o[1], c: ey[0] - o[0], d: ey[1] - o[1], e: o[0], f: o[1] };
  }

  /** Moves `m` by `(dx, dy)` in its own page space, and onto `to` if dropped on another page. */
  private movedPatch(m: Markup, dx: number, dy: number, to: number | null): Partial<Omit<Markup, 'id'>> {
    const shifted = moved(m, dx, dy);
    if (to === null || to === m.pageIndex) return shifted;
    const t = this.pageAffine(m.pageIndex, to);
    const isTranslation = Math.abs(t.a - 1) < 1e-9 && Math.abs(t.b) < 1e-9 && Math.abs(t.c) < 1e-9 && Math.abs(t.d - 1) < 1e-9;
    const geometry: Partial<Markup> = isTranslation ? moved(m, dx + t.e, dy + t.f) : transformMarkup({ ...m, ...shifted }, t);
    const { id: _id, ...rest } = geometry;
    // Clearing `pdfAnnot` prevents the moved markup from falsely matching an annotation at the same
    // index on the destination page; the old page's annotation is removed on save.
    return { ...rest, pageIndex: to, ...(m.pdfAnnot ? { pdfAnnot: undefined } : {}) };
  }

  pointerDown(e: PointerEvent, pt: PagePoint, pageIndex: number): boolean {
    ({ pt, pageIndex } = this.overhangRoute(pt, pageIndex, true));
    this.page = pageIndex;
    this.pointerKind = e.pointerType || 'mouse';
    if (!this.store) return false;
    // Pan and Select Text still select (and move) a markup that is pressed.
    const tool = this.selectsHere(pageIndex, pt) ? 'select' : this.state.tool;
    // Pressing anywhere else lets go of selected text (a drag over words picks new text).
    if (e.button === 0) this.clearTextSelection();

    // Picking markups for a field's link: a markup clicked joins or leaves the link.
    if (this.linkPick && e.button === 0) {
      const hit = this.hitAt(toPoint(pt));
      if (hit) {
        this.linkPick.onPick(hit.id);
        this.viewer.invalidate();
        return true;
      }
      return false;
    }

    // Adding a leader to a callout or text box: left-click places the arrow tip, right-click cancels.
    if (this.gesture?.kind === 'calloutLeader') {
      const g = this.gesture;
      this.setGesture(null);
      this.snapHit = null;
      if (e.button !== 0) return true;
      const m = this.store.get(g.id);
      if (m && canAddLeader(m) && !this.frozen(m) && !this.store.readOnly && pageIndex === m.pageIndex) {
        const tip = this.resolve(pt, e, null, m.id);
        const patch = withCalloutLeader(m, tip, CALLOUT_LANDING_PX / this.viewer.zoomFor(m.pageIndex));
        if (patch) {
          this.store.checkpoint();
          this.store.update(m.id, patch);
          this.select([m.id]);
        }
      }
      return true;
    }

    // Placing a callout (second click): arm on pointerDown and commit on pointerUp so the mouse click
    // finishes before TextEditor mounts and takes focus (otherwise mousedown blurs and removes it).
    if (this.gesture?.kind === 'calloutPlace') {
      const g = this.gesture;
      this.snapHit = null;
      if (e.button !== 0) {
        this.setGesture(null);
        return true;
      }
      if (pageIndex === g.markup.pageIndex) this.positionCalloutPlace(g, pt, pageIndex);
      g.placing = true;
      return true;
    }

    // The Geospatial panel's model: dragged, or a point on it or the sheet picked for alignment.
    const geo = this.geoOverlay;
    const layer = this.geoLayer(pageIndex);
    if (e.button === 0 && geo && layer && geo.mode !== 'none') {
      const p = toPoint(pt);
      const world = (q: Point): Point => applyAffine(layer.toWorld, q);
      if (geo.mode === 'move') this.setGesture({ kind: 'geoMove', start: p, dx: 0, dy: 0, pageIndex });
      else if (geo.mode === 'pickModel') this.options.onGeoPick?.('model', world(this.geoVertexAt(p, pageIndex) ?? p));
      else this.options.onGeoPick?.('page', world(this.resolve(pt, e, null)));
      return true;
    }

    // With the Stitching panel open, the ends of its match lines can be dragged.
    if (e.button === 0 && !this.store.readOnly && (tool === 'select' || (tool === 'matchLine' && this.gesture?.kind !== 'multi'))) {
      const end = this.guideEndAt(toPoint(pt), pageIndex);
      if (end) {
        const line = this.stitchGuides!.lines.find((l) => l.id === end.id)!;
        this.setGesture({ kind: 'guideEnd', ...end, from: end.end ? line.p1 : line.p0 });
        return true;
      }
    }

    if (tool === 'stitchMove') {
      if (e.button !== 0 || this.store.readOnly) return false;
      if (!this.viewer.isStitched) {
        this.options.onNotice?.(msg('Move Sheet works in the Stitched View: turn it on from the Stitching panel.'));
        return true;
      }
      this.setGesture({ kind: 'stitchMove', start: toPoint(this.viewer.pageToWorld(pageIndex, pt)) });
      return true;
    }

    if (isCadTool(tool)) {
      if (e.button !== 0 || this.store.readOnly) return false;
      this.cadClickAt(tool, pt, e, pageIndex);
      return true;
    }

    if (tool === 'painter') {
      const hit = this.hitAt(toPoint(pt));
      const source = this.state.painterSource;
      if (hit && source && !this.frozen(hit) && !this.store.readOnly) {
        this.store.checkpoint();
        this.store.update(hit.id, { style: paintedStyle(source, hit) });
      }
      return true;
    }

    if (tool === 'eraser') {
      if (e.button !== 0 || this.store.readOnly) return false;
      this.store.checkpoint();
      this.setGesture({ kind: 'erase', pageIndex });
      this.eraseAt(pageIndex, toPoint(pt));
      return true;
    }

    if (tool === 'offset') {
      const source = this.state.painterSource;
      if (e.button !== 0 || this.store.readOnly) return false;
      if (!source) {
        const hit = this.hitAt(toPoint(pt));
        if (hit && canOffset(hit)) this.setState({ painterSource: structuredClone(hit), selected: new Set([hit.id]) });
        return true;
      }
      const copies = this.offsetCopiesAt(source, toPoint(pt));
      if (!copies.length) return true;
      const store = this.store;
      const now = Date.now();
      const made = copies.map((points, k): Markup => ({ ...structuredClone(source), id: crypto.randomUUID(), points, groupId: undefined, locked: undefined, status: 'none', author: this.options.author(), createdAt: now + k, modifiedAt: now + k }));
      store.checkpoint();
      store.batch(() => made.forEach((m) => store.add(m)));
      this.ghost = null;
      const selected = new Set(made.map((m) => m.id));
      // Like CAD offset the tool stays on for the next pick (unless Reuse is off); Escape ends it.
      if (settings.get().reuseTool) this.setState({ painterSource: null, selected });
      else this.setState({ tool: 'select', painterSource: null, selected });
      return true;
    }

    if (tool === 'editText') {
      if (e.button !== 0) return false;
      this.options.onEditPdfText?.(pageIndex, toPoint(pt));
      return true;
    }

    if (tool === 'dynamicFill') {
      if (e.button !== 0) return false;
      void this.fillAt(pageIndex, toPoint(pt)).then(({ error }) => {
        if (error) this.options.onNotice?.(error);
      });
      return true;
    }

    if (tool === 'pickLine') {
      if (e.button !== 0) return false;
      void this.pickLineAt(pageIndex, toPoint(pt)).then(({ error }) => {
        if (error) this.options.onNotice?.(error);
      });
      return true;
    }

    if (tool === 'lasso') {
      this.setGesture({ kind: 'lasso', pageIndex, path: [toPoint(pt)], add: e.shiftKey });
      return true;
    }

    // Real-world lengths need the page's scale: ask for it before starting.
    if (e.button === 0 && !this.gesture && needsScale(tool) && this.options.onScaleRequired && !this.store.isScaledAt(pageIndex, toPoint(pt))) {
      this.options.onScaleRequired(pageIndex, tool);
      return true;
    }

    if (tool === 'calibrateElevation' && e.button === 0 && !this.gesture && this.state.elevationCalibrateMode === 'pick') {
      const vp = this.vectorPick?.pageIndex === pageIndex ? this.vectorPick : null;
      const cand = vp?.result.candidates[0];
      if (cand && cand.points.length >= 2) {
        const p0: Point = [cand.points[0]![0], cand.points[0]![1]];
        const p1: Point = [cand.points[cand.points.length - 1]![0], cand.points[cand.points.length - 1]![1]];
        this.vectorPick = null;
        this.viewer.invalidate();
        this.options.onCalibrateElevation?.(pageIndex, p0, p1);
      } else {
        this.options.onNotice?.(msg('No PDF line found there — switch to Draw Line to draw your own reference line'));
      }
      return true;
    }

    if (tool === 'elevation' && e.button === 0 && !this.store.elevationDatum(pageIndex)) {
      this.options.onNotice?.(msg('Set a reference elevation level first: select a PDF line or draw a line'));
      this.setTool('calibrateElevation');
      return true;
    }

    const template = this.state.preset?.template;
    if (template && tool !== 'select') {
      if (e.button !== 0) return false;
      this.ghost = null;
      this.placeTemplate(template, pageIndex, pt, !this.state.preset?.once);
      return true;
    }

    // Draw to Scale: a click after the first corner places the opposite one.
    const anchor = this.sketchAnchor;
    if (anchor && tool === anchor.type && anchor.pageIndex === pageIndex && e.button === 0) {
      const to = this.resolve(pt, e, anchor.at);
      const zoom = this.viewer.zoomFor(pageIndex);
      const [dx, dy] = [Math.abs(to[0] - anchor.at[0]) * zoom, Math.abs(to[1] - anchor.at[1]) * zoom];
      if (sketchesCircle(anchor.type) ? Math.hypot(dx, dy) >= this.dragPx : dx >= this.dragPx && dy >= this.dragPx) this.placeSketchBox(this.sketchBoxPoints(anchor, to));
      return true;
    }

    if (tool === 'scaleLength') {
      if (e.button === 0) this.scaleClick(pt, e, pageIndex);
      return true;
    }

    // Snapshot: a press-and-drag is a box; a plain click starts a polygon, whose later clicks come here.
    const spec = POLYGON_REGION_TOOLS.has(tool) && this.gesture?.kind !== 'multi' ? null : clickSpec(tool);
    if (spec) {
      const g = this.gesture;
      const p = this.resolve(pt, e, g?.kind === 'multi' ? g.markup.points.at(-1)! : null);
      if (g?.kind === 'multi') {
        const { markup } = g;
        const first = markup.points[0]!;
        const arc = e.button === 0 && !g.calibrate && ARC_TYPES.has(markup.type) ? this.state.arc : 'off';
        // 3-point arc: this click is the point on the curve; it places no vertex.
        if (arc === 'awaitMid') {
          g.arcPress = true;
          g.down = p;
          g.hover = p;
          this.setArc('awaitEnd', p);
          this.clearTracking();
          return true;
        }
        const closes = !!spec.closes && markup.points.length >= 3 && Math.hypot(p[0] - first[0], p[1] - first[1]) * this.viewer.zoomFor(this.page) <= snapPx();
        if (closes) {
          // An arc ended on the first vertex bends the closing segment.
          if (arc === 'awaitEnd' && this.arcMid) {
            const n = markup.points.length;
            const bulge = this.arcBulge(markup.points[n - 1]!, this.arcMid, first);
            if (bulge) markup.bulges = Array.from({ length: n }, (_, i) => (i === n - 1 ? bulge : (markup.bulges?.[i] ?? 0)));
          }
          this.finish();
          return true;
        }
        if (arc === 'awaitEnd' && this.arcMid) {
          // The arc's end: the segment arriving here bends through the middle click.
          const bulge = this.arcBulge(markup.points.at(-1)!, this.arcMid, p);
          markup.points = [...markup.points, p];
          const last = markup.points.length - 2;
          if (bulge || markup.bulges) markup.bulges = Array.from({ length: last + 1 }, (_, i) => (i === last ? bulge : (markup.bulges?.[i] ?? 0)));
          trimBulges(markup);
          g.curve = undefined;
          g.down = p;
          g.arcPress = true;
          this.setArc('off');
          this.commitResumed(g);
          // A resumed markup lives in the store: the arc goes with its point (same undo step).
          if (g.resume && this.store) this.store.update(g.resume.id, { bulges: markup.bulges ? [...markup.bulges] : undefined });
          this.clearTracking();
          this.refreshSketch();
          return true;
        }
        // Ctrl-press and drag away from the new point bends the segment arriving at it (see MultiCurve).
        // Ctrl alone changes nothing here: snapping is switched off with Alt, not Ctrl. The first point has no segment
        // to bend, so a Ctrl press there still starts a drag-rectangle as it always did.
        const curves = e.button === 0 && (e.ctrlKey || e.metaKey) && !g.calibrate && ARC_TYPES.has(markup.type) && markup.points.length >= 1;
        const from = markup.points.at(-1)!;
        markup.points = [...markup.points, p];
        if (curves || markup.bulges) markup.bulges = Array.from({ length: markup.points.length - 1 }, (_, i) => markup.bulges?.[i] ?? 0);
        g.curve = curves ? { segment: markup.points.length - 2, from, active: true } : undefined;
        g.down = p;
        this.commitResumed(g);
        this.clearTracking();
        this.completeIfFixed();
        this.refreshSketch();
        return true;
      }
      // A cutout is drawn inside its area, on the area's page.
      if (tool === 'cutout' && this.store.get(this.cutoutTarget ?? '')?.pageIndex !== pageIndex) return false;
      const markup =
        tool === 'cloudPlus'
          ? { ...this.newMarkup('cloud', pageIndex, [p]), type: 'polygonCloud' as const }
          : this.newMarkup(tool === 'calibrate' || tool === 'calibrateElevation' || tool === 'matchLine' ? 'line' : tool === 'cutout' || tool === 'stitchPolygon' || tool === 'portalPolygon' ? 'polygon' : (tool as MarkupType), pageIndex, [p]);
      if (tool === 'calibrate' || tool === 'calibrateElevation') markup.style = { ...CALIBRATE_STYLE };
      if (tool === 'matchLine') markup.style = { ...MATCH_LINE_STYLE };
      if (tool === 'cutout' || tool === 'stitchPolygon' || tool === 'portalPolygon') markup.style = { ...CALIBRATE_STYLE, dash: 'dashed' };
      // A match line or elevation datum line, like a calibration line, is two points and makes no markup.
      this.setGesture({ kind: 'multi', markup, hover: p, down: p, calibrate: tool === 'calibrate' || tool === 'calibrateElevation' || tool === 'matchLine' });
      // A manual quantity is one point: the click places it.
      this.completeIfFixed();
      return true;
    }

    this.store.checkpoint();

    if (REGION_TOOLS.has(tool)) {
      const p = tool === 'snapshot' ? this.resolve(pt, e, null) : toPoint(pt);
      const markup = this.newMarkup('rect', pageIndex, [p, p]);
      markup.style = { ...REGION_STYLE };
      this.setGesture({ kind: 'draw', markup });
      return true;
    }

    if ((isMarkupTool(tool) && TYPE_INFO[tool].draw === 'text') || tool === 'selectText') {
      if (e.button !== 0) return false;
      // Select Text shows its selection like a highlight, but only copies the text.
      const markup = this.newMarkup(tool === 'selectText' ? 'textHighlight' : tool, pageIndex, []);
      if (tool === 'selectText') markup.style = { ...markup.style, stroke: '#3b82f6', opacity: 0.35 };
      this.setGesture({ kind: 'textMark', markup, from: toPoint(pt) });
      this.wordsFor(pageIndex);
      return true;
    }

    // Calibration is click-by-click and handled above.
    if (tool !== 'select' && tool !== 'calibrate' && tool !== 'calibrateElevation') {
      // Highlight marks the words under the pointer. Ctrl draws a free stroke, including over text.
      if (tool === 'highlighter' && this.startHighlighter(e, pageIndex, toPoint(pt))) return true;
      // Callout: first click places the arrow tip, second click places the text box (Bluebeam workflow).
      if (tool === 'callout') {
        if (e.button !== 0) return false;
        const tip = this.resolve(pt, e, null);
        const zoom = this.viewer.zoomFor(pageIndex);
        const land = CALLOUT_LANDING_PX / zoom;
        const markup = placeCallout(this.newMarkup('callout', pageIndex, [tip, tip]), tip, [tip[0] + land, tip[1]], land);
        this.setGesture({ kind: 'calloutPlace', markup, tip, down: tip });
        return true;
      }
      // Cloud+ draws a cloud, then adds a callout pointing at it.
      const type: MarkupType = tool === 'cloudPlus' ? 'cloud' : (tool as MarkupType);
      // A connector glues to shapes rather than snapping to points.
      const p = snapsWhileDrawing(type) && type !== 'connector' ? this.resolve(pt, e, null) : toPoint(pt);
      if (type === 'connector') this.connectStart = p;
      const markup = this.newMarkup(type, pageIndex, TYPE_INFO[type].draw === 'freehand' ? [p] : [p, p]);
      this.setGesture({ kind: 'draw', markup });
      return true;
    }

    // Handles of a single selected markup take priority.
    const p = toPoint(pt);
    const zoom = this.viewer.zoomFor(this.page);
    const tol = this.hitPx / zoom;
    // The box around a selected group: its handles stretch, scale and turn every member together.
    const group = this.groupSelection();
    if (group?.editable && group.markups[0]!.pageIndex === pageIndex) {
      const handle = groupHandleAt(group.frame, zoom, p, tol);
      if (handle) {
        this.setGesture({ kind: 'groupXform', ids: group.ids, groupId: group.groupId, handle, f: group.frame, t: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, angle: group.frame.angle });
        return true;
      }
    }
    for (const m of this.handleTargets()) {
      const text = m && !this.frozen(m) && !this.store.readOnly ? labelHandles(this.onScreen(m), zoom) : null;
      if (m && text && Math.hypot(text.rotate.at[0] - p[0], text.rotate.at[1] - p[1]) <= tol * 1.5) {
        const rotation = m.style.labelRotation ?? 0;
        this.setGesture({ kind: 'labelRotate', id: m.id, centre: text.move, base: text.angle - rotation, angle: rotation });
        return true;
      }
      if (m && text && Math.hypot(text.move[0] - p[0], text.move[1] - p[1]) <= tol * 1.5) {
        const from = { leader: m.style.leader ?? 0, along: m.style.labelOffset ?? 0 };
        this.setGesture({ kind: 'label', id: m.id, start: p, from, ...from });
        return true;
      }
      // A measurement's label is dragged by the knob under it; a polylength's segment lengths by the knobs
      // on them (Alt still bends the segment, and Shift-click on it adds a vertex).
      const movable = !!m && !this.frozen(m) && !this.store.readOnly;
      const totalKnob = movable ? labelMoveKnob(this.onScreen(m)) : null;
      if (m && totalKnob && Math.hypot(totalKnob[0] - p[0], totalKnob[1] - p[1]) <= tol * 1.5) {
        const from: [number, number] = m.style.labelShift ? [m.style.labelShift[0], m.style.labelShift[1]] : [0, 0];
        this.setGesture({ kind: 'labelShift', id: m.id, start: p, from, shift: from });
        return true;
      }
      const segment = movable && !e.altKey && !e.shiftKey ? segmentLabels(this.onScreen(m)).findIndex(({ at }) => Math.hypot(at[0] - p[0], at[1] - p[1]) <= tol) : -1;
      if (m && segment >= 0) {
        const own = m.style.segmentLabelShifts?.length === segmentCount(m) ? m.style.segmentLabelShifts[segment] : null;
        const from: [number, number] = own ? [own[0], own[1]] : [0, 0];
        this.setGesture({ kind: 'labelShift', id: m.id, segment, start: p, from, shift: from });
        return true;
      }
      const knob = m ? rotateHandle(m, zoom) : null;
      if (m && knob && Math.hypot(knob.at[0] - p[0], knob.at[1] - p[1]) <= tol * 1.5 && !this.store.readOnly) {
        this.setGesture({ kind: 'rotate', id: m.id, angle: (TURNED_BY_POINTS.has(m.type) ? m.pointsTurn : m.rotation) ?? 0 });
        return true;
      }
      const ch = m && !this.frozen(m) ? curveHandles(m).find((c) => Math.hypot(c.at[0] - p[0], c.at[1] - p[1]) <= tol * 1.2) : undefined;
      if (m && ch) {
        this.setGesture({ kind: 'curveHandle', id: m.id, segment: ch.segment, end: ch.end, point: ch.at, ...(ch.hole !== undefined ? { hole: ch.hole } : {}) });
        return true;
      }
      const index = m && !this.frozen(m) ? handlePositions(m).findIndex(([x, y]) => Math.abs(x - p[0]) <= tol && Math.abs(y - p[1]) <= tol) : -1;
      if (m && index >= 0) {
        // Alt-click on a vertex removes it (keeping the least the shape needs); so does Shift-click on a measurement's.
        const arcs = ARC_TYPES.has(m.type) && canEditVertices(m);
        const removes = e.altKey || (e.shiftKey && !(e.ctrlKey || e.metaKey) && arcs);
        if (removes && canEditVertices(m) && !this.store.readOnly) {
          const hv = holeVertexAt(m, index);
          const canDrop = hv ? m.holes![hv.hole]!.length > 3 : m.points.length > (CLICK_SHAPES[m.type]?.min ?? 2);
          if (canDrop) {
            const patch = removeVertex(m, index);
            const partner = m.type === 'polygonCloud' ? this.cloudPlusPartner(m) : null;
            this.store.checkpoint();
            if (partner && !this.frozen(partner)) {
              const landing = CALLOUT_LANDING_PX / this.viewer.zoomFor(m.pageIndex);
              this.store.batch(() => {
                this.store!.update(m.id, patch);
                this.store!.update(partner.id, { points: reattachCloudLeader(partner, { ...m, ...patch }, landing) });
              });
            } else this.store.update(m.id, patch);
            this.store.checkpoint();
          }
          return true;
        }
        // Ctrl-click on a measurement's vertex switches it between smooth and corner; elsewhere it does nothing.
        if ((e.ctrlKey || e.metaKey) && !e.altKey && canEditVertices(m)) {
          if (arcs && !this.store.readOnly) this.toggleSmooth(m, index);
          return true;
        }
        const linkedIndices =
          m.type === 'callout' && isCalloutKnee(index) && !e.altKey ? calloutStackedKnees(m.points, index, Math.max(0.5, 2 / zoom)) : undefined;
        // A press on a counted item that does not move it picks the item (Ctrl toggles it, Shift extends to it).
        const pick = m.type === 'count' ? (e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : 'set') : undefined;
        this.setGesture({ kind: 'handle', id: m.id, index, point: p, ...(pick ? { pick } : {}), ...(linkedIndices && linkedIndices.length > 1 ? { linkedIndices } : {}) });
        return true;
      }
      // Shift-click on a measurement's segment adds a vertex there (a curved segment splits into two arcs of the same curve).
      if (m && e.shiftKey && !(e.ctrlKey || e.metaKey || e.altKey) && !this.store.readOnly && !this.frozen(m) && ARC_TYPES.has(m.type) && canEditVertices(m)) {
        const hit = segmentHit(m, p, tol);
        if (hit) {
          this.store.checkpoint();
          this.store.update(m.id, insertVertex(m, hit));
          this.store.checkpoint();
          return true;
        }
      }
      const seg = m && this.reroutable(m) ? routeHandles(m.points, m.connect?.bends).find(({ at }) => Math.hypot(at[0] - p[0], at[1] - p[1]) <= tol * 1.5) : undefined;
      if (m && seg) {
        const route = editableRoute(m.points, m.connect?.bends)!;
        if (e.ctrlKey || e.metaKey || e.altKey) {
          // Ctrl- or Alt-click takes the segment out, if the route stays at right angles.
          const next = removeSegment(route, seg.mid, m.points[0]!, m.points[m.points.length - 1]!);
          if (next !== null) this.setBends(m, next);
          return true;
        }
        this.setGesture({ kind: 'segment', id: m.id, route, mid: seg.mid, runs: seg.runs, to: seg.runs === 'h' ? seg.at[1] : seg.at[0], start: m.points[0]! });
        return true;
      }
      const mid = m && !this.frozen(m) ? midpoints(m).find(({ at }) => Math.hypot(at[0] - p[0], at[1] - p[1]) <= tol) : undefined;
      if (m && mid && e.altKey && ARC_TYPES.has(m.type)) {
        // Alt-dragging a midpoint knob curves that segment (arc segments in measurements).
        const bulge = (mid.hole !== undefined ? m.holeBulges?.[mid.hole]?.[mid.index - 1] : m.bulges?.[mid.index - 1]) ?? 0;
        this.setGesture({ kind: 'bend', id: m.id, ...(mid.hole !== undefined ? { hole: mid.hole } : {}), segment: mid.index - 1, bulge });
        return true;
      }
      // A polylength's middle knobs drag its segment lengths (above) while those show: Shift-click adds a vertex.
      if (m && mid && !segmentLabels(this.onScreen(m)).length) {
        // Dragging a midpoint knob adds a vertex there (splitting a curved segment into two straight ones).
        if (mid.hole !== undefined && m.holes?.[mid.hole]) {
          const holes = m.holes.map((h, i) => (i === mid.hole ? [...h.slice(0, mid.index), mid.at, ...h.slice(mid.index)] : h));
          const cur = m.holeBulges?.[mid.hole];
          const nextBulges = cur ? [...cur.slice(0, mid.index - 1), 0, 0, ...cur.slice(mid.index)] : null;
          const patch = nextBulges ? { holes, ...withHoleBulgeList(m, mid.hole, nextBulges) } : { holes };
          this.store.update(m.id, patch);
          this.setGesture({ kind: 'handle', id: m.id, index: holeHandleIndex({ ...m, holes }, mid.hole, mid.index), point: p });
          return true;
        }
        const points = [...m.points];
        points.splice(mid.index, 0, mid.at);
        const bulges = m.bulges ? [...m.bulges] : undefined;
        bulges?.splice(mid.index - 1, 1, 0, 0);
        this.store.update(m.id, { points, ...(bulges ? { bulges } : {}) });
        this.setGesture({ kind: 'handle', id: m.id, index: mid.index, point: p });
        return true;
      }
      // A row or column line of the selected table drags to resize the two cells either side of it.
      const line = m?.type === 'table' && !this.frozen(m) && !this.store.readOnly && !e.shiftKey ? tableLineAt(m, p, tol) : null;
      if (m && line) {
        this.store.checkpoint();
        this.setGesture({ kind: 'tableLine', id: m.id, line, to: line.axis === 'col' ? p[0] : p[1] });
        return true;
      }
    }

    // A press on a dimension keeps its shape selected, for the double-click that edits it.
    if (e.button === 0 && this.dimensionAt(p, pageIndex)) return true;

    // Pressing the dashed box of a picked-out member selects its whole group again.
    const parent = e.shiftKey ? null : this.parentGroup();
    if (parent && onGroupOutline(parent.frame, p, tol)) {
      this.select(parent.ids);
      this.setGesture({ kind: 'move', start: p, dx: 0, dy: 0 });
      return true;
    }

    // Shift-click adds or removes by stacking order, not what Shift+Space picked.
    if (e.shiftKey) this.cycled = null;
    const hit = this.hitAt(p);
    if (!hit) {
      const widget = e.shiftKey ? undefined : this.formAt(p);
      if (widget) {
        this.select([]);
        this.setGesture({ kind: 'formField', widget, start: p });
        return true;
      }
      const link = this.linkAt(p);
      if (link && !e.shiftKey) {
        this.select([]);
        this.setGesture({ kind: 'link', link, start: p });
        return true;
      }
      // Dragging on empty page draws a selection box (Shift adds to the selection). Panning is
      // the Pan tool, the middle button, or the wheel; text is picked with Select Text.
      if (e.button !== 0) return false;
      this.setGesture({ kind: 'box', start: p, end: p, add: e.shiftKey });
      return true;
    }
    // A plain click on a markup with an action follows it; Ctrl/Alt-click, Shift-click or dragging selects it.
    if (hit.link && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !this.state.selected.has(hit.id)) {
      this.setGesture({ kind: 'hyperlink', markup: hit, start: p });
      return true;
    }
    // A callout's text box drags on its own, leaving the arrow tip where it points.
    if (hit.type === 'callout' && !this.frozen(hit) && !e.shiftKey && !this.store.readOnly && hit.points.length >= 4) {
      const box = boundsOf(hit.points.slice(2, 4));
      const [ux, uy] = unrotate(hit, p);
      if (ux >= box.x && ux <= box.x + box.w && uy >= box.y && uy <= box.y + box.h) {
        // The whole group (a Cloud+'s cloud and callout) is selected, but only the text box moves.
        if (!this.state.selected.has(hit.id)) this.select(this.withGroups([hit.id]));
        this.setGesture({ kind: 'calloutBox', id: hit.id, start: p, dx: 0, dy: 0 });
        return true;
      }
    }
    const members = this.withGroups([hit.id]);
    if (hit.type === 'table' && members.size === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const cell = tableCellAt(hit, p);
      const only = this.state.selected.size === 1 && this.state.selected.has(hit.id);
      const b = boundsOf(hit.points);
      const onFrame = Math.min(p[0] - b.x, b.x + b.w - p[0], p[1] - b.y, b.y + b.h - p[1]) <= tol;
      if (cell && only && e.shiftKey) {
        // Shift-click stretches the selected cells to this one.
        const at = this.state.tableCells;
        this.setState({ tableCells: { id: hit.id, anchor: at?.id === hit.id ? at.anchor : cell, focus: cell } });
        return true;
      }
      if (cell && !e.shiftKey && !onFrame) {
        this.setState({ selected: new Set([hit.id]), tableCells: { id: hit.id, anchor: cell, focus: cell } });
        // Dragging inside a table already selected selects a block of cells; the first press on one moves it.
        this.setGesture(only ? { kind: 'tableCells', id: hit.id, from: cell } : { kind: 'move', start: p, dx: 0, dy: 0 });
        return true;
      }
    }
    // A press on a member of the group already selected whole edits that member alone, if it is a click.
    const drill = !e.shiftKey && members.size > 1 && this.state.selected.has(hit.id) && this.groupSelection() ? hit.id : undefined;
    // Shift-clicking a selected markup deselects it, but only once it turns out to be a click: Shift-dragging moves it along an axis.
    let toggle: string[] | undefined;
    if (e.shiftKey) {
      const next = new Set(this.state.selected);
      const on = !next.has(hit.id);
      if (on) {
        for (const id of members) next.add(id);
        this.select(next);
      } else toggle = [...members];
    } else if (!this.state.selected.has(hit.id)) {
      this.select(members);
    }
    // Ctrl-dragging leaves the originals and drops copies.
    const copy = e.ctrlKey || e.metaKey;
    this.setGesture({ kind: 'move', start: p, dx: 0, dy: 0, ...(drill ? { drill } : {}), ...(copy ? { copy } : {}), ...(toggle ? { toggle } : {}) });
    return true;
  }

  pointerMove(e: PointerEvent, pt: PagePoint, pageIndex: number) {
    ({ pt, pageIndex } = this.overhangRoute(pt, pageIndex, false));
    this.page = pageIndex;
    this.lastPointer = { pageIndex, at: toPoint(pt) };
    const g = this.gesture;
    if (!g || g.kind === 'link' || g.kind === 'formField') return;
    if (g.kind === 'calloutLeader') {
      const m = this.store?.get(g.id);
      if (m && pageIndex === m.pageIndex) g.tip = this.resolve(pt, e, null, g.id);
      this.viewer.invalidate();
      return;
    }
    if (g.kind === 'calloutPlace') {
      if (pageIndex === g.markup.pageIndex) {
        this.positionCalloutPlace(g, pt, pageIndex);
        this.viewer.invalidate();
      }
      return;
    }
    if (g.kind === 'guideEnd') {
      const line = this.stitchGuides?.lines.find((l) => l.id === g.id);
      if (!line) return;
      const p = this.resolve(pt, e, g.end ? line.p0 : line.p1);
      if (g.end) line.p1 = p;
      else line.p0 = p;
      this.viewer.invalidate();
      return;
    }
    if (g.kind === 'stitchMove') {
      const w = this.viewer.pageToWorld(pageIndex, pt);
      this.options.onStitchDrag?.([w[0] - g.start[0], w[1] - g.start[1]], false);
      return;
    }
    if (g.kind === 'geoMove') {
      const p = toPoint(pt);
      g.dx = p[0] - g.start[0];
      g.dy = p[1] - g.start[1];
      this.viewer.invalidate();
      return;
    }
    if (g.kind === 'hyperlink') {
      const p = toPoint(pt);
      if (Math.hypot(p[0] - g.start[0], p[1] - g.start[1]) * this.viewer.zoomFor(this.page) < this.dragPx) return;
      this.select(this.withGroups([g.markup.id]));
      this.setGesture({ kind: 'move', start: g.start, dx: p[0] - g.start[0], dy: p[1] - g.start[1] });
      this.viewer.invalidate();
      return;
    }
    if (g.kind === 'erase') {
      this.eraseAt(g.pageIndex, toPoint(pt));
      return;
    }
    if (g.kind === 'textMark') {
      this.applyTextMark(g.markup, g.from, toPoint(pt));
    } else if (g.kind === 'pendingHighlight') {
      const m = g.markup;
      const p = toPoint(pt);
      const last = m.points[m.points.length - 1]!;
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) * this.viewer.zoomFor(this.page) >= 1.5) m.points = [...m.points, p];
      if (this.resolvePendingHighlight(g, p)) this.pointerMove(e, pt, pageIndex);
      else this.viewer.invalidate();
      return;
    } else if (g.kind === 'box') {
      g.end = toPoint(pt);
    } else if (g.kind === 'lasso') {
      const p = toPoint(pt);
      const last = g.path[g.path.length - 1]!;
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) * this.viewer.zoomFor(this.page) >= 3) g.path = [...g.path, p];
    } else if (g.kind === 'multi') {
      const curve = g.curve;
      if (curve?.active) {
        // Bend the segment just placed through the pointer; a short drag leaves it straight (a Ctrl-click).
        const q = toPoint(pt);
        const far = Math.hypot(q[0] - g.down[0], q[1] - g.down[1]) * this.viewer.zoomFor(this.page) > this.dragPx;
        const bulge = far ? bulgeThrough(curve.from, g.down, q) : 0;
        // Nearly straight snaps straight; at most three-quarters of a circle (as Alt-dragging a knob).
        const bulges = [...(g.markup.bulges ?? [])];
        bulges[curve.segment] = Math.abs(bulge) < 0.02 ? 0 : Math.max(-2.4, Math.min(2.4, bulge));
        g.markup.bulges = bulges;
        g.hover = null;
      } else {
        const rect = e.buttons & 1 && !g.arcPress ? this.dragRectCorners(g, pt, e) : null;
        g.dragRect = rect ?? undefined;
        g.hover = rect ? rect[2]! : this.resolve(pt, e, g.markup.points.at(-1)!);
      }
    } else if (g.kind === 'draw') {
      const m = g.markup;
      if (TYPE_INFO[m.type].draw === 'freehand') {
        const p = toPoint(pt);
        const last = m.points[m.points.length - 1]!;
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) * this.viewer.zoomFor(this.page) >= 1.5) m.points = [...m.points, p];
      } else if (m.type === 'signature' || m.type === 'image') {
        m.points = [m.points[0]!, keepAspect(m.points[0]!, toPoint(pt), this.state.preset?.aspect ?? 3)];
      } else if (m.type === 'stamp') {
        // The stamp fits inside the dragged box, its own shape kept.
        m.points = [m.points[0]!, fitAspect(m.points[0]!, toPoint(pt), m.stamp ? stampAspect(m.stamp) : 3)];
      } else if (m.type === 'callout') {
        // The arrow tip stays where the drag began; the box follows the pointer.
        placeCallout(m, m.points[0]!, toPoint(pt), CALLOUT_LANDING_PX / this.viewer.zoomFor(this.page));
      } else if (m.type === 'connector') {
        const p = toPoint(pt);
        const next = this.connectorBetween(m, this.connectStart ?? m.points[0]!, p);
        m.points = next.points;
        m.connect = next.connect;
        this.connectHover = { pageIndex, at: p };
      } else if (TYPE_INFO[m.type].draw === 'place') {
        // Placed with a click at a fixed size; dragging does not size them.
      } else if (e.shiftKey) {
        this.snapHit = null;
        m.points = [m.points[0]!, constrain(m.type, m.points[0]!, toPoint(pt))];
      } else {
        // Boxes that pick out a region (a label region, viewport or symbol to search for) do not snap.
        const region = REGION_TOOLS.has(this.state.tool) && this.state.tool !== 'snapshot';
        m.points = [m.points[0]!, m.type === 'text' || region ? toPoint(pt) : this.resolve(pt, e, null)];
      }
    } else if (g.kind === 'segment') {
      const p = toPoint(pt);
      g.to = g.runs === 'h' ? p[1] : p[0];
    } else if (g.kind === 'bend') {
      const m = this.store?.get(g.id);
      const ring = g.hole !== undefined ? m?.holes?.[g.hole] : m?.points;
      if (m && ring?.length) {
        const a = ring[g.segment]!;
        const b = ring[(g.segment + 1) % ring.length]!;
        // Nearly straight snaps straight; at most three-quarters of a circle.
        const bulge = bulgeThrough(a, b, toPoint(pt));
        g.bulge = Math.abs(bulge) < 0.02 ? 0 : Math.max(-2.4, Math.min(2.4, bulge));
      }
    } else if (g.kind === 'curveHandle') {
      g.point = toPoint(pt);
    } else if (g.kind === 'move' || g.kind === 'calloutBox') {
      const p = toPoint(pt);
      g.dx = p[0] - g.start[0];
      g.dy = p[1] - g.start[1];
      if (e.shiftKey) {
        // Shift keeps the drag to whichever axis it has travelled further along.
        if (Math.abs(g.dx) >= Math.abs(g.dy)) g.dy = 0;
        else g.dx = 0;
      }
      if (g.kind === 'move') {
        g.copy = e.ctrlKey || e.metaKey;
        const dragged = Math.hypot(p[0] - g.start[0], p[1] - g.start[1]) * this.viewer.zoomFor(this.page) >= this.dragPx;
        if (g.toggle && dragged) g.toggle = undefined;
        // Shift keeps to the axis rather than snapping; a press that has not yet become a drag is not snapped (dx and dy follow the raw pointer).
        if (dragged && !e.shiftKey) this.snapMove(g, e);
        else {
          this.snapHit = null;
          this.tracked = null;
        }
      }
    } else if (g.kind === 'tableLine') {
      g.to = g.line.axis === 'col' ? pt[0] : pt[1];
    } else if (g.kind === 'tableCells') {
      const m = this.store?.get(g.id);
      if (m) {
        const b = boundsOf(m.points);
        const cell = tableCellAt(m, [Math.min(Math.max(pt[0], b.x), b.x + b.w), Math.min(Math.max(pt[1], b.y), b.y + b.h)]);
        const now = this.state.tableCells;
        if (cell && (now?.focus.row !== cell.row || now.focus.col !== cell.col)) this.setState({ tableCells: { id: g.id, anchor: g.from, focus: cell } });
      }
    } else if (g.kind === 'label') {
      const m = this.store?.get(g.id);
      const line = m ? dimensionLine(m) : null;
      if (line) {
        const dx = pt[0] - g.start[0];
        const dy = pt[1] - g.start[1];
        // Shift keeps the text on its line; near the middle it settles there.
        const along = g.from.along + dx * line.dir[0] + dy * line.dir[1];
        g.along = Math.abs(along) * this.viewer.zoomFor(this.page) < this.hitPx ? 0 : along;
        g.leader = e.shiftKey ? g.from.leader : g.from.leader + dx * line.normal[0] + dy * line.normal[1];
      }
    } else if (g.kind === 'labelShift') {
      // Back near where it would sit, the label settles there.
      const shift: [number, number] = [g.from[0] + pt[0] - g.start[0], g.from[1] + pt[1] - g.start[1]];
      g.shift = Math.hypot(shift[0], shift[1]) * this.viewer.zoomFor(this.page) < this.hitPx ? [0, 0] : shift;
    } else if (g.kind === 'labelRotate') {
      // The knob sits above the text, so pointing straight up is no turn; Shift snaps to 15°.
      let angle = (Math.atan2(pt[1] - g.centre[1], pt[0] - g.centre[0]) * 180) / Math.PI + 90 - g.base;
      angle = ((((angle + 180) % 360) + 360) % 360) - 180;
      g.angle = e.shiftKey ? Math.round(angle / 15) * 15 : Math.abs(angle) < 2 ? 0 : Math.round(angle * 10) / 10;
    } else if (g.kind === 'groupXform') {
      const next = groupAffine(g.handle, g.f, toPoint(pt), e.shiftKey);
      if (next) {
        g.t = next.t;
        g.angle = next.angle;
      }
    } else if (g.kind === 'rotate') {
      const m = this.store?.get(g.id);
      if (m) {
        const [cx, cy] = rotationCentre(m);
        // The handle sits above the box, so pointing straight up is no turn; Shift snaps to 15°.
        let angle = (Math.atan2(pt[1] - cy, pt[0] - cx) * 180) / Math.PI + 90;
        angle = e.shiftKey ? Math.round(angle / 15) * 15 : Math.round(angle * 10) / 10;
        g.angle = ((angle % 360) + 360) % 360;
      }
    } else if (g.kind === 'scaleRef') {
      if (g.stage !== 'ask' && g.pageIndex === pageIndex) g.hover = this.resolve(pt, e, (g.stage === 'ref' ? g.ref[0] : g.target[0]) ?? null);
    } else {
      const m = this.store?.get(g.id);
      // Shift keeps the grip to 45° steps from its neighbour; a line's end, from its other end.
      const twoEnds = m && TYPE_INFO[m.type].handles === 'ends' && m.points.length === 2 && g.index < 2;
      const hv = m ? holeVertexAt(m, g.index) : null;
      const ring = hv ? m!.holes![hv.hole]! : m?.points;
      const vi = hv ? hv.vertex : g.index;
      const anchor = m && ring && (CLICK_SHAPES[m.type] || twoEnds) ? (ring[vi - 1] ?? ring[vi + 1] ?? null) : null;
      if (m && m.type === 'callout' && isCalloutKnee(g.index)) {
        const raw = toPoint(pt);
        this.snapHit = null;
        if (e.altKey) {
          g.point = raw;
          g.calloutSnap = null;
        } else {
          const moving = new Set(g.linkedIndices ?? [g.index]);
          const otherKnees = calloutKneeIndices(m.points).filter((k) => !moving.has(k)).map((k) => m.points[k]!);
          const snap = snapCalloutKnee(raw, contentBox(m), otherKnees, snapPx() / this.viewer.zoomFor(this.page), boxShapeOf(m));
          g.point = snap.point;
          g.calloutSnap = snap.snappedTo;
        }
      } else if (m && m.type !== 'connector' && g.index < 4 && lockedRatio(m, e.shiftKey)) {
        // The corner rides the box's diagonal, so snapping to a point off it would only mislead.
        this.snapHit = null;
        g.point = cornerKeepingAspect(m, g.index, toPoint(pt));
      } else {
        g.point = m?.type === 'connector' ? toPoint(pt) : this.resolve(pt, e, anchor, g.id);
        if (m?.type === 'connector') this.connectHover = { pageIndex, at: g.point };
      }
    }
    this.viewer.invalidate();
  }

  pointerUp(e: PointerEvent, pt: PagePoint, pageIndex: number) {
    ({ pt, pageIndex } = this.overhangRoute(pt, pageIndex, false));
    this.overhang = null;
    this.page = pageIndex;
    const g = this.gesture;
    if (!g || !this.store) return;
    if (g.kind === 'guideEnd') {
      this.setGesture(null);
      const line = this.stitchGuides?.lines.find((l) => l.id === g.id);
      const now = g.end ? line?.p1 : line?.p0;
      // A press on an end that didn't move it changes nothing.
      if (line && now && (now[0] !== g.from[0] || now[1] !== g.from[1]) && this.options.onMatchLineEdited?.(line.id, line.p0, line.p1) === false) {
        line[g.end ? 'p1' : 'p0'] = g.from;
        this.viewer.invalidate();
      }
      return;
    }
    if (g.kind === 'stitchMove') {
      this.setGesture(null);
      const w = this.viewer.pageToWorld(pageIndex, pt);
      this.options.onStitchDrag?.([w[0] - g.start[0], w[1] - g.start[1]], true);
      return;
    }
    if (g.kind === 'geoMove') {
      const o = this.geoOverlay;
      const from = this.geoLayer(g.pageIndex);
      if (o && from && (g.dx || g.dy)) {
        // Drawn where it was dropped until the panel places it there.
        const shifted = o.layers.map((l) => {
          const [dx, dy] = this.geoDragOn(l.pageIndex);
          const shift = (q: Point): Point => [q[0] + dx, q[1] + dy];
          return { ...l, paths: l.paths.map((path) => path.map(shift)), points: l.points.map(shift) };
        });
        const a = applyAffine(from.toWorld, g.start);
        const b = applyAffine(from.toWorld, [g.start[0] + g.dx, g.start[1] + g.dy]);
        this.geoOverlay = { ...o, layers: shifted };
        this.options.onGeoMoved?.(b[0] - a[0], b[1] - a[1]);
      }
      this.setGesture(null);
      this.viewer.invalidate();
      return;
    }
    if (g.kind === 'pendingHighlight') {
      const at = toPoint(pt);
      const m = g.markup;
      const last = m.points[m.points.length - 1]!;
      if (Math.hypot(at[0] - last[0], at[1] - last[1]) * this.viewer.zoomFor(this.page) >= 1.5) m.points = [...m.points, at];
      if (!this.resolvePendingHighlight(g, at)) this.setGesture({ kind: 'draw', markup: m });
      this.pointerUp(e, pt, pageIndex);
      return;
    }
    if (g.kind === 'multi') {
      if (g.curve?.active) {
        // Releasing sets the curved point; the segments after it are straight again.
        g.curve.active = false;
        g.hover = g.down;
        // A resumed markup lives in the store: keep the curve with the point it was placed with (same undo step).
        if (g.resume && this.store && g.markup.bulges) this.store.update(g.resume.id, { bulges: [...g.markup.bulges] });
        this.viewer.invalidate();
        return;
      }
      // A 3-point arc's click places what it places on the press; releasing adds nothing.
      if (g.arcPress) {
        g.arcPress = false;
        return;
      }
      // Area, Volume, Perimeter, Cutout and Cloud+: press, drag and release makes a rectangle in one motion.
      const rect = this.dragRectCorners(g, pt, e);
      if (rect) {
        if (this.state.tool === 'cloudPlus') {
          g.markup.type = 'cloud';
          g.markup.points = [rect[0]!, rect[2]!];
        } else {
          g.markup.points = rect;
        }
        g.dragRect = undefined;
        this.clearTracking();
        this.finish();
        return;
      }
      // Pressing, dragging and releasing places the second point, so a length can be dragged out.
      const p = this.resolve(pt, e, g.markup.points.at(-1)!);
      if (g.markup.points.length === 1 && Math.hypot(p[0] - g.down[0], p[1] - g.down[1]) * this.viewer.zoomFor(this.page) > this.dragPx) {
        g.markup.points = [...g.markup.points, p];
        this.completeIfFixed();
        this.refreshSketch();
      }
      return;
    }
    // Scale to Length and Add Leader go click by click.
    if (g.kind === 'scaleRef' || g.kind === 'calloutLeader') return;
    if (g.kind === 'calloutPlace') {
      // Second click finishes on pointerUp; first click stays in placement mode unless dragged (Cloud+ always waits for the placement click).
      const zoom = this.viewer.zoomFor(g.markup.pageIndex);
      if (g.placing || (!g.cloud && Math.hypot(pt[0] - g.down[0], pt[1] - g.down[1]) * zoom > this.dragPx * 2)) {
        if (this.page === g.markup.pageIndex) this.positionCalloutPlace(g, pt, g.markup.pageIndex);
        this.setGesture(null);
        this.store.checkpoint();
        if (g.cloud) {
          const groupId = crypto.randomUUID();
          const now = Date.now();
          const cloud = { ...g.cloud, groupId, createdAt: now, modifiedAt: now };
          const callout = { ...g.markup, groupId, createdAt: now + 1, modifiedAt: now + 1 };
          this.store.batch(() => {
            this.store!.add(cloud);
            this.store!.add(callout);
          });
          this.options.onCreated?.(cloud);
          this.setState({ tool: 'select', selected: new Set([cloud.id, callout.id]) });
          this.options.onEditText(callout.id);
        } else {
          this.commitDraft(g.markup);
        }
      }
      return;
    }
    this.setGesture(null);
    if (g.kind === 'link') {
      if (Math.hypot(pt[0] - g.start[0], pt[1] - g.start[1]) * this.viewer.zoomFor(this.page) < this.dragPx) this.options.onFollowLink(g.link);
      return;
    }
    if (g.kind === 'hyperlink') {
      this.options.onFollowHyperlink?.(g.markup);
      return;
    }
    if (g.kind === 'formField') {
      if (Math.hypot(pt[0] - g.start[0], pt[1] - g.start[1]) * this.viewer.zoomFor(this.page) < this.dragPx) this.options.onFormField?.(g.widget);
      return;
    }
    if (g.kind === 'textMark') {
      if (g.markup.points.length < 2) return;
      if (g.copyOnly || this.state.tool === 'selectText') {
        // The words stay highlighted; copying or marking them is the user's next step.
        if (g.markup.comment) {
          this.pickedText = g.markup;
          this.setState({ textSelection: { text: g.markup.comment, pageIndex: g.markup.pageIndex } });
        }
        return;
      }
      // Preferences › Markup › Copy Highlighted Text into Markup Comment (the words marked are kept otherwise).
      if (!settings.get().copyHighlightedText) g.markup.comment = undefined;
      this.store.checkpoint();
      this.store.add({ ...g.markup, createdAt: Date.now(), modifiedAt: Date.now() });
      this.options.onCreated?.(g.markup);
      if (g.markup.type === 'replaceText') this.options.onEditLabel?.(g.markup.id);
      return;
    }
    if (g.kind === 'box' || g.kind === 'lasso') {
      const page = g.kind === 'lasso' ? g.pageIndex : this.page;
      const inside = this.pageMarkups(page).filter((m) =>
        g.kind === 'box'
          ? (isCrossing(g) ? touchesRect(m, boundsOf([g.start, g.end])) : insideRect(m, boundsOf([g.start, g.end])))
          : g.path.length > 2 && (insidePolygon(m, g.path) || touchesPolygon(m, g.path)),
      );
      const ids = inside.map((m) => m.id);
      this.select(g.add ? [...this.state.selected, ...ids] : ids);
      return;
    }
    if (g.kind === 'draw') {
      const b = boundsOf(g.markup.points);
      if (POLYGON_REGION_TOOLS.has(this.state.tool) && Math.max(b.w, b.h) * this.viewer.zoomFor(this.page) < this.dragPx) {
        // A click, not a drag: the first corner of a polygon outline.
        const at = g.markup.points[0]!;
        this.setGesture({ kind: 'multi', markup: { ...this.newMarkup('polygon', g.markup.pageIndex, [at]), style: { ...CALIBRATE_STYLE, dash: 'dashed' } }, hover: at, down: at, calibrate: false });
      } else this.commitDraft(g.markup);
    } else if (g.kind === 'groupXform') {
      const store = this.store;
      const t = g.t;
      if (t.a !== 1 || t.b !== 0 || t.c !== 0 || t.d !== 1 || t.e !== 0 || t.f !== 0) {
        store.batch(() => {
          for (const id of g.ids) {
            const m = store.get(id);
            if (m && !this.frozen(m)) store.update(id, transformMarkup(m, t));
          }
        });
        // The box keeps the turn the drag gave it, until the members change some other way.
        const after = g.ids.map((id) => store.get(id)).filter((m): m is Markup => !!m);
        this.groupAngles.set(g.groupId, { angle: g.angle, sig: groupSig(after) });
      }
    } else if (g.kind === 'move') {
      if (g.dx || g.dy) {
        const store = this.store;
        if (g.copy && !store.readOnly) {
          // Ctrl-drag: the originals stay and copies land at the drop point, selected.
          const copies = this.copySelected().filter((m) => !this.frozen(m));
          if (copies.length) {
            const allOnOrigin = copies.every((m) => m.pageIndex === pageIndex);
            const to = allOnOrigin ? this.dropPage(pageIndex, copies.map((m) => ({ ...m, ...moved(m, g.dx, g.dy) }))) : null;
            if (to !== null) {
              const placed = copies.map((m) => ({ ...m, ...this.movedPatch(m, g.dx, g.dy, to) }));
              this.paste(placed, to, 'inPlace');
            } else {
              const b = boundsOf(copies.flatMap((m) => m.points));
              this.paste(copies, copies[0]!.pageIndex, [b.x + g.dx, b.y + g.dy]);
            }
          }
        } else {
          // Turned group boxes moved whole keep their turn.
          const turned = [...this.groupAngles].flatMap(([groupId, { angle }]) => {
            const ms = store.all().filter((m) => m.groupId === groupId);
            const whole = ms.every((m) => this.state.selected.has(m.id) && !this.frozen(m));
            return ms.length && whole && this.groupAngle(groupId, ms) === angle ? [{ groupId, angle, fromPage: ms[0]!.pageIndex, ids: ms.map((m) => m.id) }] : [];
          });
          // Markups dropped onto another page move into that page's space and pageIndex.
          // Grouped markups stay together on the page under their combined centre.
          const targets = new Map<string, number | null>();
          const moving = [...this.state.selected].map((id) => store.get(id)).filter((m): m is Markup => !!m && !this.frozen(m));
          const groups = new Map<string, Markup[]>();
          for (const m of moving) {
            if (m.pageIndex !== pageIndex) continue;
            const shifted = { ...m, ...moved(m, g.dx, g.dy) };
            if (m.groupId) {
              const list = groups.get(m.groupId) ?? [];
              list.push(shifted);
              groups.set(m.groupId, list);
            } else {
              targets.set(m.id, this.dropPage(m.pageIndex, [shifted]));
            }
          }
          for (const list of groups.values()) {
            const to = this.dropPage(pageIndex, list);
            for (const m of list) targets.set(m.id, to);
          }
          store.batch(() => {
            for (const m of moving) store.update(m.id, this.movedPatch(m, g.dx, g.dy, targets.get(m.id) ?? null));
          });
          for (const { groupId, angle, fromPage, ids } of turned) {
            const after = ids.map((id) => store.get(id)).filter((m): m is Markup => !!m);
            const nextPage = after[0]?.pageIndex;
            const turn = nextPage !== undefined && nextPage !== fromPage && this.viewer.isPlaced(fromPage) && this.viewer.isPlaced(nextPage)
              ? (() => { const t = this.pageAffine(fromPage, nextPage); return (Math.atan2(t.b, t.a) * 180) / Math.PI; })()
              : 0;
            this.groupAngles.set(groupId, { angle: angle + turn, sig: groupSig(after) });
          }
        }
      } else if (g.toggle) {
        const next = new Set(this.state.selected);
        for (const id of g.toggle) next.delete(id);
        this.select(next);
      } else if (g.drill) this.selectOnly([g.drill]);
    } else if (g.kind === 'calloutBox') {
      const m = this.store.get(g.id);
      if (m && (g.dx || g.dy)) {
        const landing = CALLOUT_LANDING_PX / this.viewer.zoomFor(m.pageIndex);
        this.store.update(g.id, { points: calloutBoxMoved(m, g.dx, g.dy, landing, this.cloudPlusPartner(m)) });
      }
    } else if (g.kind === 'handle') {
      const m = this.store.get(g.id);
      const from = m?.points[g.index];
      if (m && g.pick && from && Math.hypot(g.point[0] - from[0], g.point[1] - from[1]) * this.viewer.zoomFor(m.pageIndex) < 3) {
        this.pickCountItem(m.id, g.index, g.pick);
      } else if (m?.type === 'connector') {
        const next = this.connectorEndMoved(m, g.index, g.point);
        this.store.update(g.id, { points: next.points, connect: next.connect });
      } else if (m) {
        const landing = CALLOUT_LANDING_PX / this.viewer.zoomFor(m.pageIndex);
        const patch = handlePatch(m, g.index, g.point, landing, g.linkedIndices);
        const partner = m.type === 'cloud' || m.type === 'polygonCloud' ? this.cloudPlusPartner(m) : null;
        if (partner && !this.frozen(partner)) {
          this.store.batch(() => {
            this.store!.update(g.id, patch);
            this.store!.update(partner.id, { points: reattachCloudLeader(partner, { ...m, ...patch }, landing) });
          });
        } else this.store.update(g.id, patch);
      }
    } else if (g.kind === 'bend') {
      const m = this.store.get(g.id);
      if (m) this.store.update(g.id, withRingBulge(m, g.segment, g.bulge, g.hole));
    } else if (g.kind === 'curveHandle') {
      const m = this.store.get(g.id);
      if (m) this.store.update(g.id, withCurveHandle(m, g.segment, g.end, g.point, g.hole));
    } else if (g.kind === 'segment') {
      const m = this.store.get(g.id);
      if (m) this.setBends(m, moveSegment(g.route, g.mid, g.to, g.start));
    } else if (g.kind === 'rotate') {
      const m = this.store.get(g.id);
      if (m) {
        // A three-point arc is left unturned, its points turned instead.
        const patch = TURNED_BY_POINTS.has(m.type) ? turnedPoints(m, g.angle) : turnedTo(m, g.angle);
        const partner = m.type === 'cloud' || m.type === 'polygonCloud' ? this.cloudPlusPartner(m) : null;
        if (partner && !this.frozen(partner)) {
          const landing = CALLOUT_LANDING_PX / this.viewer.zoomFor(m.pageIndex);
          this.store.batch(() => {
            this.store!.update(g.id, patch);
            this.store!.update(partner.id, { points: reattachCloudLeader(partner, { ...m, ...patch }, landing) });
          });
        } else this.store.update(g.id, patch);
      }
    } else if (g.kind === 'label' || g.kind === 'labelRotate') {
      const m = this.store.get(g.id);
      if (m) this.store.update(g.id, { style: labelStyled(m, g) });
    } else if (g.kind === 'labelShift') {
      const m = this.store.get(g.id);
      if (m && (g.shift[0] !== g.from[0] || g.shift[1] !== g.from[1])) this.store.update(g.id, { style: labelShifted(m, g.segment, g.shift) });
    } else if (g.kind === 'tableLine') {
      const m = this.store.get(g.id);
      const table = m && moveTableLine(m, g.line, g.to);
      if (table) this.store.update(g.id, { table });
    }
    this.snapHit = null;
  }

  /** Double-click finishes a measurement, or edits the text box (or stamp's fields) under the pointer. */
  doubleClick(pt: PagePoint, pageIndex: number) {
    this.page = pageIndex;
    if (this.gesture?.kind === 'multi') {
      // The first click of the double-click already placed this point; the second must not leave a twin.
      const g = this.gesture;
      const pts = g.markup.points;
      const zoom = this.viewer.zoomFor(g.markup.pageIndex);
      const last = pts.at(-1);
      const prev = pts.at(-2);
      if (last && prev && Math.hypot(last[0] - prev[0], last[1] - prev[1]) * zoom <= 4) g.markup.points = pts.slice(0, -1);
      this.finish();
      return;
    }
    const dimension = this.dimensionAt(toPoint(pt), pageIndex);
    if (dimension) {
      this.hintDimension(null);
      this.options.onEditDimension?.(dimension.m.id, dimension.dim.key);
      return;
    }
    const onPage = this.state.tool === 'select' ? this.hitAt(toPoint(pt)) : undefined;
    const over = this.state.tool === 'select' && !onPage ? this.overhangMarkupAt(pt, pageIndex) : null;
    const hit = onPage ?? over?.markup;
    // Ctrl+double-click on a selected elbow connector (away from its text) adds a bend there; a plain one edits its text.
    if (hit && lastModifiers.ctrlKey && this.state.selected.has(hit.id) && this.reroutable(hit)) {
      const p = toPoint(over ? over.pt : pt);
      const label = connectorLabel(hit);
      const onLabel = label && Math.abs(p[0] - label.at[0]) <= label.size * Math.max(2, label.text.length * 0.35) && Math.abs(p[1] - label.at[1]) <= label.size;
      const bends = onLabel ? null : addBend(hit.points, p, this.hitPx / this.viewer.zoomFor(hit.pageIndex));
      if (bends) {
        this.store?.checkpoint();
        this.setBends(hit, bends);
        return;
      }
    }
    if (hit && isTextType(hit.type) && !this.frozen(hit)) this.options.onEditText(hit.id);
    else if (hit?.type === 'note' || hit?.type === 'flag') this.options.onEditComment?.(hit.id);
    else if (hit?.type === 'attachment') this.options.onOpenAttachment?.(hit);
    else if ((hit?.type === 'dimension' || hit?.type === 'replaceText' || hit?.type === 'connector') && !this.frozen(hit)) this.options.onEditLabel?.(hit.id);
    else if (hit?.type === 'hyperlink' && !this.frozen(hit)) this.options.onEditHyperlink?.(hit.id);
    else if (hit?.type === 'stamp' && hit.stamp?.form && !this.frozen(hit)) this.options.onEditStamp?.(hit.id);
    else if (hit?.type === 'table' && !this.frozen(hit)) {
      const cell = tableCellAt(hit, toPoint(pt));
      if (cell) {
        this.setState({ selected: new Set([hit.id]), tableCells: { id: hit.id, anchor: cell, focus: cell } });
        this.options.onEditTableCell?.(hit.id, cell.row, cell.col);
      }
    } else if (hit && (canResizeLength(hit) || canResizeAngle(hit)) && !this.frozen(hit)) {
      const p = toPoint(pt);
      const tol = this.hitPx / this.viewer.zoomFor(pageIndex) / 2;
      const seg = this.store ? segmentLabelHit(this.onScreen(hit), p, this.store.scaleOf(hit), tol) : -1;
      const canSeg = seg >= 0 && canResizeSegment(hit, seg);
      this.options.onEditMeasure?.(hit.id, canSeg ? seg : undefined);
    }
  }

  /**
   * Places a table drawn with the Table tool once its size is chosen. A click (no drag) gives each
   * cell a comfortable on-screen size; a dragged box is divided into equal cells.
   */
  addTable(draft: TableDraft, rows: number, cols: number): Markup | null {
    const store = this.store;
    if (!store || store.readOnly) return null;
    const table = newTable(rows, cols);
    const m: Markup = { ...draft.markup, table };
    if (draft.tiny) {
      const a = m.points[0]!;
      m.points = [a, [a[0] + (table.cols.length * TABLE_CELL_PX.w) / draft.zoom, a[1] + (table.rows.length * TABLE_CELL_PX.h) / draft.zoom]];
    }
    store.add(m);
    this.options.onCreated?.(m);
    this.setState({ tool: 'select', selected: new Set([m.id]) });
    return m;
  }

  /** Pan and Select Text act as Select over a markup, so one can always be picked up. */
  private selectsHere(pageIndex: number, pt: PagePoint): boolean {
    const { tool } = this.state;
    if (tool !== 'pan' && tool !== 'selectText') return false;
    const prev = this.page;
    this.page = pageIndex;
    const hit = !!this.hitAt(toPoint(pt)) || !!this.overhangMarkupAt(pt, pageIndex);
    this.page = prev;
    return hit;
  }

  hitsMarkup(pt: PagePoint, pageIndex: number): boolean {
    return this.selectsHere(pageIndex, pt);
  }

  hover(pt: PagePoint | null, pageIndex: number): string | null {
    this.page = pageIndex;
    this.lastPointer = pt ? { pageIndex, at: toPoint(pt) } : null;
    const tool = pt && this.selectsHere(pageIndex, pt) ? 'select' : this.state.tool;
    if (!pt) {
      this.hintDimension(null);
      this.hidePopup();
      this.snapHit = null;
      this.ghost = null;
      this.pickIds = [];
      this.connectHover = null;
      if (this.gesture?.kind === 'multi') this.gesture.hover = null;
      if (this.gesture?.kind === 'calloutLeader') this.gesture.tip = null;
      this.viewer.invalidate();
      return null;
    }
    const pickbox = settings.get().pickboxCursor;
    const snapCursor = pickbox ? PICKBOX_CURSOR : 'crosshair';
    if (this.gesture?.kind === 'calloutLeader') {
      const m = this.store?.get(this.gesture.id);
      if (m && pageIndex === m.pageIndex) this.gesture.tip = this.resolve(pt, lastModifiers, null, this.gesture.id);
      this.viewer.invalidate();
      return snapCursor;
    }
    if (this.gesture?.kind === 'calloutPlace') {
      if (pageIndex === this.gesture.markup.pageIndex) {
        this.positionCalloutPlace(this.gesture, pt, pageIndex);
        this.viewer.invalidate();
      }
      return 'crosshair';
    }
    const geo = this.geoOverlay;
    if (geo && geo.mode !== 'none' && this.geoLayer(pageIndex)) {
      if (geo.mode === 'move') return this.gesture?.kind === 'geoMove' ? 'grabbing' : 'move';
      if (geo.mode === 'pickPage') {
        this.resolve(pt, lastModifiers, null);
        this.viewer.invalidate();
        return snapCursor;
      }
      return 'crosshair';
    }
    this.updatePickTargets(pageIndex, toPoint(pt));
    if (this.linkPick) return this.pickIds.length ? 'copy' : 'grab';
    // A markup hanging over onto this page can be grabbed or selected here.
    const over = tool === 'select' && !this.gesture ? this.overhangTarget(pt, pageIndex) : null;
    if (over) return over.selected ? 'move' : 'pointer';
    if (tool === 'stitchMove') return this.viewer.isStitched ? 'move' : 'not-allowed';
    if ((tool === 'select' || tool === 'matchLine') && this.gesture?.kind !== 'multi' && this.guideEndAt(toPoint(pt), pageIndex)) return 'grab';
    if (tool === 'painter') return this.hitAt(toPoint(pt)) ? 'copy' : 'not-allowed';
    if (isCadTool(tool) && this.cad) {
      if (this.cad.pageIndex !== pageIndex && this.cad.picks.length) return 'not-allowed';
      this.cad.pageIndex = pageIndex;
      this.cad.shift = lastModifiers.shiftKey;
      this.cad.hover = this.cadPoint(tool, pt, lastModifiers);
      this.viewer.invalidate();
      return this.pickIds.length ? 'pointer' : this.cadSnaps(tool) ? snapCursor : 'crosshair';
    }
    if (tool === 'offset' && !this.state.painterSource) {
      const hit = this.hitAt(toPoint(pt));
      return hit && canOffset(hit) ? 'pointer' : 'default';
    }
    if (tool === 'eraser' || tool === 'offset') {
      this.ghost = { pageIndex, at: toPoint(pt) };
      this.viewer.invalidate();
      return tool === 'eraser' ? 'none' : 'crosshair';
    }
    if (tool === 'pickLine') {
      const hit = this.updateVectorPickHover(pageIndex, toPoint(pt));
      return hit ? 'pointer' : 'crosshair';
    }
    if (tool === 'calibrateElevation' && !this.gesture && this.state.elevationCalibrateMode === 'pick') {
      const hit = this.updateVectorPickHover(pageIndex, toPoint(pt), true);
      this.snapHit = null;
      return hit ? 'pointer' : 'crosshair';
    }
    if (tool === 'editText') return 'text';
    if (tool === 'highlighter') return !lastModifiers.ctrlKey && this.overText(pageIndex, toPoint(pt)) ? 'text' : 'crosshair';
    if (tool === 'selectText') return 'text';
    if (isMarkupTool(tool) && TYPE_INFO[tool].draw === 'text') {
      const words = this.wordsFor(pageIndex);
      return words && wordAt(words, toPoint(pt), TEXT_REACH_PX / this.viewer.zoomFor(pageIndex)) >= 0 ? 'text' : 'default';
    }
    if (tool === 'lasso') return 'crosshair';
    if (tool === 'select') {
      const p = toPoint(pt);
      const over = this.gesture ? null : this.dimensionAt(p, pageIndex);
      this.hintDimension(over?.dim.key ?? null);
      if (over) return 'text';
      const hit = this.hitAt(p);
      const widget = hit ? undefined : this.formAt(p);
      if (widget) return widget.readOnly ? 'not-allowed' : 'pointer';
      const link = hit ? null : this.linkAt(p);
      const hyper = hit?.link && !this.state.selected.has(hit.id) ? hit : null;
      this.hoverPopup(hit && !this.gesture && hit.comment?.trim() ? hit.id : null);
      const hovered = link?.id ?? hyper?.id ?? null;
      if (this.snapHit || hovered !== this.hoveredLink) {
        this.snapHit = null;
        this.hoveredLink = hovered;
        this.viewer.invalidate();
      }
      if (hit?.type === 'table' && this.state.selected.size === 1 && this.state.selected.has(hit.id) && !this.frozen(hit) && !this.store?.readOnly) {
        const line = this.gesture?.kind === 'tableLine' ? this.gesture.line : tableLineAt(hit, p, this.hitPx / this.viewer.zoomFor(pageIndex));
        if (line) return line.axis === 'col' ? 'col-resize' : 'row-resize';
        return 'cell';
      }
      // A markup shows the pick cursor; an already selected one shows move, as a drag will move it.
      const idle = this.state.tool === 'select' && pickbox ? PICKBOX_CURSOR : 'default';
      return link || hyper ? 'pointer' : hit ? (this.state.selected.has(hit.id) ? 'move' : 'pointer') : idle;
    }
    if (this.state.preset?.template) {
      this.ghost = { pageIndex, at: toPoint(pt) };
      this.viewer.invalidate();
      return 'copy';
    }
    if (tool === 'connector') {
      // The shape under the pointer shows where a connector can glue to it.
      this.connectHover = { pageIndex, at: toPoint(pt) };
      this.viewer.invalidate();
      return snapCursor;
    }
    // Preview the snap target before the first click, and rubber-band between clicks.
    const g = this.gesture;
    const mods = lastModifiers;
    const anchor = this.sketchAnchor;
    let snaps = false;
    if (g?.kind === 'multi') { if (!g.curve?.active) { g.hover = this.resolve(pt, mods, g.markup.points.at(-1)!); snaps = true; } }
    else if (g?.kind === 'scaleRef') {
      if (g.stage !== 'ask' && g.pageIndex === pageIndex) { g.hover = this.resolve(pt, mods, (g.stage === 'ref' ? g.ref[0] : g.target[0]) ?? null); snaps = true; }
    } else if (tool === 'scaleLength') {
      // Before the first point: pointing at a markup picks it when nothing is selected.
      if (!this.scaleTargets(pageIndex).length) {
        this.snapHit = null;
        this.viewer.invalidate();
        return this.hitAt(toPoint(pt)) ? 'pointer' : 'crosshair';
      }
      this.resolve(pt, mods, null);
      snaps = true;
    } else if (anchor && anchor.pageIndex === pageIndex) { anchor.hover = this.resolve(pt, mods, anchor.at); snaps = true; }
    else if (tool === 'calibrate' || tool === 'calibrateElevation' || tool === 'matchLine' || tool === 'cutout' || tool === 'stitchPolygon' || tool === 'portalPolygon' || tool === 'snapshot' || tool === 'callout' || (isMarkupTool(tool) && snapsWhileDrawing(tool))) {
      const resolved = this.resolve(pt, mods, null);
      if (tool === 'elevation') this.elevationHover = { pageIndex, at: resolved };
      snaps = true;
    }
    this.viewer.invalidate();
    return snaps ? snapCursor : 'crosshair';
  }

  // --- helpers ---------------------------------------------------------------------------

  private formWidgets: FormWidgetHit[] = [];

  /** The document's form fields, for clicking to fill in (drawn as light boxes). */
  setFormWidgets(widgets: FormWidgetHit[]) {
    this.formWidgets = widgets;
    this.viewer.invalidate();
  }

  private formAt([x, y]: Point): FormWidgetHit | undefined {
    return this.formWidgets.find((w) => w.pageIndex === this.page && x >= w.rect.x && x <= w.rect.x + w.rect.w && y >= w.rect.y && y <= w.rect.y + w.rect.h);
  }

  /** Form fields as light boxes, so they can be found on the page. */
  private drawFormWidgets(ctx: CanvasRenderingContext2D, pageIndex: number) {
    const list = this.formWidgets.filter((w) => w.pageIndex === pageIndex);
    if (!list.length) return;
    // Fillable fields in Preferences › Forms › Highlight Colour and Opacity; read-only ones faintly grey.
    const { formHighlightColour, formHighlightOpacity } = settings.get();
    ctx.save();
    for (const w of list) {
      ctx.fillStyle = w.readOnly ? 'rgba(100, 116, 139, 0.08)' : formHighlightColour;
      ctx.globalAlpha = w.readOnly ? 1 : formHighlightOpacity / 100;
      ctx.fillRect(w.rect.x, w.rect.y, w.rect.w, w.rect.h);
    }
    ctx.restore();
  }

  private pageLinks(pageIndex: number): StoredLink[] {
    return this.store ? this.store.allLinks().filter((l) => l.pageIndex === pageIndex && l.status !== 'rejected') : [];
  }

  private linkAt([x, y]: Point): StoredLink | undefined {
    return this.pageLinks(this.page).find((l) => x >= l.rect.x && x <= l.rect.x + l.rect.w && y >= l.rect.y && y <= l.rect.y + l.rect.h);
  }

  /** A dashed amber box round each markup whose position was carried from an earlier revision and not confirmed. */
  private drawSuggested(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    // Only a server document carries positions between revisions.
    const ids = (this.store as { suggestedPlacements?: () => ReadonlySet<string> } | null)?.suggestedPlacements?.();
    if (!ids?.size) return;
    const px = 1 / zoom;
    ctx.save();
    ctx.strokeStyle = '#d97706';
    ctx.lineWidth = 2 * px;
    ctx.setLineDash([6 * px, 4 * px]);
    for (const m of this.pageMarkups(pageIndex)) {
      if (!ids.has(m.id)) continue;
      const b = boundsOf(m.points);
      ctx.strokeRect(b.x - 6 * px, b.y - 6 * px, b.w + 12 * px, b.h + 12 * px);
    }
    ctx.restore();
  }

  /** Link areas as light boxes (dashed when awaiting review), plus the post-navigation flash. */
  private drawLinks(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const px = 1 / zoom;
    ctx.save();
    // Hyperlink markups drawn without a border still show where they are while links are shown.
    for (const m of this.pageMarkups(pageIndex)) {
      if (m.type !== 'hyperlink' || (!this.state.showLinks && m.id !== this.hoveredLink)) continue;
      const b = boundsOf(m.points);
      ctx.fillStyle = m.id === this.hoveredLink ? 'rgba(37, 99, 235, 0.25)' : 'rgba(37, 99, 235, 0.08)';
      ctx.fillRect(b.x, b.y, b.w, b.h);
    }
    if (this.state.showLinks) {
      for (const l of this.pageLinks(pageIndex)) {
        const hovered = l.id === this.hoveredLink;
        ctx.fillStyle = hovered ? 'rgba(37, 99, 235, 0.25)' : 'rgba(37, 99, 235, 0.08)';
        ctx.fillRect(l.rect.x, l.rect.y, l.rect.w, l.rect.h);
        ctx.strokeStyle = l.status === 'review' ? '#d97706' : '#2563eb';
        ctx.lineWidth = (hovered ? 2 : 1) * px;
        ctx.setLineDash(l.status === 'review' ? [4 * px, 3 * px] : []);
        ctx.strokeRect(l.rect.x, l.rect.y, l.rect.w, l.rect.h);
      }
    }
    this.highlights.forEach((h, i) => {
      if (h.pageIndex !== pageIndex) return;
      ctx.setLineDash([]);
      ctx.fillStyle = i === this.activeHighlight ? 'rgba(249, 115, 22, 0.45)' : 'rgba(250, 204, 21, 0.4)';
      for (const r of h.rects) ctx.fillRect(r.x, r.y, r.w, r.h);
    });
    const f = this.flashing;
    if (f && f.pageIndex === pageIndex) {
      const left = f.until - performance.now();
      if (left > 0) {
        ctx.setLineDash([]);
        ctx.strokeStyle = `rgba(234, 88, 12, ${Math.min(1, left / 600)})`;
        ctx.lineWidth = 3 * px;
        ctx.strokeRect(f.rect.x, f.rect.y, f.rect.w, f.rect.h);
        this.viewer.invalidate();
      } else {
        this.flashing = null;
      }
    }
    ctx.restore();
  }

  private newMarkup(type: MarkupType, pageIndex: number, points: Point[]): Markup {
    const zoom = this.viewer.zoomFor(this.page);
    const preset = this.state.preset?.type === type || (type === 'textHighlight' && this.state.preset?.type === 'highlighter') ? this.state.preset : null;
    const style = type === 'textHighlight' ? { ...this.state.styles.textHighlight } : { ...(preset?.style ?? this.state.styles[type]) };
    const toolDef = !preset ? this.state.defaults[defaultTypeFor(type)] : undefined;
    // Size decorations for the current zoom so they look consistent on screen when drawn
    // (measurements keep one size on the page instead).
    // Sizes the user set explicitly in the tool's defaults are kept as they are.
    if (preset?.stamp) style.stroke = stampColor(preset.stamp);
    if (type === 'cloud' || type === 'polygonCloud') style.arcRadius ??= CLOUD_ARC_PX / zoom;
    if (type === 'legend' || type === 'table') style.fontSize ??= Math.max(2, Math.round(LABEL_PX / zoom));
    if (type === 'space') style.fontSize ??= Math.max(2, Math.round((LABEL_PX * 1.4) / zoom));
    if (isMeasureKind(type)) {
      // Count markers have no arrows or label and stay sized for the screen.
      style.arcRadius ??= type === 'count' ? MARKER_PX / zoom : MEASURE_MARKER_PT;
      style.fontSize ??= MEASURE_TEXT_PT;
    }
    const now = Date.now();
    const fields = this.options.defaultFields?.();
    const drawnDefaults = isMeasureKind(type) && type !== 'manual' && !preset?.template ? this.options.measureDefaults?.() : undefined;
    const baseScale = this.store ? (points[0] ? this.store.scaleAt(pageIndex, points[0]) : this.store.scaleFor(pageIndex)) : undefined;
    const measureScale =
      isMeasureKind(type) && type !== 'count' && type !== 'angle' && type !== 'manual' && !preset?.template
        ? (this.options.measureScale?.(pageIndex, points[0]) ?? (toolDef?.measureUnit && baseScale ? applyMeasureOverride(baseScale, toolDef.measureUnit) : undefined))
        : undefined;
    const typed = type === 'manual' ? this.options.manualQuantity?.() : null;
    const toolAsmId =
      toolDef?.assemblyId &&
      isMeasureKind(type) &&
      type !== 'angle' &&
      type !== 'manual' &&
      this.store &&
      hasFacet(this.store, 'takeoff') &&
      (this.store as Partial<TakeoffFacet>).assemblies?.().some((a) => a.id === toolDef.assemblyId)
        ? toolDef.assemblyId
        : undefined;
    const markup: Markup = {
      id: crypto.randomUUID(),
      type,
      pageIndex,
      points,
      style,
      status: 'none',
      author: this.options.author(),
      createdAt: now,
      modifiedAt: now,
      ...(preset?.subject ? { subject: preset.subject } : drawnDefaults?.subject ? { subject: drawnDefaults.subject } : preset?.stamp ? { subject: preset.stamp.name } : toolDef?.subject ? { subject: toolDef.subject } : {}),
      ...(drawnDefaults?.label ? { text: drawnDefaults.label } : {}),
      ...(measureScale ? { measureScale } : {}),
      ...(typed ? { manual: typed.manual, subject: typed.subject || 'Manual', ...(typed.assemblyId ? { assemblyId: typed.assemblyId } : {}) } : {}),
      ...(toolAsmId ? { assemblyId: toolAsmId, ...(toolDef?.assemblyInputs ? { assemblyInputs: { ...toolDef.assemblyInputs } } : {}) } : {}),
      ...(drawnDefaults?.assemblyId && type !== 'angle' ? { assemblyId: drawnDefaults.assemblyId, ...(drawnDefaults.assemblyInputs ? { assemblyInputs: { ...drawnDefaults.assemblyInputs } } : {}) } : {}),
      // A takeoff template's assembly wins over the panel's defaults (its depth goes through toolFieldsFor).
      ...(preset?.assemblyId && isMeasureKind(type) && type !== 'angle' ? { assemblyId: preset.assemblyId, ...(preset.assemblyInputs ? { assemblyInputs: { ...preset.assemblyInputs } } : {}) } : {}),
      ...(preset?.comment && !isTextType(type) && !isMeasureKind(type) ? { comment: preset.comment } : {}),
      ...(preset?.image ? { image: preset.image } : {}),
      ...(preset?.attachment ? { attachment: preset.attachment } : {}),
      ...(preset?.signature ? { signature: preset.signature } : {}),
      ...(preset?.stamp ? { stamp: resolveStamp(preset.stamp, { user: this.options.author(), now: new Date(now), number: nextStampNumber(preset.stamp, this.store?.all() ?? []), ...(this.options.stampValues?.(pageIndex) ?? { file: '', page: String(pageIndex + 1) }) }) } : {}),
      ...(fields && Object.keys(fields).length ? { fields } : {}),
      ...(type === 'flowShape' ? { flowShape: this.state.flowShape } : {}),
      ...(type === 'connector' ? { connect: { route: this.state.connectorRoute } } : {}),
    };
    if (drawnDefaults?.assemblyId && type !== 'angle' && !drawnDefaults.assemblyInputs && !preset?.assemblyId) delete markup.assemblyInputs;
    if (preset?.assemblyId && !preset.assemblyInputs) delete markup.assemblyInputs;
    Object.assign(markup, this.toolFieldsFor(markup, preset));
    // A Cloud+ tool is armed as its cloud; its callout takes the number.
    const sequence = preset?.sequence ?? (type === 'callout' && this.state.tool === 'cloudPlus' ? this.state.preset?.sequence : undefined);
    return sequence && this.store ? numberTemplate([markup], sequence, this.store.all())[0]! : markup;
  }

  /** The Subject, Label, Layer, slope and depth the active tool gives a markup it places: the active layer, the armed preset's (or saved tool defaults), then the ribbon's edits. */
  private toolFieldsFor(m: Pick<Markup, 'type' | 'text' | 'label'>, preset: Pick<ToolPreset, 'label' | 'layer' | 'slope' | 'depth'> | null | undefined): Partial<Markup> {
    const toolDef = !preset ? this.state.defaults[defaultTypeFor(m.type)] : undefined;
    const layer = this.state.activeLayer ?? preset?.layer ?? toolDef?.layer;
    const label = preset?.label ?? (!markupLabel(m) ? toolDef?.label : undefined);
    return toolFieldsPatch(m, {
      ...(label ? { label } : {}),
      ...(layer ? { layer } : {}),
      ...(preset?.slope ? { slope: preset.slope } : {}),
      ...(preset?.depth ? { depth: preset.depth } : {}),
      ...(this.state.toolFields ?? {}),
    });
  }

  /**
   * The corners of the rectangle a press-and-drag has made from the gesture's first point, or null
   * when the tool draws no rectangles or the pointer has not moved past the drag threshold (a click
   * goes on point by point). Both corners snap; Shift makes it square in real-world units.
   */
  private dragRectCorners(g: Extract<Gesture, { kind: 'multi' }>, pt: PagePoint, e: Modifiers): Point[] | null {
    const tool = this.state.tool;
    if (g.calibrate || g.markup.points.length !== 1 || !(tool === 'area' || tool === 'volume' || tool === 'perimeter' || tool === 'cutout' || tool === 'cloudPlus')) return null;
    const a = g.markup.points[0]!;
    // Shift squares the rectangle here rather than constraining the angle.
    let b = this.resolve(pt, { shiftKey: false, altKey: e.altKey, ctrlKey: e.ctrlKey }, a);
    const zoom = this.viewer.zoomFor(g.markup.pageIndex);
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    if (Math.hypot(dx, dy) * zoom <= this.dragPx) return null;
    if (e.shiftKey && this.store) {
      // Equal real-world sides, which differ on the page when the page has a separate vertical scale.
      const scale = this.store.scaleAt(g.markup.pageIndex, a);
      const mx = scale.metersPerPoint;
      const my = scale.yMetersPerPoint ?? mx;
      const side = Math.max(Math.abs(dx) * mx, Math.abs(dy) * my);
      dx = (dx < 0 ? -1 : 1) * (side / mx);
      dy = (dy < 0 ? -1 : 1) * (side / my);
      b = [a[0] + dx, a[1] + dy];
    }
    // A sliver has no area; leave that to point-by-point drawing.
    if (Math.min(Math.abs(dx), Math.abs(dy)) * zoom < 1) return null;
    return [a, [b[0], a[1]], b, [a[0], b[1]]];
  }

  private completeIfFixed() {
    const g = this.gesture;
    if (g?.kind !== 'multi' || g.resume) return;
    const needed = g.calibrate ? 2 : clickSpec(g.markup.type)?.fixed;
    if (needed && g.markup.points.length >= needed) this.finish();
  }

  /**
   * Final position for a pointer location: Shift constrains to 45° steps from `anchor`; otherwise
   * the point snaps to nearby drawing geometry and markup vertices (hold Alt to bypass snapping).
   */
  /** The selected markups Scale to Length works on, on a page. */
  private scaleTargets(pageIndex: number): Markup[] {
    return this.editable().filter((m) => m.pageIndex === pageIndex && !this.frozen(m));
  }

  /** A Scale to Length click: picks the markup, then the reference points, then the new length's points. */
  private scaleClick(pt: PagePoint, e: Modifiers, pageIndex: number) {
    const g = this.gesture;
    if (g?.kind !== 'scaleRef') {
      const targets = this.scaleTargets(pageIndex);
      if (!targets.length) {
        // Nothing selected: the click picks what to scale.
        const hit = this.hitAt(toPoint(pt));
        if (hit && !this.frozen(hit)) this.setState({ selected: new Set(hit.groupId ? this.pageMarkups(pageIndex).filter((m) => m.groupId === hit.groupId).map((m) => m.id) : [hit.id]) });
        return;
      }
      const p = this.resolve(pt, e, null);
      this.setGesture({ kind: 'scaleRef', ids: targets.map((m) => m.id), pageIndex, ref: [p], target: [], stage: 'ref', hover: p });
      return;
    }
    if (g.pageIndex !== pageIndex || g.stage === 'ask') return;
    const from = (g.stage === 'ref' ? g.ref[0] : g.target[0]) ?? null;
    const p = this.resolve(pt, e, from);
    const zoom = this.viewer.zoomFor(pageIndex);
    // The two points of a length must be apart.
    if (from && Math.hypot(p[0] - from[0], p[1] - from[1]) * zoom < 2) return;
    this.clearTracking();
    if (g.stage === 'ref') {
      g.ref.push(p);
      g.stage = 'ask';
      g.hover = null;
      this.viewer.invalidate();
      this.options.onScaleToLength?.(pageIndex, [g.ref[0]!, g.ref[1]!]);
      return;
    }
    g.target.push(p);
    if (g.target.length === 2) this.scaleSelectionBy(scaleFactor(g)!);
    else this.viewer.invalidate();
  }

  /** Scale to Length: grows the markups by `factor` about the first reference point, as one undo step. */
  scaleSelectionBy(factor: number) {
    const g = this.gesture;
    if (g?.kind !== 'scaleRef' || !this.store || !Number.isFinite(factor) || factor <= 0) return;
    const store = this.store;
    const base = g.ref[0]!;
    store.checkpoint();
    store.batch(() => {
      for (const id of g.ids) {
        const m = store.get(id);
        if (m && !this.frozen(m)) store.update(id, scaledAbout(m, base, factor));
      }
    });
    this.setGesture(null);
    this.setState({ tool: 'select', selected: new Set(g.ids) });
  }

  /** Scale to Length: the new length is to be picked as two points on the page rather than typed. */
  pickScaleTarget() {
    const g = this.gesture;
    if (g?.kind !== 'scaleRef' || g.stage !== 'ask') return;
    g.stage = 'target';
    this.viewer.invalidate();
  }

  private resolve(pt: PagePoint, mods: Modifiers, anchor: Point | null, excludeId?: SnapExclude): Point {
    const p = toPoint(pt);
    this.snapHit = null;
    this.snapIsGrid = false;
    this.tracked = null;
    if (mods.shiftKey && anchor) return constrain('line', anchor, p);
    const prefs = settings.get();
    const tracks = prefs.objectSnapTracking || prefs.polarTracking || prefs.snapExtension || prefs.snapParallel;
    if (mods.altKey || (!this.state.snap && !prefs.snapToGrid && !prefs.snapToMarkup && !tracks)) {
      this.rest(null);
      return p;
    }
    // Perpendicular, tangent, polar and parallel are taken from the point the shape is drawn from.
    const from = anchor ?? this.drawnFrom();
    // In a stitched view the pointer can be over a neighbouring sheet: snap to that sheet's
    // geometry, then map the result back into the gesture's page.
    const under = this.viewer.pageUnder(this.page, p) ?? this.page;
    const hit = this.snapOnPage(under, this.viewer.mapPoint(this.page, under, p), excludeId, from && this.viewer.mapPoint(this.page, under, from));
    if (hit) {
      const back = this.viewer.mapPoint(under, this.page, hit.point);
      this.snapHit = { ...hit, point: [back[0], back[1]] };
      this.snapPage = this.page;
      this.rest(this.snapHit);
      return [back[0], back[1]];
    }
    this.rest(null);
    const tracked = tracks ? this.trackAt(p, from, excludeId) : null;
    if (tracked) {
      this.tracked = tracked;
      this.snapPage = this.page;
      return tracked.point;
    }
    if (!prefs.snapToGrid) return p;
    // No drawing geometry nearby: the nearest grid point.
    const g = gridSpacingPoints(prefs);
    const q: Point = [Math.round(p[0] / g) * g, Math.round(p[1] / g) * g];
    this.snapHit = { point: q, kind: 'endpoint' };
    this.snapIsGrid = true;
    this.snapPage = this.page;
    return q;
  }

  /**
   * Moving markups: the grip (their snap point nearest where the drag began) lands on the drawing,
   * other markups or the grid the way a point being drawn does, and the move follows it. A copy may
   * snap to the markups it was copied from; a move leaves them out, as they are what is moving.
   */
  private snapMove(g: Extract<Gesture, { kind: 'move' }>, mods: Modifiers) {
    // What is moving and the grip are worked out once, on the first dragged move, and kept on the gesture.
    if (!g.moving) {
      const moving = new Set<string>();
      const grips: Point[] = [];
      for (const id of this.state.selected) {
        const m = this.store?.get(id);
        if (!m || this.frozen(m)) continue;
        moving.add(id);
        if (m.pageIndex === this.page) for (const q of markupSnapPoints(m)) grips.push(q.point);
      }
      g.moving = moving;
      g.grip = nearestPoint(grips, g.start);
    }
    const grip = g.grip;
    if (!grip) return;
    const rawDx = g.dx;
    const rawDy = g.dy;
    const at = this.resolve([grip[0] + rawDx, grip[1] + rawDy], mods, grip, g.copy ? undefined : g.moving);
    g.dx = at[0] - grip[0];
    g.dy = at[1] - grip[1];
    // A copy snapping to its own grip on the original would land exactly on it and create nothing:
    // for that frame the copy keeps the pointer's offset and shows no snap.
    if (g.copy && g.dx === 0 && g.dy === 0 && (rawDx !== 0 || rawDy !== 0)) {
      g.dx = rawDx;
      g.dy = rawDy;
      this.snapHit = null;
      this.tracked = null;
    }
  }

  /** The point the shape being drawn starts from (its last point), if any. */
  private drawnFrom(): Point | null {
    const g = this.gesture;
    if (g?.kind === 'multi') return g.markup.points.at(-1) ?? null;
    if (g?.kind === 'draw' && TYPE_INFO[g.markup.type].draw === 'drag') return g.markup.points[0] ?? null;
    return this.sketchAnchor?.pageIndex === this.page ? this.sketchAnchor.at : null;
  }

  /** Lets go of the points and directions tracking had picked up. */
  private clearTracking() {
    if (this.dwell) clearTimeout(this.dwell.timer);
    this.dwell = null;
    this.tracked = null;
    if (this.tracking.points.length || this.tracking.parallels.length) this.viewer.invalidate();
    this.tracking = { page: -1, points: [], parallels: [] };
  }

  /**
   * The pointer is resting on `hit` (or on nothing): after a moment there, the point is picked up
   * for tracking (or put down again if it already was), as AutoCAD does. Resting on a line picks
   * up its direction for parallel tracking.
   */
  private rest(hit: Snap | null) {
    const prefs = settings.get();
    const point = !!hit && hit.kind !== 'nearest' && (prefs.objectSnapTracking || (prefs.snapExtension && !!hit.dir));
    const parallel = hit?.kind === 'nearest' && !!hit.dir && prefs.snapParallel;
    const key = hit && (point || parallel) ? `${this.page}:${hit.kind}:${hit.point[0].toFixed(2)},${hit.point[1].toFixed(2)}` : null;
    if (key === (this.dwell?.key ?? null)) return;
    if (this.dwell) clearTimeout(this.dwell.timer);
    this.dwell = null;
    if (!key || !hit) return;
    const page = this.page;
    const timer = setTimeout(() => {
      this.dwell = null;
      if (this.tracking.page !== page) this.tracking = { page, points: [], parallels: [] };
      const t = this.tracking;
      const at: Point = [hit.point[0], hit.point[1]];
      const dir = hit.dir;
      if (parallel && dir) {
        // A line already picked up is put down; at most two directions are kept.
        const same = t.parallels.findIndex((q) => Math.abs(q.dir[0] * dir[1] - q.dir[1] * dir[0]) < 1e-6);
        if (same >= 0) t.parallels.splice(same, 1);
        else t.parallels = [...t.parallels, { at, dir }].slice(-2);
      } else {
        const same = t.points.findIndex((q) => Math.hypot(q.point[0] - at[0], q.point[1] - at[1]) < 1e-6);
        if (same >= 0) t.points.splice(same, 1);
        // AutoCAD keeps the last seven.
        else t.points = [...t.points, { point: at, ...(dir ? { extensions: [dir] } : {}) }].slice(-7);
      }
      this.viewer.invalidate();
    }, ACQUIRE_MS);
    this.dwell = { key, timer };
  }

  /** Where tracking lines the pointer up, from the picked-up points and the point drawn from. */
  private trackAt(p: Point, from: Point | null, excludeId?: SnapExclude): Tracked | null {
    const prefs = settings.get();
    const t = this.tracking.page === this.page ? this.tracking : { points: [], parallels: [] };
    const radius = snapPx() / this.viewer.zoomFor(this.page);
    const index = this.state.snap ? this.snapIndexFor(this.page) : null;
    // Paths stop where they cross the drawing's lines or the markups' outlines.
    const pictures = this.state.snap ? this.pictureIndexesFor(this.page, excludeId) : [];
    const lines = [...(index?.linesNear(p, radius, prefs.snapCurves) ?? []), ...pictures.flatMap((pic) => pic.linesNear(p, radius, prefs.snapCurves)), ...(prefs.snapToMarkup ? this.outlines(this.page, excludeId) : [])];
    return track(
      p,
      radius,
      {
        acquired: t.points,
        from,
        objectTracking: prefs.objectSnapTracking,
        polarStep: prefs.polarTracking ? prefs.polarAngle : null,
        polarForObjects: prefs.polarForObjects,
        extensions: prefs.snapExtension,
        parallels: prefs.snapParallel ? t.parallels.map((q) => q.dir) : [],
      },
      lines,
    );
  }

  /** Other markups' outlines on a page as flat snap lines (turned with any rotation). */
  private outlines(pageIndex: number, excludeId?: SnapExclude): number[] {
    const out: number[] = [];
    for (const m of this.pageMarkups(pageIndex)) {
      if (excluded(excludeId, m.id) || !snapTarget(m.type)) continue;
      let lines = this.outlineCache.get(m);
      if (!lines) {
        lines = markupSegments(m);
        if (m.rotation) {
          const c = rotationCentre(m);
          for (let i = 0; i + 1 < lines.length; i += 2) [lines[i], lines[i + 1]] = rotatePoint([lines[i]!, lines[i + 1]!], c, m.rotation);
        }
        this.outlineCache.set(m, lines);
      }
      for (const v of lines) out.push(v);
    }
    return out;
  }

  private snapOnPage(pageIndex: number, p: Point, excludeId?: SnapExclude, from?: Point | null): Snap | null {
    const prefs = settings.get();
    const index = (this.state.snap ? this.snapIndexFor(pageIndex) : null) ?? NO_LINES;
    const extra: (Point | Snap)[] = [];
    if (prefs.snapToMarkup) {
      const off = new Set<SnapKind>();
      if (!prefs.snapCenters) off.add('center');
      if (!prefs.snapQuadrants) off.add('quadrant');
      if (!prefs.snapGeoCenters) off.add('geocenter');
      for (const m of this.pageMarkups(pageIndex)) {
        if (excluded(excludeId, m.id) || !snapTarget(m.type)) continue;
        for (const q of markupSnapPoints(m)) if (!off.has(q.kind)) extra.push(q);
      }
    }
    const g = this.gesture;
    // Earlier vertices of the measurement in progress (in its own page's space), so a polygon can
    // close on its start.
    if (g?.kind === 'multi') for (const q of g.markup.points) extra.push(this.viewer.mapPoint(g.markup.pageIndex, pageIndex, q));
    const radius = snapPx() / this.viewer.zoomFor(pageIndex);
    // Markup outlines are snapped onto and crossed (nearest, perpendicular), not at their own ends.
    const lines = prefs.snapToMarkup ? this.outlines(pageIndex, excludeId) : undefined;
    let best = index.snap(p, radius, extra, snapKinds(), prefs.snapCurves, { from, lines });
    // Vector Snapshots snap like the drawing they were taken from.
    if (this.state.snap) for (const pic of this.pictureIndexesFor(pageIndex, excludeId)) best = betterSnap(best, pic.snap(p, radius, [], snapKinds(), prefs.snapCurves, { from, lines }), p, radius);
    return best;
  }

  /**
   * Snap indexes of the vector Snapshots on a page (but `excludeId`) that are ready, each loading in
   * the background on first use and again once its markup has moved.
   */
  private pictureIndexesFor(pageIndex: number, excludeId?: SnapExclude): SnapIndex[] {
    const out: SnapIndex[] = [];
    for (const m of this.pageMarkups(pageIndex)) {
      if (excluded(excludeId, m.id) || !hasVector(m)) continue;
      const key = JSON.stringify([m.points, m.rotation ?? 0, m.crop ?? null, m.vector.flipX ?? false, m.vector.flipY ?? false, m.vector.pdf.length]);
      const cached = this.pictureIndexes.get(m.id);
      if (cached?.key === key) {
        if (cached.index !== 'loading') out.push(cached.index);
        continue;
      }
      const entry: { key: string; index: SnapIndex | 'loading' } = { key, index: 'loading' };
      this.pictureIndexes.set(m.id, entry);
      vectorPictures
        .geometry(m.vector)
        .then((g) => {
          const placed = pictureSegments(m, g.segments, g.curves);
          entry.index = new SnapIndex(placed.segments, undefined, placed.curves);
        })
        .catch((err) => {
          console.error('Reading a vector Snapshot failed', err);
          if (this.pictureIndexes.get(m.id) === entry) this.pictureIndexes.delete(m.id);
        });
    }
    return out;
  }

  /** Cached snap index for a page, loading it in the background on first use. */
  private snapIndexFor(pageIndex: number): SnapIndex | null {
    const cached = this.snapIndexes.get(pageIndex);
    if (cached && cached !== 'loading') return cached;
    if (!cached && this.snapSource) {
      this.snapIndexes.set(pageIndex, 'loading');
      const source = this.snapSource;
      source(pageIndex)
        .then((index) => {
          if (this.snapSource === source) {
            this.snapIndexes.set(pageIndex, index);
            if ((this.state.tool === 'pickLine' || (this.state.tool === 'calibrateElevation' && this.state.elevationCalibrateMode === 'pick')) && this.pickHoverPos?.pageIndex === pageIndex) {
              this.updateVectorPickHover(pageIndex, this.pickHoverPos.at, this.state.tool === 'calibrateElevation');
            }
          }
        })
        .catch((err) => {
          console.error('Loading snap geometry failed', err);
          this.snapIndexes.delete(pageIndex);
        });
    }
    return null;
  }

  private commitDraft(m: Markup) {
    const zoom = this.viewer.zoomFor(this.page);
    if (REGION_TOOLS.has(this.state.tool)) {
      const b = boundsOf(m.points);
      if (Math.min(b.w, b.h) * zoom < this.dragPx) return;
      if (this.state.tool === 'formField') {
        // The tool stays on, for drawing several fields.
        this.options.onFormFieldDrawn?.(m.pageIndex, b);
      } else if (this.state.tool === 'eraseContent') {
        // The tool stays on, for erasing several areas.
        this.options.onEraseContent?.(m.pageIndex, b);
      } else if (this.state.tool === 'cropArea') {
        this.options.onCropArea?.(m.pageIndex, b);
        this.setState({ tool: 'select' });
      } else if (this.state.tool === 'cropImage') {
        this.cropImageTo(m.pageIndex, [b.x, b.y], [b.x + b.w, b.y + b.h]);
      } else if (this.state.tool === 'visualSearch') {
        this.options.onVisualSearch?.(m.pageIndex, b);
        this.setState({ tool: 'select' });
      } else if (this.state.tool === 'viewport') {
        this.options.onViewport?.(m.pageIndex, b);
        this.setState({ tool: 'select' });
      } else if (this.state.tool === 'snapshot') {
        this.options.onSnapshot?.(m.pageIndex, b);
        this.setState({ tool: 'select' });
      } else if (this.state.tool === 'printWindow') {
        this.options.onPrintWindow?.(m.pageIndex, b);
        this.setState({ tool: 'select' });
      } else if (this.state.tool === 'stitchRegion') {
        // The tool stays on, for the next sheet.
        this.options.onStitchRegion?.(m.pageIndex, [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]]);
      } else if (this.state.tool === 'cutContent') {
        this.options.onCutContent?.(m.pageIndex, b);
        this.setState({ tool: 'select' });
      } else this.options.onRegion?.(m.pageIndex, b);
      return;
    }
    const [a, b] = [m.points[0]!, m.points[m.points.length - 1]!];
    const tiny = Math.hypot(b[0] - a[0], b[1] - a[1]) * zoom < this.dragPx;
    if (m.type === 'signature' || m.type === 'image') {
      if (!m.image) return;
      if (tiny) {
        // A click places the picture at a comfortable on-screen size, centred on the click.
        const w = (m.type === 'image' ? IMAGE_PX : 180) / zoom;
        const h = w / (this.state.preset?.aspect ?? 3);
        m.points = [[a[0] - w / 2, a[1] - h / 2], [a[0] + w / 2, a[1] + h / 2]];
      }
    } else if (m.type === 'stamp') {
      if (!m.stamp) return;
      if (tiny) {
        // A click places the stamp at a comfortable on-screen width, centred on the click.
        const w = STAMP_PX / zoom;
        const h = w / stampAspect(m.stamp);
        m.points = [[a[0] - w / 2, a[1] - h / 2], [a[0] + w / 2, a[1] + h / 2]];
        // Near an edge it moves (and if need be shrinks) to stay on the page.
        const size = this.viewer.pageSize(m.pageIndex);
        if (size) m.points = boxOnPage(m.points as [Point, Point], size);
      }
    } else if (m.type === 'table') {
      // The rows and columns are asked for first; the table is placed once they are chosen.
      const draft = { markup: m, tiny, zoom };
      if (this.options.onNewTable) this.options.onNewTable(draft);
      else this.addTable(draft, 3, 3);
      return;
    } else if (m.type === 'legend' && tiny) {
      m.points = [a, [a[0] + LEGEND_PX.w / zoom, a[1] + LEGEND_PX.h / zoom]];
    } else if (m.type === 'flowShape' && tiny) {
      // A click places the shape at its usual size, centred on the click.
      const [w, h] = FLOW_SHAPES.find((s) => s.kind === m.flowShape)?.size ?? [120, 60];
      m.points = [[a[0] - w / 2, a[1] - h / 2], [a[0] + w / 2, a[1] + h / 2]];
    } else if (m.type === 'connector') {
      this.connectStart = null;
      this.connectHover = null;
      // A click is not a connector; drag from one shape to another.
      if (tiny) return;
    } else if (m.type === 'flagLabel' && tiny) {
      // The flag's point is at the click; the label's text sits right of it.
      m.points = [a, [a[0] + FLAG_LABEL_PX.w / zoom, a[1] + FLAG_LABEL_PX.h / zoom]];
      m.text ||= 'FLAG';
    } else if (m.type === 'note' || m.type === 'attachment' || m.type === 'flag') {
      if (m.type === 'attachment' && !m.attachment) return;
      const s = NOTE_PX / zoom;
      m.points = [a, [a[0] + s * (m.type === 'flag' ? 0.8 : 1), a[1] + s]];
    } else if (m.type === 'typewriter') {
      // Sized to its text once typed (see TextEditor); start one line high.
      const size = m.style.fontSize ?? 12;
      m.points = [a, [a[0] + size * 4, a[1] + size * 1.2 + 8]];
    } else if (m.type === 'text' && tiny) {
      m.points = [a, [a[0] + TEXT_BOX.w, a[1] + TEXT_BOX.h]];
    } else if (m.type === 'callout') {
      const tip = m.points[0]!;
      const box = m.points.length >= 4 ? m.points[2]! : tip;
      // A click (or a drag that barely moved the box) puts the box up and to the right.
      if (m.points.length < 4 || Math.hypot(box[0] - tip[0], box[1] - tip[1]) * zoom < this.dragPx * 4) {
        placeCallout(m, tip, [tip[0] + 60 / zoom, tip[1] - 50 / zoom], CALLOUT_LANDING_PX / zoom);
      }
    } else if (TYPE_INFO[m.type].draw === 'freehand') {
      if (m.points.length < 2) m.points = [a, [a[0] + 0.01, a[1]]];
    } else if (tiny) {
      // Draw to Size: a click puts down the corner; the size is typed.
      if (settings.get().sketchToScale && SKETCH_BOX_TYPES.includes(m.type)) {
        this.sketchAnchor = { type: m.type, pageIndex: m.pageIndex, at: a, markup: m };
        this.refreshSketch();
      }
      return;
    }
    if (this.state.tool === 'cloudPlus') {
      this.startCloudPlusCallout(m);
      return;
    }
    this.store!.add(m);
    this.options.onCreated?.(m);
    if (m.type === 'signature' || this.state.preset?.once || (!settings.get().reuseTool && !this.state.preset)) {
      this.setState({ tool: 'select', preset: null, toolFields: {}, selected: new Set([m.id]) });
      return;
    }
    if (isTextType(m.type)) {
      // Text boxes switch to select so the new box can be edited and moved immediately.
      this.setState({ tool: 'select', selected: new Set([m.id]) });
      this.options.onEditText(m.id);
    } else if (m.type === 'note') {
      this.setState({ tool: 'select', selected: new Set([m.id]) });
      this.options.onEditComment?.(m.id);
    } else if (m.type === 'hyperlink' && !m.link) {
      this.setState({ tool: 'select', selected: new Set([m.id]) });
      this.options.onEditHyperlink?.(m.id);
    } else if (m.type === 'dimension') {
      this.options.onEditLabel?.(m.id);
    }
  }

  /**
   * Rubs out the parts of pen and highlighter strokes on a page within the eraser's reach; the
   * annotation eraser deletes whole markups it touches.
   */
  private eraseAt(pageIndex: number, at: Point) {
    if (!this.store) return;
    const r = ERASER_PX[settings.get().eraserSize] / this.viewer.zoomFor(pageIndex);
    this.ghost = { pageIndex, at };
    if (settings.get().eraserWhole) {
      const touched = this.pageMarkups(pageIndex).filter((m) => !this.frozen(m) && hitTest(m, at, r));
      if (touched.length) this.store.remove(touched.map((m) => m.id));
      this.viewer.invalidate();
      return;
    }
    const store = this.store;
    store.batch(() => {
      for (const m of this.pageMarkups(pageIndex)) {
        if (TYPE_INFO[m.type].draw !== 'freehand' || this.frozen(m)) continue;
        const pieces = eraseStroke(m.points, at, r + m.style.width / 2);
        if (!pieces) continue;
        store.remove([m.id]);
        // Each surviving piece is its own stroke, keeping the original's place in the stacking order.
        pieces.forEach((points, i) => store.add({ ...m, id: i === 0 ? m.id : crypto.randomUUID(), points, createdAt: m.createdAt + i * 1e-3 }));
      }
    });
    this.viewer.invalidate();
  }

  /** Cloud+: starts interactive placement of the callout's text box after the cloud is finished. */
  private startCloudPlusCallout(cloud: Markup) {
    const zoom = this.viewer.zoomFor(cloud.pageIndex);
    const landing = CALLOUT_LANDING_PX / zoom;
    const b = boundsOf(cloud.points);
    const at: Point = this.lastPointer?.pageIndex === cloud.pageIndex ? this.lastPointer.at : [b.x + b.w + 40 / zoom, b.y - 40 / zoom];
    const right = at[0] >= b.x + b.w / 2;
    const knee: Point = [at[0] + (right ? -landing : landing), at[1]];
    const tip = nearestPointOnCloud(cloud, knee);
    const callout = placeCallout(this.newMarkup('callout', cloud.pageIndex, [tip, at]), tip, at, landing, right);
    // The callout takes the cloud's colour and uses a plain connecting line (no arrowhead).
    callout.style = { ...callout.style, stroke: cloud.style.stroke, startCap: 'none', endCap: 'none' };
    if (cloud.subject) callout.subject = cloud.subject;
    this.setGesture({ kind: 'calloutPlace', markup: callout, tip, down: at, cloud });
  }

  /** Positions a callout being placed; for Cloud+, keeps the leader tip attached to the cloud's outline without flipping. */
  private positionCalloutPlace(g: Extract<Gesture, { kind: 'calloutPlace' }>, pt: PagePoint, pageIndex: number) {
    const at = toPoint(pt);
    const landing = CALLOUT_LANDING_PX / this.viewer.zoomFor(pageIndex);
    if (g.cloud) {
      const b = boundsOf(g.cloud.points);
      const right = at[0] >= b.x + b.w / 2;
      const knee: Point = [at[0] + (right ? -landing : landing), at[1]];
      g.tip = nearestPointOnCloud(g.cloud, knee);
      placeCallout(g.markup, g.tip, at, landing, right);
    } else {
      placeCallout(g.markup, g.tip, at, landing);
    }
  }

  /** Adds `cloud` and its callout to the drawing as one group, and returns the callout. */
  private cloudCalloutPair(cloud: Markup): Markup {
    const zoom = this.viewer.zoomFor(this.page);
    const b = boundsOf(cloud.points);
    const groupId = crypto.randomUUID();
    const at: Point = [b.x + b.w + 40 / zoom, b.y - 40 / zoom];
    const tip = nearestPointOnCloud(cloud, at);
    const callout = placeCallout(this.newMarkup('callout', cloud.pageIndex, [tip, at]), tip, at, CALLOUT_LANDING_PX / zoom);
    // The callout takes the cloud's colour and uses a plain connecting line (no arrowhead).
    callout.style = { ...callout.style, stroke: cloud.style.stroke, startCap: 'none', endCap: 'none' };
    if (cloud.subject) callout.subject = cloud.subject;
    this.store!.add({ ...cloud, groupId });
    this.store!.add({ ...callout, groupId, createdAt: cloud.createdAt + 1, modifiedAt: cloud.createdAt + 1 });
    return callout;
  }

  /** Cloud+ for the assistant: a cloud over two corners with a callout from its top-right, as one undo step. `text` goes on the callout. */
  placeCloudPlus(pageIndex: number, points: Point[], extras?: { text?: string; comment?: string; subject?: string }): { cloud: Markup; callout: Markup } {
    const store = this.store;
    if (!store) throw new Error(msg('No document is open.'));
    if (store.readOnly) throw new Error(msg('This drawing is read-only.'));
    const cloud = this.newMarkup('cloud', pageIndex, points);
    if (extras?.comment) cloud.comment = extras.comment;
    if (extras?.subject) cloud.subject = extras.subject;
    store.checkpoint();
    const callout = this.cloudCalloutPair(cloud);
    if (extras?.text) store.update(callout.id, { text: extras.text });
    this.options.onCreated?.(cloud);
    this.select([cloud.id, callout.id]);
    return { cloud: store.get(cloud.id) ?? cloud, callout: store.get(callout.id) ?? callout };
  }

  /** A page's markups in drawing order: Spaces underneath everything, then oldest first. */
  private pageMarkups(pageIndex: number): Markup[] {
    if (!this.store) return [];
    return this.shownMarkups(this.store.forPage(pageIndex));
  }

  /** The markups of `markups` the drawing shows, in drawing order (as pageMarkups). Page thumbnails use it too. */
  shownMarkups(markups: readonly Markup[]): Markup[] {
    const showSpaces = settings.get().showSpaces;
    return markups
      .filter((m) => !m.hidden && !this.hiddenLayers.has(m.layer ?? '') && (showSpaces || m.type !== 'space') && (this.filterMode !== 'hide' || !this.filteredOut?.(m)))
      .sort((a, b) => Number(b.type === 'space') - Number(a.type === 'space') || a.createdAt - b.createdAt);
  }

  /** Topmost markup under `p` on the current page. */
  /**
   * The markups under `p` that the tool in use would pick with its next click: the line a Modify
   * step asks for, the shape Offset copies, what Scale to Length or the Format Painter takes.
   */
  private pickTargetsAt(pageIndex: number, p: Point): Markup[] {
    const { tool, painterSource } = this.state;
    if (!this.store || this.gesture) return [];
    if (this.linkPick) {
      const hit = this.hitAt(p);
      return hit ? [hit] : [];
    }
    if (tool !== 'offset' && tool !== 'painter' && tool !== 'scaleLength' && !isCadTool(tool)) return [];
    if (isCadTool(tool)) return this.cad ? cadPickTarget(tool, this.cad.picks, p, this.cadContext(pageIndex, lastModifiers.shiftKey)) : [];
    const ctx = this.cadContext(pageIndex, false);
    const hit = ctx.hit(p);
    if (!hit) return [];
    if (tool === 'offset') return !painterSource && canOffset(hit) ? [hit] : [];
    if (tool === 'painter') return painterSource && hit.id !== painterSource.id && !this.frozen(hit) ? [hit] : [];
    if (tool === 'scaleLength' && !this.scaleTargets(pageIndex).length && !this.frozen(hit)) {
      const ids = new Set(ctx.group(hit));
      return ctx.page.filter((m) => ids.has(m.id));
    }
    return [];
  }

  /**
   * Starts picking markups on the drawing for a field's link (Linking to markup values), or ends
   * it with null. Clicking a markup calls `onPick` with its id; `picked` are shown highlighted.
   */
  setLinkPick(session: { picked: () => ReadonlySet<string>; onPick: (id: string) => void } | null) {
    this.linkPick = session;
    this.pickIds = [];
    if (session) this.setGesture(null);
    this.viewer.invalidate();
  }

  /** Whether markups are being picked for a field's link. */
  get linkPicking(): boolean {
    return !!this.linkPick;
  }

  /** Follows the pointer: highlights what the next click would pick, redrawing only when that changes. */
  private updatePickTargets(pageIndex: number, p: Point) {
    const ids = this.pickTargetsAt(pageIndex, p).map((m) => m.id);
    if (ids.length === this.pickIds.length && ids.every((id, i) => id === this.pickIds[i])) return;
    this.pickIds = ids;
    this.viewer.invalidate();
  }

  /** The highlight on the markups the next click would pick. */
  private drawPickTargets(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const ids = this.linkPick ? new Set([...this.linkPick.picked(), ...this.pickIds]) : this.pickIds;
    for (const id of ids) {
      const m = this.store?.get(id);
      if (m && m.pageIndex === pageIndex) drawPickHighlight(ctx, m, zoom);
    }
  }

  /** What the page gives a CAD Modify tool to work with. */
  private cadContext(pageIndex: number, shift: boolean): CadContext {
    const store = this.store!;
    const page = this.pageMarkups(pageIndex);
    const now = Date.now();
    return {
      page,
      selected: this.editable().filter((m) => m.pageIndex === pageIndex),
      hit: (p) => this.pageMarkups(pageIndex).reverse().find((m) => hitTest(m, p, this.hitPx / this.viewer.zoomFor(pageIndex))),
      frozen: (m) => this.frozen(m),
      group: (m) => (m.groupId ? page.filter((x) => x.groupId === m.groupId).map((x) => x.id) : [m.id]),
      length: (text, m, dir) => {
        const scale = m ? store.scaleOf(m) : store.scaleFor(pageIndex);
        const v = text.trim() ? parseLength(text, scale.unit) : null;
        return v === null ? null : pageLengthFor(scale, v * METERS_PER_UNIT[scale.unit], dir?.[0] ?? 1, dir?.[1] ?? 0);
      },
      yStretch: (m) => yStretchOf(m ? store.scaleOf(m) : store.scaleFor(pageIndex)),
      create: (type, points, like) => {
        const m = this.newMarkup(type, pageIndex, points);
        if (like) {
          m.style = { ...m.style, stroke: like.style.stroke, width: like.style.width, opacity: like.style.opacity, dash: like.style.dash };
          if (like.layer) m.layer = like.layer;
        }
        return m;
      },
      clone: (m, patch) => ({
        ...structuredClone(m),
        ...patch,
        id: crypto.randomUUID(),
        seq: undefined,
        groupId: patch.groupId,
        locked: undefined,
        pdfAnnot: undefined,
        replies: undefined,
        status: 'none',
        statusHistory: undefined,
        author: this.options.author(),
        createdAt: now,
        modifiedAt: now,
      }),
      shift,
    };
  }

  /** Whether a CAD tool is currently picking points that snap rather than picking a markup. */
  private cadSnaps(tool: CadTool): boolean {
    const picks = this.cad?.picks ?? [];
    return tool === 'stretch' || (tool === 'break' && picks.length > 0) || (CAD_POINT_TOOLS.has(tool) && this.editable().some((m) => m.pageIndex === this.page));
  }

  /** Where a CAD tool's click lands: snapped for tools that pick points, as is for those that pick a markup. */
  private cadPoint(tool: CadTool, pt: PagePoint, mods: Modifiers): Point {
    const picks = this.cad?.picks ?? [];
    if (!this.cadSnaps(tool)) {
      this.snapHit = null;
      return toPoint(pt);
    }
    return this.resolve(pt, mods, picks.at(-1)?.at ?? null);
  }

  /** A CAD edit made as one undo step, then the tool carries on (`again`) or hands back to Select. */
  private commitCad(store: MarkupDocument & LinkFacet, c: CadSession, done: CadChanges, r: { select: string[]; again: boolean; picks?: CadPick[] }) {
    const { update, add, remove } = done;
    store.checkpoint();
    store.batch(() => {
      if (remove.length) store.remove(remove);
      for (const [id, patch] of update) store.update(id, patch);
      for (const m of add) store.add(m);
    });
    // The tool was put down or changed while the edit waited: it is not picked back up.
    if (this.cad !== c) return;
    c.picks = r.picks ?? [];
    // The step is done: its snap marker and tracking lines go until the pointer moves again.
    this.snapHit = null;
    this.clearTracking();
    const selected = new Set(r.select.filter((id) => store.get(id)));
    if (r.again) this.setState({ selected, cad: { picks: c.picks.length, error: null } });
    else {
      this.cad = null;
      this.setState({ tool: 'select', selected, cad: null });
      this.viewer.refreshPointerCursor();
    }
  }

  /**
   * A mirror whose pictures turn their pixels over too (Mirror pictures). The pictures are turned over
   * first and the whole edit is then made at once, with each picture's crop turned over with it as
   * Flip does, so one undo puts everything back. If the markups changed while the pictures were being
   * turned over (a delete, a drag, an undo, someone else's edit), or the tool was put down, nothing is
   * made.
   */
  private async commitMirroredPictures(store: MarkupDocument & LinkFacet, c: CadSession, done: CadChanges, r: { select: string[]; again: boolean; picks?: CadPick[] }, sources: readonly string[]) {
    const patches = new Map(done.update);
    const added = new Map(done.add.map((m) => [m.id, m]));
    // What the mirrored markups looked like when the mirror was worked out: the selection it was worked
    // out from (copies are placed from it) and any markup it edits in place.
    const stamps = new Map([...sources, ...done.update.map(([id]) => id)].map((id) => [id, store.get(id)?.modifiedAt]));
    // Its points are all picked, so one Esc while it waits leaves the tool (and so calls the mirror off).
    c.picks = [];
    this.setState({ cad: { picks: 0, error: null } });
    this.cadPending = true;
    let flipped: (Pick<Markup, 'image' | 'crop'> | null)[];
    try {
      flipped = await Promise.all(
        (done.mirrorPictures ?? []).map(async ([id, axis]) => {
          const m = added.get(id) ?? store.get(id);
          if (!m?.image) return null;
          const image = await mirrorDataUrl(m.image, axis).catch(() => null);
          const crop = cropOf(m);
          return image ? { image, ...(crop ? { crop: mirrorCrop(crop, axis) } : {}) } : null;
        }),
      );
    } finally {
      this.cadPending = false;
    }
    // The tool was put down (Esc, another tool) while the pictures were turning over: the mirror is off.
    if (this.cad !== c) return;
    if (this.store !== store || [...stamps].some(([id, at]) => store.get(id)?.modifiedAt !== at)) {
      this.setState({ cad: { picks: c.picks.length, error: msg('The markups changed while mirroring; mirror again') } });
      return;
    }
    (done.mirrorPictures ?? []).forEach(([id], i) => {
      const pixels = flipped[i];
      if (!pixels) return;
      const copy = added.get(id);
      if (copy) added.set(id, { ...copy, ...pixels });
      else patches.set(id, { ...patches.get(id), ...pixels });
    });
    this.commitCad(store, c, { ...done, update: [...patches], add: done.add.map((m) => added.get(m.id) ?? m) }, r);
  }

  /** A click with a CAD Modify tool: the next pick, a markup picked, or the edit made as one undo step. */
  private cadClickAt(tool: CadTool, pt: PagePoint, e: Modifiers, pageIndex: number) {
    // A mirror is still turning its pictures over: the next click waits for it.
    if (this.cadPending) return;
    const store = this.store!;
    let c = this.cad;
    if (!c || c.tool !== tool) c = this.cad = { tool, pageIndex, picks: [], hover: null, shift: false };
    if (c.pageIndex !== pageIndex) {
      c.picks = [];
      c.pageIndex = pageIndex;
    }
    c.shift = e.shiftKey;
    // What was under the pointer is picked (or not) now; the next move finds the next target.
    this.pickIds = [];
    const p = this.cadPoint(tool, pt, e);
    const ctx = this.cadContext(pageIndex, e.shiftKey);
    const r = cadClick(tool, c.picks, p, ctx);
    if ('error' in r) {
      this.setState({ cad: { picks: c.picks.length, error: r.error } });
      return;
    }
    if ('done' in r) {
      if (r.done.mirrorPictures?.length) void this.commitMirroredPictures(store, c, r.done, r, ctx.selected.map((m) => m.id));
      else this.commitCad(store, c, r.done, r);
      return;
    }
    if ('select' in r) {
      this.setState({ selected: new Set(r.select), cad: { picks: c.picks.length, error: null } });
      return;
    }
    c.picks = r.picks;
    this.setState({ cad: { picks: c.picks.length, error: null } });
  }

  /**
   * Join: the selected lines and paths whose ends meet become one polyline (a polygon when they
   * close), or a Polylength / Perimeter when they are all lengths. One undo step; false if none met.
   */
  joinSelected(): boolean {
    const store = this.store;
    if (!store || store.readOnly) return false;
    const pages = new Map<number, Markup[]>();
    for (const m of this.editable().filter(canJoin)) pages.set(m.pageIndex, [...(pages.get(m.pageIndex) ?? []), m]);
    const update: [string, Partial<Markup>][] = [];
    const remove: string[] = [];
    for (const [pageIndex, ms] of pages) {
      const tol = JOIN_PX / this.viewer.zoomFor(pageIndex);
      for (const chain of joinPaths(ms.map((m) => ({ points: m.points, bulges: m.bulges })), tol)) {
        if (chain.members.length < 2) continue;
        const parts = chain.members.map((i) => ms[i]!);
        const lengths = parts.every((m) => m.type === 'length' || m.type === 'polylength');
        const type: MarkupType = lengths ? (chain.closed ? 'perimeter' : 'polylength') : chain.closed ? 'polygon' : 'polyline';
        const curved = chain.bulges.some(Boolean);
        // Only measurements keep curves; plain paths trace them.
        const points = curved && !lengths ? expandArcs(chain.points, chain.bulges, chain.closed).map(([x, y]) => [x, y] as Point) : chain.points;
        if (curved && !lengths && chain.closed && points.length > 1) {
          const [f, l] = [points[0]!, points.at(-1)!];
          if (f[0] === l[0] && f[1] === l[1]) points.pop();
        }
        update.push([parts[0]!.id, { type, points, bulges: curved && lengths ? chain.bulges : undefined }]);
        remove.push(...parts.slice(1).map((m) => m.id));
      }
    }
    if (!update.length) return false;
    store.checkpoint();
    store.batch(() => {
      store.remove(remove);
      for (const [id, patch] of update) store.update(id, patch);
    });
    this.setState({ selected: new Set(update.map(([id]) => id)) });
    return true;
  }

  /**
   * Explode: the selected polylines, polygons, rectangles and path measurements become one line per
   * segment (an Arc where a segment curves; a Length for measurements). One undo step.
   */
  explodeSelected(): boolean {
    const store = this.store;
    if (!store || store.readOnly) return false;
    const targets = this.editable().filter(canExplode);
    if (!targets.length) return false;
    const add: Markup[] = [];
    for (const m of targets) {
      const ctx = this.cadContext(m.pageIndex, false);
      const measure = isMeasureKind(m.type);
      for (const seg of explodeSegments(m)) {
        const curved = !!seg.bulge;
        const type: MarkupType = curved ? 'arc' : measure ? 'length' : 'line';
        const points = curved ? [seg.a, bulgeMidpoint(seg.a, seg.b, seg.bulge), seg.b] : [seg.a, seg.b];
        const piece = ctx.clone(m, { type, points, bulges: undefined, holes: undefined, holeBulges: undefined, rotation: undefined, depth: undefined, ...(measure ? { text: undefined } : {}) });
        if (curved) piece.style = { ...DEFAULT_STYLES.arc, stroke: m.style.stroke, width: m.style.width, opacity: m.style.opacity, dash: m.style.dash };
        add.push(piece);
      }
    }
    store.checkpoint();
    store.batch(() => {
      store.remove(targets.map((m) => m.id));
      for (const m of add) store.add(m);
    });
    this.setState({ selected: new Set(add.map((m) => m.id)) });
    return true;
  }

  /**
   * Select Similar: adds every markup on the selection's pages that is like one selected (same
   * type, subject, line colour and layer). Returns how many are selected now.
   */
  selectSimilar(): number {
    const store = this.store;
    if (!store) return 0;
    const key = (m: Markup) => [m.type, m.subject ?? '', m.style.stroke.toLowerCase(), m.layer ?? ''].join('\u0000');
    const picked = [...this.state.selected].map((id) => store.get(id)).filter((m): m is Markup => !!m);
    if (!picked.length) return 0;
    const keys = new Set(picked.map(key));
    const pages = new Set(picked.map((m) => m.pageIndex));
    const ids = [...pages].flatMap((p) => this.pageMarkups(p).filter((m) => keys.has(key(m))).map((m) => m.id));
    this.setState({ selected: new Set([...this.state.selected, ...ids]) });
    return this.state.selected.size;
  }

  /**
   * Convert to Cloud (AutoCAD's Revcloud › Object): the selected polygons become polygon clouds and
   * rectangles box clouds, keeping their outline, look and comments. One undo step.
   */
  convertToCloud(): boolean {
    const store = this.store;
    if (!store || store.readOnly) return false;
    const targets = this.editable().filter(canCloud);
    if (!targets.length) return false;
    store.checkpoint();
    store.batch(() => {
      for (const m of targets) {
        const arcRadius = m.style.arcRadius ?? CLOUD_ARC_PX / this.viewer.zoomFor(m.pageIndex);
        store.update(m.id, { type: m.type === 'rect' ? 'cloud' : 'polygonCloud', style: { ...m.style, arcRadius } });
      }
    });
    return true;
  }

  /** Reverse: the selected lines and paths run the other way, swapping their end styles. One undo step. */
  reverseSelected(): boolean {
    const store = this.store;
    if (!store || store.readOnly) return false;
    const targets = this.editable().filter(canReverse);
    if (!targets.length) return false;
    store.checkpoint();
    store.batch(() => {
      for (const m of targets) store.update(m.id, reversedMarkup(m));
    });
    return true;
  }

  /** What the next click with the CAD tool in use does, for its tool bar. */
  cadPromptText(): string | null {
    const c = this.cad;
    if (!c || c.tool !== this.state.tool) return null;
    return cadPrompt(c.tool, c.picks, { selected: this.editable().filter((m) => m.pageIndex === c.pageIndex), shift: c.shift });
  }

  /** The CAD tool's preview: the markups as the next click would leave them, its guide lines and the points picked. */
  private drawCad(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const c = this.cad;
    if (!c || c.pageIndex !== pageIndex || !this.store || c.tool !== this.state.tool) return;
    if (c.hover) {
      const { ghosts, guides, removed } = cadPreview(c.tool, c.picks, c.hover, this.cadContext(pageIndex, c.shift));
      ctx.save();
      ctx.globalAlpha = 0.6;
      // At least 2 px wide so the preview reads at any zoom.
      for (const m of ghosts) drawMarkup(ctx, this.onScreen({ ...m, style: { ...m.style, stroke: CAD_PREVIEW, width: Math.max(m.style.width, 2 / zoom) } }), zoom, this.store.scaleOf(m));
      ctx.restore();
      // Trim: the section that goes, over what stays.
      if (removed.length) {
        ctx.save();
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 4 / zoom;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (const path of removed) {
          ctx.beginPath();
          path.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
          ctx.stroke();
        }
        ctx.restore();
      }
      for (const g of guides) drawGuide(ctx, g, zoom);
    }
    for (const pick of c.picks) drawPickMark(ctx, pick.at, zoom);
  }

  /**
   * Offset: the copies a click at `p` makes. The pointer's side picks the direction; the distance is
   * the one typed (in the markup's scale) or, with none, through the pointer.
   */
  private offsetCopiesAt(source: Markup, p: Point): Point[][] {
    const { offsetDistance: typed, offsetCount } = settings.get();
    const scale = this.store?.scaleOf(source);
    // With a separate Y scale the page is stretched up it, so the offset is made (and typed
    // distances measured) in the stretched space, then mapped back.
    const k = yStretchOf(scale);
    const stretched = Math.abs(k - 1) > 1e-9;
    const to = (q: Point): Point => [q[0], q[1] * k];
    const back = (q: Point): Point => [q[0], q[1] / k];
    const flat = stretched ? { ...source, points: source.points.map(to) } : source;
    const through = offsetDistance(flat, stretched ? to(p) : p);
    const value = typed.trim() && scale ? parseLength(typed, scale.unit) : null;
    const d = value !== null && value > 0 ? ((value * METERS_PER_UNIT[scale!.unit]) / scale!.metersPerPoint) * (through < 0 ? -1 : 1) : through;
    if (!d) return [];
    const copies = offsetCopies(flat, d, Math.min(100, Math.max(1, offsetCount || 1)));
    return stretched ? copies.map((c) => c.map(back)) : copies;
  }

  /**
   * The selected shape and its on-screen dimensions: one markup, selected with Select, that may be
   * changed, on a page (or viewport) with a scale.
   */
  private dimensioned(pageIndex: number): { m: Markup; dims: ShapeDimension[] } | null {
    const store = this.store;
    if (!store || store.readOnly || this.state.tool !== 'select' || this.state.selected.size !== 1) return null;
    const own = store.get([...this.state.selected][0]!);
    if (!own || own.pageIndex !== pageIndex || this.frozen(own)) return null;
    const m = this.previewOf(own);
    if (!m.measureScale && !store.isScaledAt(pageIndex, m.points[0]!)) return null;
    const dims = shapeDimensions(m, store.scaleOf(m), this.viewer.zoomFor(pageIndex));
    return dims.length ? { m, dims } : null;
  }

  /** Shows the "double-click to edit" hint over the dimension with this key, or none. */
  private hintDimension(key: string | null) {
    if (key === this.hoveredDimension) return;
    this.hoveredDimension = key;
    this.viewer.invalidate();
  }

  private dimensionAt(p: Point, pageIndex: number): { m: Markup; dim: ShapeDimension } | null {
    const shown = this.dimensioned(pageIndex);
    const dim = shown && shapeDimensionAt(shown.dims, p, 2 / this.viewer.zoomFor(pageIndex));
    return shown && dim ? { m: shown.m, dim } : null;
  }

  private drawShapeDimensions(ctx: CanvasRenderingContext2D, pageIndex: number, zoom: number) {
    const shown = this.dimensioned(pageIndex);
    if (!shown) return;
    const px = 1 / zoom;
    ctx.save();
    ctx.font = `${DIMENSION_FONT_PX * px}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = px;
    // Dark, so the dimensions and the dashed reference line stand apart from the blue selection box.
    ctx.strokeStyle = '#1f2937';
    ctx.fillStyle = '#1f2937';
    const stroke = ([a, b]: [Point, Point]) => {
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
    };
    for (const d of shown.dims) {
      d.lines.forEach(stroke);
      if (d.reference) {
        ctx.setLineDash([4 * px, 3 * px]);
        stroke(d.reference);
        ctx.setLineDash([]);
      }
      if (d.arc?.degrees) {
        ctx.beginPath();
        ctx.arc(d.arc.centre[0], d.arc.centre[1], d.arc.radius, 0, (-d.arc.degrees * Math.PI) / 180, true);
        ctx.stroke();
      }
      for (const { tip, to } of d.arrows) {
        const [bx, by] = [tip[0] - to[0] * 8 * px, tip[1] - to[1] * 8 * px];
        ctx.beginPath();
        ctx.moveTo(tip[0], tip[1]);
        ctx.lineTo(bx - to[1] * 3 * px, by + to[0] * 3 * px);
        ctx.lineTo(bx + to[1] * 3 * px, by - to[0] * 3 * px);
        ctx.closePath();
        ctx.fill();
      }
    }
    // The text goes over every line, each on a plain patch that breaks its dimension line.
    for (const d of shown.dims) {
      ctx.save();
      ctx.translate(d.at[0], d.at[1]);
      ctx.rotate(d.rotate);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(-d.w / 2, -d.h / 2, d.w, d.h);
      ctx.fillStyle = '#dc2626';
      ctx.fillText(d.text, 0, 0);
      ctx.restore();
    }
    const hovered = shown.dims.find((d) => d.key === this.hoveredDimension);
    if (hovered) {
      const hint = msg('Double-click to edit');
      const w = ctx.measureText(hint).width + 12 * px;
      const [x, y] = [hovered.at[0], hovered.at[1] - (hovered.w * Math.abs(Math.sin(hovered.rotate)) + hovered.h) / 2 - 16 * px];
      ctx.fillStyle = '#111827';
      ctx.fillRect(x - w / 2, y - 10 * px, w, 20 * px);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(hint, x, y);
    }
    ctx.restore();
  }

  /** The markup as drawn and picked: without its measurement labels while View > Show Measurement Labels is off. */
  private onScreen(m: Markup): Markup {
    return screenMarkup(m, settings.get().showMeasureLabels);
  }

  private hitAt(p: Point, pageIndex = this.page): Markup | undefined {
    const hits = this.hitsAt(p, pageIndex);
    const { tool } = this.state;
    const selects = tool === 'select' || tool === 'pan' || tool === 'selectText';
    return (selects ? hits.find((m) => m.id === this.cycled) : undefined) ?? hits[0];
  }

  /** Every markup under `p` on the current page, topmost first: on its shape, or on a label it draws (moved off the line or not). */
  private hitsAt(p: Point, pageIndex = this.page): Markup[] {
    const tol = this.hitPx / this.viewer.zoomFor(pageIndex);
    const store = this.store;
    return this.pageMarkups(pageIndex)
      .reverse()
      .filter((m) => hitTest(m, p, tol) || (!!store && labelHit(this.onScreen(m), p, store.scaleOf(m), tol / 2)));
  }

  /** The partner markup of a Cloud+ pair (a cloud's callout, or a callout's cloud), or null. */
  private cloudPlusPartner(m: Markup): Markup | null {
    if (!m.groupId || !this.store) return null;
    const mates = this.store.all().filter((x) => x.groupId === m.groupId && x.pageIndex === m.pageIndex);
    if (!isCloudPlus(mates)) return null;
    return mates.find((x) => x.id !== m.id) ?? null;
  }

  /** The markup as it should appear mid-gesture or mid-style-preview; connectors and Cloud+ leaders follow their shapes as those move. */
  private previewOf(m: Markup): Markup {
    const own = this.applyStylePreview(this.ownPreview(m));
    const g = this.gesture;
    if (m.type === 'callout' && m.groupId && g && (g.kind === 'handle' || g.kind === 'rotate')) {
      const cloud = this.cloudPlusPartner(m);
      if (cloud && g.id === cloud.id) {
        const liveCloud = this.ownPreview(cloud);
        return { ...own, points: reattachCloudLeader(own, liveCloud, CALLOUT_LANDING_PX / this.viewer.zoomFor(m.pageIndex)) };
      }
    }
    if (m.type !== 'connector' || !m.connect || !g || !['move', 'handle', 'rotate', 'groupXform', 'scaleRef', 'calloutBox'].includes(g.kind)) return own;
    const get = (id: string) => {
      const s = this.store?.get(id);
      return s && this.ownPreview(s);
    };
    const points = routeConnector(own, get);
    return points === own.points ? own : { ...own, points };
  }

  /** Applies any active dropdown hover style preview to `m` without modifying the store. */
  private applyStylePreview(m: Markup): Markup {
    const p = this.stylePreview;
    if (!p || !p.ids.has(m.id)) return m;
    if (p.tableCells && p.tableCells.id === m.id) {
      return { ...m, table: formatTableCells(m, p.tableCells.range, p.patch as Partial<CellFormat>) };
    }
    return { ...m, style: mergeStyle(m.style, p.patch), ...tableOwnStyleCleared(m, p.patch) };
  }

  /** The markup as it should appear mid-gesture (moved or reshaped), without committing. */
  private ownPreview(m: Markup): Markup {
    const g = this.gesture;
    if (g?.kind === 'move' && !g.copy && this.state.selected.has(m.id) && !this.frozen(m)) return { ...m, ...moved(m, g.dx, g.dy) };
    if (g?.kind === 'calloutBox' && g.id === m.id) {
      return { ...m, points: calloutBoxMoved(m, g.dx, g.dy, CALLOUT_LANDING_PX / this.viewer.zoomFor(m.pageIndex), this.cloudPlusPartner(m)) };
    }
    if (g?.kind === 'calloutLeader' && g.id === m.id && g.tip) {
      const patch = withCalloutLeader(m, g.tip, CALLOUT_LANDING_PX / this.viewer.zoomFor(m.pageIndex));
      if (patch) return { ...m, ...patch };
    }
    if (g?.kind === 'handle' && g.id === m.id) {
      return m.type === 'connector'
        ? this.connectorEndMoved(m, g.index, g.point)
        : { ...m, ...handlePatch(m, g.index, g.point, CALLOUT_LANDING_PX / this.viewer.zoomFor(m.pageIndex), g.linkedIndices) };
    }
    if (g?.kind === 'bend' && g.id === m.id) return { ...m, ...withRingBulge(m, g.segment, g.bulge, g.hole) };
    if (g?.kind === 'curveHandle' && g.id === m.id) return { ...m, ...withCurveHandle(m, g.segment, g.end, g.point, g.hole) };
    if (g?.kind === 'segment' && g.id === m.id) return this.withBends(m, moveSegment(g.route, g.mid, g.to, g.start));
    if (g?.kind === 'rotate' && g.id === m.id) return { ...m, ...(TURNED_BY_POINTS.has(m.type) ? turnedPoints(m, g.angle) : turnedTo(m, g.angle)) };
    if (g?.kind === 'groupXform' && g.ids.includes(m.id)) return { ...m, ...transformMarkup(m, g.t) };
    if (g?.kind === 'scaleRef' && g.ids.includes(m.id)) {
      const factor = scaleFactor(g);
      if (factor) return { ...m, ...scaledAbout(m, g.ref[0]!, factor) };
    }
    if ((g?.kind === 'label' || g?.kind === 'labelRotate') && g.id === m.id) return { ...m, style: labelStyled(m, g) };
    if (g?.kind === 'labelShift' && g.id === m.id) return { ...m, style: labelShifted(m, g.segment, g.shift) };
    if (g?.kind === 'tableLine' && g.id === m.id) return { ...m, table: moveTableLine(m, g.line, g.to) ?? m.table };
    return m;
  }
}

/** What a group's members look like, to tell when they have changed since its box was turned. */
function groupSig(ms: readonly Markup[]): string {
  return ms.map((m) => `${m.id}:${m.modifiedAt}`).sort().join('|');
}

/** A Cloud+: a cloud grouped with the callout holding its comment. It keeps the handles of both rather than a group box. */
function isCloudPlus(ms: readonly Markup[]): boolean {
  return ms.length === 2 && ms.some((m) => m.type === 'callout') && ms.some((m) => m.type === 'cloud' || m.type === 'polygonCloud');
}

/** Markups that can take a callout leader: an existing callout, or a text box (which becomes one). */
function canAddLeader(m: Pick<Markup, 'type' | 'points'>): boolean {
  return (m.type === 'callout' && m.points.length >= 4) || (m.type === 'text' && m.points.length >= 2);
}

/** Patch that adds a leader pointing at `tip` to a callout, or converts a text box into a callout with one. */
function withCalloutLeader(m: Markup, tip: Point, landing: number): Partial<Markup> | null {
  if (!canAddLeader(m)) return null;
  const box = contentBox(m);
  // A turned box keeps its turn: the new tip is stored in its own frame, so it lands where it was clicked.
  tip = unrotate(m, tip);
  const knee = calloutKneeForSide(calloutSideForPoint(tip, box), box, landing);
  if (m.type === 'callout') return { points: [...m.points, tip, knee] };
  const style =
    m.style.width <= 0 || m.style.noBox
      ? { ...m.style, width: m.style.width > 0 ? m.style.width : DEFAULT_STYLES.callout.width, borderless: true }
      : undefined;
  return {
    type: 'callout',
    points: [tip, knee, [box.x, box.y], [box.x + box.w, box.y + box.h]],
    ...(m.subject === TYPE_INFO.text.label ? { subject: TYPE_INFO.callout.label } : {}),
    ...(style ? { style } : {}),
  };
}

/**
 * Modifier keys at the last pointer or key event. Hover events come from the viewer without the
 * originating event, so track modifiers globally (Shift, Alt and Ctrl pressed while hovering count too).
 */
const lastModifiers: Modifiers = { shiftKey: false, altKey: false, ctrlKey: false };
const modifierWindows = new WeakSet<Window>();
/** Records modifiers from a window's pointer and key events: the app's, and any second window a page is shown in. */
function trackModifiers(win: Window) {
  if (modifierWindows.has(win)) return;
  modifierWindows.add(win);
  for (const type of ['pointermove', 'keydown', 'keyup'] as const) {
    win.addEventListener(type, (e) => {
      lastModifiers.shiftKey = e.shiftKey;
      lastModifiers.altKey = e.altKey;
      lastModifiers.ctrlKey = e.ctrlKey || e.metaKey;
    });
  }
}
trackModifiers(window);

/** A small speech bubble with the number of replies, at a markup's top-right corner. */
function drawReplyIndicator(ctx: CanvasRenderingContext2D, m: Markup, zoom: number) {
  const b = markupBounds(m);
  const px = 1 / zoom;
  const w = 16 * px;
  const h = 12 * px;
  const x = b.x + b.w + 2 * px;
  const y = b.y - h - 2 * px;
  ctx.save();
  ctx.fillStyle = '#2563eb';
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 3 * px);
  ctx.moveTo(x + 3 * px, y + h);
  ctx.lineTo(x + 3 * px, y + h + 4 * px);
  ctx.lineTo(x + 7 * px, y + h);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.font = `bold ${9 * px}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(m.replies!.length), x + w / 2, y + h / 2 + 0.5 * px);
  ctx.restore();
}

/** How long the pointer rests on a markup before its comment pops up. */
const POPUP_DELAY_MS = 500;
/** A pop-up's width and its most lines of comment, on screen. */
const POPUP_W_PX = 240;
const POPUP_MAX_LINES = 10;

/**
 * A markup's comment in a pop-up beside it, at Preferences › Markup › Pop-Up Opacity, headed by
 * its author and date when Show Author and Date in Pop-Ups is on.
 */
function drawPopup(ctx: CanvasRenderingContext2D, m: Markup, zoom: number) {
  const prefs = settings.get();
  const b = markupBounds(m);
  const px = 1 / zoom;
  const pad = 8 * px;
  const lineH = 16 * px;
  const width = POPUP_W_PX * px;
  ctx.save();
  ctx.font = `${12 * px}px system-ui, sans-serif`;
  const lines: string[] = [];
  for (const para of m.comment!.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(next).width > width - 2 * pad) {
        lines.push(line);
        line = word;
      } else line = next;
    }
    lines.push(line);
  }
  if (lines.length > POPUP_MAX_LINES) lines.splice(POPUP_MAX_LINES - 1, Infinity, '…');
  const head = prefs.popupAuthorDate ? `${m.author || 'Unknown'} · ${new Date(m.modifiedAt || m.createdAt).toLocaleString()}` : null;
  const h = pad * 2 + lines.length * lineH + (head ? lineH + 4 * px : 0);
  const x = b.x + b.w + 6 * px;
  const y = b.y;
  ctx.globalAlpha = prefs.popupOpacity / 100;
  ctx.fillStyle = '#fffbea';
  ctx.strokeStyle = '#b8a24a';
  ctx.lineWidth = px;
  ctx.beginPath();
  ctx.roundRect(x, y, width, h, 4 * px);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#1f2937';
  ctx.textBaseline = 'top';
  let ty = y + pad;
  if (head) {
    ctx.font = `bold ${11 * px}px system-ui, sans-serif`;
    ctx.fillText(head, x + pad, ty, width - 2 * pad);
    ty += lineH + 4 * px;
    ctx.font = `${12 * px}px system-ui, sans-serif`;
  }
  for (const line of lines) {
    ctx.fillText(line, x + pad, ty);
    ty += lineH;
  }
  ctx.restore();
}

/** Paths and outlines whose vertices can be added and removed (not fixed-point shapes or counts). */
function canEditVertices(m: Markup): boolean {
  const click = CLICK_SHAPES[m.type];
  return TYPE_INFO[m.type].handles === 'vertices' && !!click && !click.fixed && m.type !== 'count';
}

/** A 3-point arc's marker: a small ring at the pointer while waiting for the curve point, a dot on it once placed. */
function drawArcMarker(ctx: CanvasRenderingContext2D, at: Point, zoom: number, placed: boolean) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(at[0], at[1], 4 / zoom, 0, Math.PI * 2);
  ctx.lineWidth = 1.5 / zoom;
  ctx.strokeStyle = '#2563eb';
  ctx.fillStyle = placed ? '#2563eb' : 'rgba(37, 99, 235, 0.15)';
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/** Click-drawn paths and outlines whose segments can curve (Ctrl-drag, Alt-drag, Convert to Arc). */
const ARC_TYPES: ReadonlySet<MarkupType> = new Set<MarkupType>(['polyline', 'polygon', 'polygonCloud', 'polylength', 'area', 'perimeter', 'volume']);

/** Drops the bulges of segments that are gone (one fewer than the points, unless `segments` says otherwise); all straight is none at all. */
function trimBulges(m: Markup, segments = m.points.length - 1) {
  if (!m.bulges) return;
  const bulges = m.bulges.slice(0, Math.max(0, segments));
  m.bulges = bulges.some(Boolean) ? bulges : undefined;
}

/** The bulge Convert to Arc gives a segment. */
const DEFAULT_BULGE = 0.4;

/** The number of segments of a markup (the closing one included for outlines). */
function edgeCount(m: Markup): number {
  return TYPE_INFO[m.type].closed && m.points.length > 2 ? m.points.length : m.points.length - 1;
}

/** Maps a flat handle index past `m.points` to the cutout ring and vertex it belongs to, or null for outer handles. */
function holeVertexAt(m: Markup, index: number): { hole: number; vertex: number } | null {
  if (index < m.points.length || !m.holes?.length) return null;
  let offset = m.points.length;
  for (let h = 0; h < m.holes.length; h++) {
    const len = m.holes[h]!.length;
    if (index < offset + len) return { hole: h, vertex: index - offset };
    offset += len;
  }
  return null;
}

/** Flat handle index (matching `handlePositions`) of vertex `vertex` in cutout `hole`. */
function holeHandleIndex(m: Markup, hole: number, vertex: number): number {
  let offset = m.points.length;
  for (let h = 0; h < hole; h++) offset += m.holes?.[h]?.length ?? 0;
  return offset + vertex;
}

/** A markup's `holeBulges` with one cutout's bulges replaced (undefined when no cutout has any curved edge). */
function withHoleBulgeList(m: Markup, hole: number, bulges: number[]): Partial<Markup> {
  const count = m.holes?.length ?? 0;
  const out = Array.from({ length: count }, (_, i) => (i === hole ? (bulges.some(Boolean) ? bulges : null) : (m.holeBulges?.[i] ?? null)));
  return { holeBulges: out.some(Boolean) ? out : undefined };
}

/** A markup's `bulges` or `holeBulges` patch with one segment's bulge changed. */
function withRingBulge(m: Markup, segment: number, bulge: number, hole?: number): Partial<Markup> {
  if (hole === undefined) {
    const patch: Partial<Markup> = { bulges: withBulge(m, segment, bulge) };
    if (m.curves?.length && m.points.length >= 2) {
      const p = m.points[segment]!;
      const q = m.points[(segment + 1) % m.points.length]!;
      const curves = m.curves.map((c, i): CubicCurve | null => (i === segment ? (bulge ? bulgeToCubic(p, q, bulge) : null) : c));
      patch.curves = curves.some(Boolean) ? curves : undefined;
    }
    return patch;
  }
  const ring = m.holes?.[hole];
  if (!ring?.length) return {};
  const cur = m.holeBulges?.[hole];
  const out = Array.from({ length: ring.length }, (_, i) => (i === segment ? bulge : (cur?.[i] ?? 0)));
  return withHoleBulgeList(m, hole, out);
}

/** The segment nearest a point within `tol`, where along it (0 to 1, by angle on an arc), and the point of the curve there. */
function segmentHit(m: Markup, p: Point, tol: number): { segment: number; t: number; at: Point; hole?: number } | null {
  let best: { hole?: number; segment: number; t: number; d: number } | null = null;
  const scan = (ring: readonly Point[], edges: number, bulges: readonly number[] | null | undefined, hole?: number) => {
    const n = ring.length;
    for (let i = 0; i < edges; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      const path: Point[] = [a, ...arcPoints(a, b, bulges?.[i] ?? 0, 48)];
      for (let k = 0; k + 1 < path.length; k++) {
        const [x0, y0] = path[k]!;
        const [x1, y1] = path[k + 1]!;
        const len2 = (x1 - x0) ** 2 + (y1 - y0) ** 2;
        const s = len2 ? Math.max(0, Math.min(1, ((p[0] - x0) * (x1 - x0) + (p[1] - y0) * (y1 - y0)) / len2)) : 0;
        const d = Math.hypot(p[0] - (x0 + (x1 - x0) * s), p[1] - (y0 + (y1 - y0) * s));
        if (d <= tol && (!best || d < best.d)) best = { ...(hole !== undefined ? { hole } : {}), segment: i, t: (k + s) / (path.length - 1), d };
      }
    }
  };
  scan(m.points, edgeCount(m), m.bulges);
  (m.holes ?? []).forEach((h, hi) => {
    if (h.length >= 2) scan(h, h.length > 2 ? h.length : h.length - 1, m.holeBulges?.[hi], hi);
  });
  if (!best) return null;
  const hit = best as { hole?: number; segment: number; t: number; d: number };
  const t = Math.max(0.05, Math.min(0.95, hit.t));
  const ring = hit.hole !== undefined ? m.holes![hit.hole]! : m.points;
  const bulges = hit.hole !== undefined ? m.holeBulges?.[hit.hole] : m.bulges;
  const a = ring[hit.segment]!;
  const b = ring[(hit.segment + 1) % ring.length]!;
  return { ...(hit.hole !== undefined ? { hole: hit.hole } : {}), segment: hit.segment, t, at: arcSplit(a, b, bulges?.[hit.segment] ?? 0, t).at };
}

/** A markup's edits when a vertex is added at a segment hit: the segment becomes two (halves of the same arc if curved). */
function insertVertex(m: Markup, hit: { segment: number; t: number; at: Point; hole?: number }): Partial<Markup> {
  if (hit.hole !== undefined && m.holes?.[hit.hole]) {
    const ring = m.holes[hit.hole]!;
    const n = ring.length;
    const e = hit.segment;
    const cur = m.holeBulges?.[hit.hole];
    const { first, second } = arcSplit(ring[e]!, ring[(e + 1) % n]!, cur?.[e] ?? 0, hit.t);
    const nextRing = [...ring];
    nextRing.splice(e + 1, 0, hit.at);
    const holes = m.holes.map((h, i) => (i === hit.hole ? nextRing : h));
    const bulges = Array.from({ length: n }, (_, i) => cur?.[i] ?? 0);
    bulges.splice(e, 1, first, second);
    return { holes, ...withHoleBulgeList(m, hit.hole, bulges) };
  }
  const n = m.points.length;
  const e = hit.segment;
  const { first, second } = arcSplit(m.points[e]!, m.points[(e + 1) % n]!, m.bulges?.[e] ?? 0, hit.t);
  const points = [...m.points];
  points.splice(e + 1, 0, hit.at);
  const bulges = Array.from({ length: edgeCount(m) }, (_, i) => m.bulges?.[i] ?? 0);
  bulges.splice(e, 1, first, second);
  return { points, bulges: bulges.some(Boolean) ? bulges : undefined, ...segmentShiftsEdit(m, e, 1, 2) };
}

/** A markup's edits when a vertex is removed: the two segments meeting there become one straight one. */
function removeVertex(m: Markup, index: number): Partial<Markup> {
  const hv = holeVertexAt(m, index);
  if (hv && m.holes?.[hv.hole]) {
    const ring = m.holes[hv.hole]!;
    const n = ring.length;
    const cur = m.holeBulges?.[hv.hole];
    const bulges = Array.from({ length: n }, (_, i) => cur?.[i] ?? 0);
    bulges[(hv.vertex - 1 + n) % n] = 0;
    bulges.splice(hv.vertex, 1);
    const holes = m.holes.map((h, i) => (i === hv.hole ? h.filter((_, j) => j !== hv.vertex) : h));
    return { holes, ...withHoleBulgeList(m, hv.hole, bulges) };
  }
  const n = m.points.length;
  const closed = TYPE_INFO[m.type].closed && n > 2;
  const bulges = Array.from({ length: edgeCount(m) }, (_, i) => m.bulges?.[i] ?? 0);
  if (!closed && index === 0) bulges.splice(0, 1);
  else if (!closed && index === n - 1) bulges.splice(n - 2, 1);
  else {
    bulges[(index - 1 + n) % n] = 0;
    bulges.splice(index, 1);
  }
  // A polylength (open): an end vertex takes its one segment with it; one between merges its two.
  const shifts = index === 0 ? segmentShiftsEdit(m, 0, 1, 0) : index === n - 1 ? segmentShiftsEdit(m, n - 2, 1, 0) : segmentShiftsEdit(m, index - 1, 2, 1);
  return { points: m.points.filter((_, i) => i !== index), bulges: bulges.some(Boolean) ? bulges : undefined, ...shifts };
}

/** A markup's bulges with one segment's changed (all straight is none at all). */
function withBulge(m: Markup, segment: number, bulge: number): number[] | undefined {
  const edges = TYPE_INFO[m.type].closed ? m.points.length : m.points.length - 1;
  const out = Array.from({ length: edges }, (_, i) => (i === segment ? bulge : (m.bulges?.[i] ?? 0)));
  return out.some(Boolean) ? out : undefined;
}

/** Where a vertex can be added: the middle of each edge (closing edge and cutout edges included for outlines). */
function midpoints(m: Markup): { index: number; at: Point; hole?: number }[] {
  if (!canEditVertices(m) || m.points.length < 2) return [];
  const out: { index: number; at: Point; hole?: number }[] = [];
  const pushRing = (ring: readonly Point[], edges: number, bulges: readonly number[] | null | undefined, hole?: number) => {
    const n = ring.length;
    for (let i = 0; i < edges; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      // On a curved segment the knob sits on the arc: the chord's middle moved out by the sagitta.
      const bulge = bulges?.[i] ?? 0;
      const c = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const h = (bulge * c) / 2;
      out.push({ ...(hole !== undefined ? { hole } : {}), index: i + 1, at: [(a[0] + b[0]) / 2 + ((b[1] - a[1]) / c) * h, (a[1] + b[1]) / 2 - ((b[0] - a[0]) / c) * h] });
    }
  };
  const n = m.points.length;
  pushRing(m.points, TYPE_INFO[m.type].closed && n > 2 ? n : n - 1, m.bulges);
  (m.holes ?? []).forEach((h, hi) => {
    if (h.length >= 2) pushRing(h, h.length > 2 ? h.length : h.length - 1, m.holeBulges?.[hi], hi);
  });
  return out;
}

/** A markup's `curves` or `holeCurves` patch with one cubic Bézier control handle moved to `point`. */
function withCurveHandle(m: Markup, segment: number, end: 0 | 1, point: Point, hole?: number): Partial<Markup> {
  const updateList = (
    pts: readonly Point[],
    list: readonly (CubicCurve | null)[] | null | undefined,
    bulges: readonly number[] | null | undefined,
    closed: boolean,
  ): (CubicCurve | null)[] => {
    const segs = closed ? pts.length : pts.length - 1;
    return Array.from({ length: segs }, (_, i): CubicCurve | null => {
      const p = pts[i]!;
      const q = pts[(i + 1) % pts.length]!;
      const cur = list?.[i] ?? (bulges?.[i] ? bulgeToCubic(p, q, bulges[i]!) : null);
      if (i !== segment) return cur;
      const next: CubicCurve = cur ? [cur[0], cur[1]] : [p, q];
      next[end] = point;
      return next;
    });
  };
  if (hole !== undefined) {
    const ring = m.holes?.[hole];
    if (!ring?.length) return {};
    const next = updateList(ring, m.holeCurves?.[hole], m.holeBulges?.[hole], true);
    const holeCurves = (m.holes ?? []).map((_, i) => (i === hole ? next : (m.holeCurves?.[i] ?? null)));
    return { holeCurves };
  }
  const closed = m.type !== 'polyline' && m.type !== 'polylength' && m.type !== 'connector';
  const curves = updateList(m.points, m.curves, m.bulges, closed);
  const seg = curves[segment];
  // Keep `bulges` roughly synced when present so live measurement readouts update while dragging.
  let bulgesPatch: Partial<Markup> = {};
  if (m.bulges && seg && m.points.length >= 2) {
    const p = m.points[segment]!;
    const q = m.points[(segment + 1) % m.points.length]!;
    const mid: Point = [
      (p[0] + 3 * seg[0][0] + 3 * seg[1][0] + q[0]) / 8,
      (p[1] + 3 * seg[0][1] + 3 * seg[1][1] + q[1]) / 8,
    ];
    bulgesPatch = { bulges: withBulge(m, segment, bulgeThrough(p, q, mid)) };
  }
  return { curves, ...bulgesPatch };
}

/** Patch for dragging handle `index` to `point`: updates `holes` for cutout grips, `points` otherwise. */
function handlePatch(m: Markup, index: number, point: Point, defaultLanding = CALLOUT_LANDING_PX, linkedIndices?: readonly number[]): Partial<Markup> {
  const hv = holeVertexAt(m, index);
  if (hv && m.holes?.[hv.hole]) {
    const oldPt = m.holes[hv.hole]![hv.vertex];
    const holes = m.holes.map((h, i) => (i === hv.hole ? h.map((q, j) => (j === hv.vertex ? point : q)) : h));
    const hc = m.holeCurves?.[hv.hole];
    if (!hc?.some(Boolean) || !oldPt) return { holes };
    const [dx, dy] = [point[0] - oldPt[0], point[1] - oldPt[1]];
    const n = m.holes[hv.hole]!.length;
    const shifted = hc.map((c, seg): CubicCurve | null => {
      if (!c) return null;
      let [c1, c2] = c;
      if (seg === hv.vertex) c1 = [c1[0] + dx, c1[1] + dy];
      if ((seg + 1) % n === hv.vertex) c2 = [c2[0] + dx, c2[1] + dy];
      return [c1, c2];
    });
    const holeCurves = m.holes.map((_, i) => (i === hv.hole ? shifted : (m.holeCurves?.[i] ?? null)));
    return { holes, holeCurves };
  }
  const points = handleEdit(m, index, point, defaultLanding, linkedIndices);
  if (m.curves?.some(Boolean) && index < m.points.length && m.points[index]) {
    const [dx, dy] = [point[0] - m.points[index]![0], point[1] - m.points[index]![1]];
    const n = m.points.length;
    const closed = m.type !== 'polyline' && m.type !== 'polylength' && m.type !== 'connector';
    const curves = m.curves.map((c, seg): CubicCurve | null => {
      if (!c) return null;
      let [c1, c2] = c;
      if (seg === index) c1 = [c1[0] + dx, c1[1] + dy];
      if ((closed ? (seg + 1) % n : seg + 1) === index) c2 = [c2[0] + dx, c2[1] + dy];
      return [c1, c2];
    });
    return { points, curves };
  }
  // A three-point arc edited by hand starts over: the rotate grip's turn (`pointsTurn`) described the old points'
  // box, not these, so it is forgotten and the grip returns above the arc as on a freshly drawn one.
  if (TURNED_BY_POINTS.has(m.type)) return { points, pointsTurn: undefined };
  return { points };
}

/**
 * A markup's points after dragging handle `index` to `point`. A box's corner handles move two of its
 * edges, its edge handles one; whichever it is, the handle across from it stays where it is on the
 * page, rotated box or not.
 */
function handleEdit(m: Markup, index: number, point: Point, defaultLanding = CALLOUT_LANDING_PX, linkedIndices?: readonly number[]): Point[] {
  const points = [...m.points];
  if (m.type === 'callout' && points.length >= 4 && m.rotation) {
    // A turned callout: the edit in its box's own frame (the pointer turned back first).
    const c0 = rotationCentre(m);
    const edited = handleEdit({ ...m, rotation: 0 }, index, rotatePoint(point, c0, -m.rotation), defaultLanding, linkedIndices);
    if (!(index === 2 || index === 3 || index >= points.length)) return edited;
    // A box handle: the handle across from it stays where it was on the page, and so do the leaders.
    const n = points.length;
    const bi = index === 2 ? 0 : index === 3 ? 1 : index - n + 2;
    const opposite = BOX_OPPOSITE[bi]!;
    const across = handlePositions({ ...m, points: edited, rotation: 0 })[opposite < 2 ? 2 + opposite : n + opposite - 2]!;
    const anchor = rotatePoint(across, c0, m.rotation);
    const c1 = rotationCentre({ type: m.type, points: edited });
    const off = rotatePoint(across, c1, m.rotation);
    const [dx, dy] = [anchor[0] - off[0], anchor[1] - off[1]];
    const shifted = edited.map((q, i): Point => (i === 2 || i === 3 ? [q[0] + dx, q[1] + dy] : q));
    return calloutLeadersKept(m, shifted);
  }
  if (m.type === 'callout' && points.length >= 4) {
    // Box corner or edge-midpoint handle (indices 2, 3, or appended beyond m.points).
    if (index === 2 || index === 3 || index >= points.length) {
      const bi = index === 2 ? 0 : index === 3 ? 1 : index - points.length + 2;
      const [a, b] = [points[2]!, points[3]!];
      let [ax, ay, bx, by] = [a[0], a[1], b[0], b[1]];
      switch (bi) {
        case 0: [ax, ay] = point; break;
        case 1: [bx, by] = point; break;
        case 2: [bx, ay] = point; break;
        case 3: [ax, by] = point; break;
        case 4: ay = point[1]; break;
        case 5: by = point[1]; break;
        case 6: ax = point[0]; break;
        default: bx = point[0];
      }
      points[2] = [ax, ay];
      points[3] = [bx, by];
      return points;
    }
    // Arrow tip handle: move the tip and re-attach its knee to the facing side if it crossed sides.
    if (isCalloutTip(index) && index + 1 < points.length) {
      points[index] = point;
      const box = boundsOf(points.slice(2, 4));
      points[index + 1] = calloutRelocateKneeForTip(point, points[index + 1]!, box, defaultLanding);
      return points;
    }
    // Leader knee handle: move it along with any other knees stacked at the same position.
    if (isCalloutKnee(index)) {
      points[index] = point;
      if (linkedIndices) {
        for (const k of linkedIndices) if (k < points.length) points[k] = point;
      }
      return points;
    }
    points[index] = point;
    return points;
  }
  if (TYPE_INFO[m.type].handles !== 'box' || points.length !== 2) {
    if (!m.rotation || TYPE_INFO[m.type].handles !== 'ends' || points.length !== 2) {
      points[index] = point;
      return points;
    }
    const other = rotatePoint(points[1 - index]!, rotationCentre(m), m.rotation);
    const centre: Point = [(other[0] + point[0]) / 2, (other[1] + point[1]) / 2];
    points[index] = rotatePoint(point, centre, -m.rotation);
    points[1 - index] = rotatePoint(other, centre, -m.rotation);
    return points;
  }
  // The edit in the box's own frame (a rotated box's pointer position turned back first).
  const c0 = rotationCentre(m);
  const u = m.rotation ? rotatePoint(point, c0, -m.rotation) : point;
  const [a, b] = [points[0]!, points[1]!];
  let [ax, ay, bx, by] = [a[0], a[1], b[0], b[1]];
  switch (index) {
    case 0: [ax, ay] = u; break;
    case 1: [bx, by] = u; break;
    case 2: [bx, ay] = u; break;
    case 3: [ax, by] = u; break;
    case 4: ay = u[1]; break;
    case 5: by = u[1]; break;
    case 6: ax = u[0]; break;
    default: bx = u[0];
  }
  const edited: Point[] = [[ax, ay], [bx, by]];
  if (!m.rotation) return edited;
  // The turned box keeps the handle across from the one dragged where it was on the page.
  const across = handlePositions({ ...m, points: edited, rotation: 0 })[BOX_OPPOSITE[index]!]!;
  const anchor = rotatePoint(across, c0, m.rotation);
  const c1 = rotationCentre({ type: m.type, points: edited });
  // Its new centre sits where the anchor is, plus its offset from the handle across, turned.
  const [ox, oy] = rotatePoint([c1[0] - across[0], c1[1] - across[1]], [0, 0], m.rotation);
  return edited.map((q): Point => [q[0] + anchor[0] + ox - c1[0], q[1] + anchor[1] + oy - c1[1]]);
}

/**
 * Whether dragging a corner grip of `m` keeps its width / height ratio. Pictures, signatures and
 * stamps hold it unless Shift is down; every other box is free unless Shift is down.
 */
function lockedRatio(m: Markup, shift: boolean): boolean {
  if (TYPE_INFO[m.type].handles !== 'box' || m.points.length !== 2) return false;
  const fixed = m.type === 'image' || m.type === 'signature' || m.type === 'stamp';
  return fixed !== shift;
}

/** `point`, dragged from corner `index` of box `m`, moved onto the box's ratio (in its own frame, if turned). */
function cornerKeepingAspect(m: Markup, index: number, point: Point): Point {
  const [a, b] = [m.points[0]!, m.points[1]!];
  const w = Math.abs(b[0] - a[0]);
  const h = Math.abs(b[1] - a[1]);
  if (!w || !h) return point;
  const c0 = rotationCentre(m);
  const u = m.rotation ? rotatePoint(point, c0, -m.rotation) : point;
  const across = handlePositions({ ...m, rotation: 0 })[BOX_OPPOSITE[index]!]!;
  // The pointer projected onto the diagonal from the corner across, so the size follows it in any direction.
  const corner = handlePositions({ ...m, rotation: 0 })[index]!;
  const dx = corner[0] - across[0];
  const dy = corner[1] - across[1];
  const t = ((u[0] - across[0]) * dx + (u[1] - across[1]) * dy) / (dx * dx + dy * dy);
  const locked: Point = [across[0] + t * dx, across[1] + t * dy];
  return m.rotation ? rotatePoint(locked, c0, m.rotation) : locked;
}

/** A callout's points with everything but the arrow tips (the knee and the box) moved by (dx, dy). For Cloud+, the primary leader slides around `cloud` to the nearest point. */
function calloutBoxMoved(
  m: Pick<Markup, 'type' | 'points' | 'rotation'>,
  dx: number,
  dy: number,
  defaultLanding = CALLOUT_LANDING_PX,
  cloud?: Pick<Markup, 'type' | 'points' | 'rotation'> | null,
): Point[] {
  const moved = m.points.map((q, i): Point => (isCalloutTip(i) ? q : [q[0] + dx, q[1] + dy]));
  // A turned callout's points are in its box's frame, which moved with the box: its tips are put back
  // where they were on the page (the knees and box move by (dx, dy) on the page either way).
  const kept = m.rotation ? calloutLeadersKept(m, moved) : moved;
  const next = moved.map((q, i) => (isCalloutTip(i) ? kept[i]! : q));
  if (next.length < 4) return next;
  const box = boundsOf(next.slice(2, 4));
  if (cloud) {
    const boxCenter: Point = [box.x + box.w / 2, box.y + box.h / 2];
    const approxTip = nearestPointOnCloud(cloud, boxCenter);
    const knee = calloutRelocateKneeForTip(approxTip, next[1]!, box, defaultLanding);
    next[1] = knee;
    next[0] = nearestPointOnCloud(cloud, knee);
  } else {
    next[1] = calloutRelocateKneeForTip(next[0]!, next[1]!, box, defaultLanding);
  }
  for (let i = 4; i + 1 < next.length; i += 2) {
    next[i + 1] = calloutRelocateKneeForTip(next[i]!, next[i + 1]!, box, defaultLanding);
  }
  return next;
}

/** How much a separate Y scale stretches the page up it, relative to across it (1 without one). */
function yStretchOf(scale: { metersPerPoint: number; yMetersPerPoint?: number } | undefined): number {
  const y = scale?.yMetersPerPoint;
  return scale && y !== undefined && y > 0 && scale.metersPerPoint > 0 ? y / scale.metersPerPoint : 1;
}

/** A measurement's style with its total's label (`segment` undefined) or one segment's label dragged by `shift` (none left unset). */
function labelShifted(m: Markup, segment: number | undefined, shift: [number, number]): MarkupStyle {
  const { labelShift: _s, segmentLabelShifts: _ss, ...rest } = m.style;
  const moved = !!(shift[0] || shift[1]);
  if (segment === undefined) return { ...rest, ...(moved ? { labelShift: shift } : {}), ...(m.style.segmentLabelShifts ? { segmentLabelShifts: m.style.segmentLabelShifts } : {}) };
  const segments = Array.from({ length: segmentCount(m) }, (_, i) => (i === segment ? (moved ? shift : null) : (m.style.segmentLabelShifts?.[i] ?? null)));
  return { ...rest, ...(m.style.labelShift ? { labelShift: m.style.labelShift } : {}), ...(segments.some(Boolean) ? { segmentLabelShifts: segments } : {}) };
}

/**
 * A polylength's edit to its per-segment dragged labels when `remove` segments from `at` become `parts`
 * new ones (whose labels sit back on them): none when it has no dragged segment labels.
 */
function segmentShiftsEdit(m: Markup, at: number, remove: number, parts: number): Partial<Markup> {
  const shifts = m.style.segmentLabelShifts;
  if (m.type !== 'polylength' || shifts?.length !== m.points.length - 1) return {};
  const next = [...shifts];
  next.splice(at, remove, ...Array.from({ length: parts }, () => null));
  const { segmentLabelShifts: _s, ...rest } = m.style;
  return { style: next.some(Boolean) ? { ...rest, segmentLabelShifts: next } : rest };
}

/** A markup still being drawn: a measurement without its labels until it is finished, when Preferences say so. */
function unfinishedLook(m: Markup): Markup {
  return isMeasureKind(m.type) && m.type !== 'manual' && !settings.get().measureLabelsWhileDrawing ? { ...m, style: { ...m.style, showLabel: false } } : m;
}

/** A Length or Dimension's style with its text dragged or turned (zero offsets and turns left unset). */
function labelStyled(m: Markup, g: Extract<Gesture, { kind: 'label' | 'labelRotate' }>): MarkupStyle {
  const { leader: _l, labelOffset: _o, labelRotation: _r, ...rest } = m.style;
  const leader = g.kind === 'label' ? g.leader : m.style.leader;
  const along = g.kind === 'label' ? g.along : m.style.labelOffset;
  const turn = g.kind === 'labelRotate' ? g.angle : m.style.labelRotation;
  return { ...rest, ...(leader ? { leader } : {}), ...(along ? { labelOffset: along } : {}), ...(turn ? { labelRotation: turn } : {}) };
}

function toPoint(pt: PagePoint): Point {
  return [pt[0], pt[1]];
}

/** The far corner of the largest box of this aspect (width / height) inside the box from `a` to `b`. */
function fitAspect(a: Point, b: Point, aspect: number): Point {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const w = Math.min(Math.abs(dx), Math.abs(dy) * aspect);
  return [a[0] + Math.sign(dx || 1) * w, a[1] + Math.sign(dy || 1) * (w / aspect)];
}

/** A box moved onto the page, and shrunk about its middle (keeping its shape) first if it is larger than the page. */
function boxOnPage([a, b]: [Point, Point], page: { width: number; height: number }): [Point, Point] {
  let w = Math.abs(b[0] - a[0]);
  let h = Math.abs(b[1] - a[1]);
  const shrink = Math.min(1, page.width / (w || 1), page.height / (h || 1));
  w *= shrink;
  h *= shrink;
  const cx = (a[0] + b[0]) / 2;
  const cy = (a[1] + b[1]) / 2;
  const x = Math.min(Math.max(cx - w / 2, 0), page.width - w);
  const y = Math.min(Math.max(cy - h / 2, 0), page.height - h);
  return [[x, y], [x + w, y + h]];
}

/** Second corner of a box from `a` toward `b` with width / height = `aspect`. */
function keepAspect(a: Point, b: Point, aspect: number): Point {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const w = Math.max(Math.abs(dx), Math.abs(dy) * aspect);
  return [a[0] + Math.sign(dx || 1) * w, a[1] + Math.sign(dy || 1) * (w / aspect)];
}

/** Shift-constrain: 45° steps for lines, squares/circles for boxes. */
function constrain(type: MarkupType, a: Point, b: Point): Point {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  if (type === 'rect' || type === 'ellipse' || type === 'cloud' || type === 'text') {
    const s = Math.max(Math.abs(dx), Math.abs(dy));
    return [a[0] + Math.sign(dx || 1) * s, a[1] + Math.sign(dy || 1) * s];
  }
  const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const len = Math.hypot(dx, dy);
  return [a[0] + Math.cos(angle) * len, a[1] + Math.sin(angle) * len];
}

const TOOL_STYLES_KEY = 'nb-tool-styles';
const TOOL_DEFAULTS_KEY = 'nb-tool-defaults';

/** A text highlight shares the Highlight tool's defaults. */
const defaultTypeFor = (type: MarkupType): MarkupType => (type === 'textHighlight' ? 'highlighter' : type);

/** Tool defaults the user customized, remembered per browser. */
function loadToolStyles(): Record<MarkupType, MarkupStyle> {
  const styles = { ...DEFAULT_STYLES };
  try {
    const saved = JSON.parse(localStorage.getItem(TOOL_STYLES_KEY) ?? '{}') as Partial<Record<MarkupType, MarkupStyle>>;
    for (const type of Object.keys(styles) as MarkupType[]) {
      const s = saved[type];
      if (s && typeof s.stroke === 'string' && typeof s.width === 'number') styles[type] = s;
    }
  } catch {
    // Storage unavailable or corrupt: built-in defaults.
  }
  return styles;
}

function saveToolStyles(styles: Readonly<Record<MarkupType, MarkupStyle>>) {
  try {
    localStorage.setItem(TOOL_STYLES_KEY, JSON.stringify(styles));
  } catch {
    // Not persisted; the defaults still apply for this session.
  }
}

/** Per-tool metadata defaults (subject, label, layer, assembly) remembered per browser. */
function loadToolDefaults(): Partial<Record<MarkupType, ToolDefaults>> {
  const out: Partial<Record<MarkupType, ToolDefaults>> = {};
  try {
    const saved = JSON.parse(localStorage.getItem(TOOL_DEFAULTS_KEY) ?? '{}') as Record<string, unknown>;
    if (!saved || typeof saved !== 'object') return out;
    for (const type of Object.keys(DEFAULT_STYLES) as MarkupType[]) {
      const raw = saved[type];
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const meta: ToolDefaults = {};
      if (typeof r.subject === 'string' && r.subject.trim()) meta.subject = r.subject.trim();
      if (typeof r.label === 'string' && r.label.trim()) meta.label = r.label.trim();
      if (typeof r.layer === 'string' && r.layer) meta.layer = r.layer;
      if (typeof r.assemblyId === 'string' && r.assemblyId) {
        meta.assemblyId = r.assemblyId;
        if (r.assemblyInputs && typeof r.assemblyInputs === 'object') {
          const inputs: Record<string, number> = {};
          for (const [k, v] of Object.entries(r.assemblyInputs as Record<string, unknown>)) {
            if (typeof v === 'number' && Number.isFinite(v)) inputs[k] = v;
          }
          if (Object.keys(inputs).length) meta.assemblyInputs = inputs;
        }
      }
      if (r.measureUnit && typeof r.measureUnit === 'object') {
        const mu = r.measureUnit as Record<string, unknown>;
        const outMu: MeasureUnitOverride = {};
        if (typeof mu.unit === 'string') outMu.unit = mu.unit as MeasureUnitOverride['unit'];
        if (typeof mu.feetInches === 'boolean') outMu.feetInches = mu.feetInches;
        if (typeof mu.precision === 'number' && Number.isFinite(mu.precision)) outMu.precision = mu.precision;
        if (typeof mu.areaUnit === 'string') outMu.areaUnit = mu.areaUnit as MeasureUnitOverride['areaUnit'];
        if (typeof mu.areaPrecision === 'number' && Number.isFinite(mu.areaPrecision)) outMu.areaPrecision = mu.areaPrecision;
        if (typeof mu.volumeUnit === 'string') outMu.volumeUnit = mu.volumeUnit as MeasureUnitOverride['volumeUnit'];
        if (typeof mu.volumePrecision === 'number' && Number.isFinite(mu.volumePrecision)) outMu.volumePrecision = mu.volumePrecision;
        if (Object.keys(outMu).length) meta.measureUnit = outMu;
      }
      if (Object.keys(meta).length) out[type] = meta;
    }
  } catch {
    // Storage unavailable or corrupt: empty defaults.
  }
  return out;
}

function saveToolDefaults(defaults: Readonly<Partial<Record<MarkupType, ToolDefaults>>>) {
  try {
    localStorage.setItem(TOOL_DEFAULTS_KEY, JSON.stringify(defaults));
  } catch {
    // Not persisted; the defaults still apply for this session.
  }
}

/** `style` with `patch` applied; a key patched to undefined is removed (back to its default). */
function mergeStyle(style: MarkupStyle, patch: Partial<MarkupStyle>): MarkupStyle {
  const out: Record<string, unknown> = { ...style, ...patch };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out as unknown as MarkupStyle;
}

const isCellStyleKey = (key: string): key is (typeof CELL_STYLE_KEYS)[number] => (CELL_STYLE_KEYS as readonly string[]).includes(key);

/**
 * What changing a whole table's text style does to its cells: ones that had their own setting for it
 * lose that, so the change shows on every cell.
 */
function tableOwnStyleCleared(m: Markup, patch: Partial<MarkupStyle>): Partial<Markup> {
  if (m.type !== 'table' || !m.table?.formats) return {};
  const keys = Object.keys(patch).filter(isCellStyleKey);
  return keys.length ? { table: clearTableFormats(m, keys) } : {};
}

/** The non-printing dotted grid, `spacing` points apart; sparser when zoomed far out. */
function drawGrid(ctx: CanvasRenderingContext2D, size: { width: number; height: number } | null, spacing: number, zoom: number) {
  if (!size || spacing <= 0) return;
  // Keep dots at least 8 px apart on screen by skipping grid lines.
  const step = spacing * Math.max(1, Math.ceil(8 / (spacing * zoom)));
  const r = 1 / zoom;
  ctx.save();
  ctx.fillStyle = 'rgba(59, 130, 246, 0.55)';
  const t = ctx.getTransform();
  // Only the visible part of the page.
  const inv = t.inverse();
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  const corners = [inv.transformPoint({ x: 0, y: 0 }), inv.transformPoint({ x: w, y: 0 }), inv.transformPoint({ x: 0, y: h }), inv.transformPoint({ x: w, y: h })];
  const x0 = Math.max(0, Math.min(...corners.map((c) => c.x)));
  const x1 = Math.min(size.width, Math.max(...corners.map((c) => c.x)));
  const y0 = Math.max(0, Math.min(...corners.map((c) => c.y)));
  const y1 = Math.min(size.height, Math.max(...corners.map((c) => c.y)));
  for (let x = Math.ceil(x0 / step) * step; x <= x1; x += step) {
    for (let y = Math.ceil(y0 / step) * step; y <= y1; y += step) ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  ctx.restore();
}

/** Dashed outline of a selection box or lasso being dragged. */
/** CAD Modify tools: the colour their previews are drawn in. */
const CAD_PREVIEW = '#2563eb';

/** Join: ends this close on screen count as meeting. */
const JOIN_PX = 3;

/** CAD tools whose clicks are points in space (snapped) once there is a selection to work on. */
const CAD_POINT_TOOLS: ReadonlySet<CadTool> = new Set<CadTool>(['move', 'copy', 'scale', 'mirror', 'rotateRef', 'align', 'arrayPolar']);

/** A CAD tool's guide: a thin dashed line through the points. */
function drawGuide(ctx: CanvasRenderingContext2D, path: readonly Point[], zoom: number) {
  if (path.length < 2) return;
  ctx.save();
  ctx.lineWidth = 1 / zoom;
  ctx.strokeStyle = CAD_PREVIEW;
  ctx.setLineDash([5 / zoom, 4 / zoom]);
  ctx.beginPath();
  path.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.stroke();
  ctx.restore();
}

/** A markup a click would pick: a soft, wide blue band along the lines it is drawn with (its box when it has none). */
function drawPickHighlight(ctx: CanvasRenderingContext2D, m: Markup, zoom: number) {
  let lines = edgesOf(m);
  if (!lines.length) {
    const b = markupBounds(m);
    lines = [[[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h], [b.x, b.y]]];
  }
  ctx.save();
  ctx.strokeStyle = 'rgba(37, 99, 235, 0.45)';
  ctx.lineWidth = Math.max(m.style.width, 0) + 6 / zoom;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  for (const line of lines) line.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.stroke();
  ctx.restore();
}

/** A point a CAD tool has picked: a small cross. */
function drawPickMark(ctx: CanvasRenderingContext2D, [x, y]: Point, zoom: number) {
  const r = 5 / zoom;
  ctx.save();
  ctx.lineWidth = 1.5 / zoom;
  ctx.strokeStyle = CAD_PREVIEW;
  ctx.beginPath();
  ctx.moveTo(x - r, y - r);
  ctx.lineTo(x + r, y + r);
  ctx.moveTo(x - r, y + r);
  ctx.lineTo(x + r, y - r);
  ctx.stroke();
  ctx.restore();
}

/** A box dragged right to left selects everything it touches (crossing); left to right, only what it encloses (window). */
function isCrossing(g: { start: Point; end: Point }): boolean {
  return g.end[0] < g.start[0];
}

/** A window selection draws a solid blue outline; a crossing one (or a lasso) a dashed green one. */
function drawSelectionOutline(ctx: CanvasRenderingContext2D, path: readonly Point[], zoom: number, crossing: boolean) {
  if (path.length < 2) return;
  ctx.save();
  ctx.lineWidth = 1 / zoom;
  ctx.strokeStyle = crossing ? '#16a34a' : '#3b82f6';
  ctx.fillStyle = crossing ? 'rgba(22, 163, 74, 0.10)' : 'rgba(59, 130, 246, 0.08)';
  ctx.setLineDash(crossing ? [4 / zoom, 3 / zoom] : []);
  ctx.beginPath();
  path.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/** Draw to Scale: the size of what is being drawn, in a tag beside the pointer at `to`. */
function drawSketchReadout(ctx: CanvasRenderingContext2D, text: string, to: Point, zoom: number) {
  const px = 1 / zoom;
  ctx.save();
  ctx.font = `${12 * px}px system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + 12 * px;
  const h = 20 * px;
  const x = to[0] + 14 * px;
  const y = to[1] + 18 * px;
  ctx.fillStyle = 'rgba(17, 24, 39, 0.85)';
  ctx.beginPath();
  ctx.roundRect(x, y - h / 2, w, h, 4 * px);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.fillText(text, x + 6 * px, y);
  ctx.restore();
}

/** Scale to Length: the factor its points give (the new length over the reference), or null before there is one. */
function scaleFactor(g: Extract<Gesture, { kind: 'scaleRef' }>): number | null {
  const [a, b] = g.ref;
  const target = g.target.length === 2 ? g.target : g.target.length === 1 && g.hover ? [g.target[0]!, g.hover] : null;
  if (g.stage !== 'target' || !a || !b || !target) return null;
  const ref = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const len = Math.hypot(target[1]![0] - target[0]![0], target[1]![1] - target[0]![1]);
  return ref > 0 && len > 0 ? len / ref : null;
}

/** A Scale to Length line: dashed between its points, with a dot on each. */
function drawScaleLine(ctx: CanvasRenderingContext2D, points: readonly Point[], colour: string, zoom: number) {
  if (!points.length) return;
  ctx.save();
  ctx.strokeStyle = colour;
  ctx.fillStyle = colour;
  ctx.lineWidth = 1.5 / zoom;
  ctx.setLineDash([6 / zoom, 4 / zoom]);
  ctx.beginPath();
  points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.stroke();
  for (const [x, y] of points) {
    ctx.beginPath();
    ctx.arc(x, y, 3 / zoom, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** Names of the snaps, shown beside the marker as AutoCAD does. */
const SNAP_NAMES = lazy((): Record<SnapKind, string> => ({
  endpoint: msg('Endpoint'),
  center: msg('Centre'),
  geocenter: msg('Geometric Centre'),
  intersection: msg('Intersection'),
  apparent: msg('Apparent Intersection'),
  midpoint: msg('Midpoint'),
  quadrant: msg('Quadrant'),
  perpendicular: msg('Perpendicular'),
  tangent: msg('Tangent'),
  nearest: msg('Nearest'),
}));

const PATH_NAMES = lazy((): Record<TrackPathKind, string> => ({ tracking: msg('Tracking'), polar: msg('Polar'), extension: msg('Extension'), parallel: msg('Parallel') }));

/** A snap's or tracking path's name in a small tag above and to the right of `at`. */
function drawSnapTip(ctx: CanvasRenderingContext2D, text: string, at: readonly number[], zoom: number) {
  const px = 1 / zoom;
  ctx.save();
  ctx.font = `${11 * px}px system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + 10 * px;
  const h = 18 * px;
  const x = at[0]! + 12 * px;
  const y = at[1]! - 16 * px;
  ctx.fillStyle = 'rgba(17, 24, 39, 0.85)';
  ctx.beginPath();
  ctx.roundRect(x, y - h / 2, w, h, 3 * px);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.fillText(text, x + 5 * px, y);
  ctx.restore();
}

/** Points picked up for tracking (a small +) and lines picked up for parallel (a // on the line). */
function drawAcquired(ctx: CanvasRenderingContext2D, points: readonly TrackPoint[], parallels: readonly { at: Point; dir: Point }[], zoom: number) {
  const s = 5 / zoom;
  ctx.save();
  ctx.strokeStyle = settings.get().snapColour;
  ctx.lineWidth = 1.5 / zoom;
  ctx.beginPath();
  for (const { point: [x, y] } of points) {
    ctx.moveTo(x - s, y);
    ctx.lineTo(x + s, y);
    ctx.moveTo(x, y - s);
    ctx.lineTo(x, y + s);
  }
  for (const { at, dir } of parallels) {
    for (const k of [-1, 1]) {
      // Two short strokes along the line, side by side across it.
      const ox = -dir[1] * k * s * 0.6;
      const oy = dir[0] * k * s * 0.6;
      ctx.moveTo(at[0] + ox - dir[0] * s, at[1] + oy - dir[1] * s);
      ctx.lineTo(at[0] + ox + dir[0] * s, at[1] + oy + dir[1] * s);
    }
  }
  ctx.stroke();
  ctx.restore();
}

/** The tracking paths the pointer is locked onto, dotted from their origins out past it, and an × where it lands. */
function drawTracked(ctx: CanvasRenderingContext2D, tracked: Tracked, zoom: number) {
  const reach = 4000 / zoom;
  const [x, y] = tracked.point;
  ctx.save();
  ctx.strokeStyle = settings.get().snapColour;
  ctx.lineWidth = 1 / zoom;
  ctx.setLineDash([2 / zoom, 4 / zoom]);
  ctx.beginPath();
  for (const { origin, dir } of tracked.paths) {
    // On from the origin through the pointer, whichever way along the path it lies.
    const way = (x - origin[0]) * dir[0] + (y - origin[1]) * dir[1] >= 0 ? 1 : -1;
    ctx.moveTo(origin[0], origin[1]);
    ctx.lineTo(x + dir[0] * way * reach, y + dir[1] * way * reach);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  const s = 4 / zoom;
  ctx.lineWidth = 1.5 / zoom;
  ctx.beginPath();
  ctx.moveTo(x - s, y - s);
  ctx.lineTo(x + s, y + s);
  ctx.moveTo(x + s, y - s);
  ctx.lineTo(x - s, y + s);
  ctx.stroke();
  ctx.restore();
}

/**
 * CAD-style snap glyphs: square = endpoint, X = intersection, boxed X = apparent intersection,
 * triangle = midpoint, ◇ = on line, ⊕ = centre, ◇ round a dot = quadrant, ⊛ = geometric centre,
 * right angle = perpendicular, circle under a line = tangent.
 */
function drawSnapIndicator(ctx: CanvasRenderingContext2D, snap: Snap, zoom: number) {
  const [x, y] = snap.point;
  const s = 6 / zoom;
  ctx.save();
  ctx.strokeStyle = settings.get().snapColour;
  ctx.lineWidth = 1.5 / zoom;
  ctx.beginPath();
  switch (snap.kind) {
    case 'endpoint':
      ctx.rect(x - s, y - s, s * 2, s * 2);
      break;
    case 'intersection':
      ctx.moveTo(x - s, y - s);
      ctx.lineTo(x + s, y + s);
      ctx.moveTo(x + s, y - s);
      ctx.lineTo(x - s, y + s);
      break;
    case 'center':
      ctx.arc(x, y, s, 0, Math.PI * 2);
      ctx.moveTo(x - s * 0.5, y);
      ctx.lineTo(x + s * 0.5, y);
      ctx.moveTo(x, y - s * 0.5);
      ctx.lineTo(x, y + s * 0.5);
      break;
    case 'quadrant':
      ctx.arc(x, y, s * 0.6, 0, Math.PI * 2);
      ctx.moveTo(x + s, y);
      ctx.lineTo(x, y + s);
      ctx.lineTo(x - s, y);
      ctx.lineTo(x, y - s);
      ctx.closePath();
      break;
    case 'geocenter':
      // A star of three crossing strokes in a circle.
      ctx.arc(x, y, s, 0, Math.PI * 2);
      for (const a of [0, Math.PI / 3, (2 * Math.PI) / 3]) {
        ctx.moveTo(x + Math.cos(a) * s * 0.6, y + Math.sin(a) * s * 0.6);
        ctx.lineTo(x - Math.cos(a) * s * 0.6, y - Math.sin(a) * s * 0.6);
      }
      break;
    case 'apparent':
      // An X in a box.
      ctx.rect(x - s, y - s, s * 2, s * 2);
      ctx.moveTo(x - s * 0.6, y - s * 0.6);
      ctx.lineTo(x + s * 0.6, y + s * 0.6);
      ctx.moveTo(x + s * 0.6, y - s * 0.6);
      ctx.lineTo(x - s * 0.6, y + s * 0.6);
      break;
    case 'perpendicular':
      // A right angle.
      ctx.moveTo(x - s, y - s);
      ctx.lineTo(x - s, y + s);
      ctx.lineTo(x + s, y + s);
      ctx.moveTo(x - s, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x, y + s);
      break;
    case 'tangent':
      // A circle with a line along its top.
      ctx.arc(x, y + s * 0.3, s * 0.7, 0, Math.PI * 2);
      ctx.moveTo(x - s, y - s * 0.4);
      ctx.lineTo(x + s, y - s * 0.4);
      break;
    case 'midpoint':
      ctx.moveTo(x, y - s);
      ctx.lineTo(x + s, y + s);
      ctx.lineTo(x - s, y + s);
      ctx.closePath();
      break;
    case 'nearest':
      ctx.moveTo(x, y - s);
      ctx.lineTo(x + s, y);
      ctx.lineTo(x, y + s);
      ctx.lineTo(x - s, y);
      ctx.closePath();
      break;
  }
  ctx.stroke();
  ctx.restore();
}

function sameSketch(a: SketchState | null, b: SketchState | null): boolean {
  if (!a || !b) return a === b;
  return a.mode === b.mode && a.type === b.type && a.pageIndex === b.pageIndex && a.from[0] === b.from[0] && a.from[1] === b.from[1];
}


/** Whether `p` lies inside the box `b`, edges included. */
function inBox(b: { x: number; y: number; w: number; h: number }, p: Point): boolean {
  return p[0] >= b.x && p[0] <= b.x + b.w && p[1] >= b.y && p[1] <= b.y + b.h;
}

/** A picture (as a data URL) turned over left to right or top to bottom; null if it cannot be decoded. */
async function mirrorDataUrl(dataUrl: string, axis: Axis): Promise<string | null> {
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx || !canvas.width || !canvas.height) return null;
  if (axis === 'horizontal') ctx.setTransform(-1, 0, 0, 1, canvas.width, 0);
  else ctx.setTransform(1, 0, 0, -1, 0, canvas.height);
  ctx.drawImage(img, 0, 0);
  return canvas.toDataURL(dataUrl.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png', 0.92);
}
