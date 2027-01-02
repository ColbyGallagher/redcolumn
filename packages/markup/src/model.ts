import { boxShapeOf, shapeVertices } from './boxShape.ts';
import { effectiveKind, expandArcs, isMeasureKind, type ManualQuantity, type MeasureKind, type MeasureProps, type Scale, type Slope } from '@nb/measure';
import { arcPoints } from './arc.ts';
import { TYPE_INFO } from './types.ts';
import type { StampContent } from './stamp';
import type { LinkAction } from './bookmarks';
import type { TableData } from './table';
import type { CustomLine } from './lineStyle';
import type { CountSymbol } from './countSymbol';
import type { TextSpan } from './textSpans';
import { lineEnds, type BlendMode, type FontFamily, type LineDash, type LineEnding, type HatchSpec, type StoredHatch, type TextAlign, type VerticalAlign } from './style.ts';

/** Point in page space: PDF points, origin at the top-left of the displayed (rotated) page, y down. */
export type Point = [x: number, y: number];

/** Cubic Bézier control points `[c1, c2]` for one segment from `points[i]` to `points[i + 1]`, in page space. */
export type CubicCurve = [Point, Point];

/** One draggable cubic Bézier control handle on a curved markup. */
export interface CurveHandle {
  segment: number;
  /** 0 = outgoing handle attached to segment start vertex; 1 = incoming handle attached to segment end vertex. */
  end: 0 | 1;
  anchor: Point;
  at: Point;
  hole?: number;
}

export type MarkupType =
  | 'line'
  | 'arrow'
  | 'polyline'
  | 'arc'
  | 'rect'
  | 'ellipse'
  | 'polygon'
  | 'cloud'
  | 'polygonCloud'
  | 'ellipticalArc'
  | 'pen'
  | 'highlighter'
  | 'textHighlight'
  | 'underline'
  | 'strikeout'
  | 'squiggly'
  | 'text'
  | 'callout'
  | 'typewriter'
  | 'note'
  | 'image'
  | 'signature'
  | 'stamp'
  | 'legend'
  | 'table'
  | 'hyperlink'
  | 'space'
  | 'redaction'
  | 'dimension'
  | 'attachment'
  | 'flag'
  | 'flagLabel'
  | 'replaceText'
  | 'flowShape'
  | 'connector'
  | MeasureKind;

/** Every markup type, in menu order. */
export const MARKUP_TYPES = Object.keys(TYPE_INFO) as MarkupType[];

export { isMeasureKind };

/** A markup's Label (Bluebeam's category field): a measurement keeps it in its `text`, any other markup in `label`. */
export const markupLabel = (m: Pick<Markup, 'type' | 'text' | 'label'>): string => ((isMeasureKind(m.type) ? m.text : m.label) ?? '').trim();
/** The measurement kind a markup counts as in totals and formulas: a manual quantity is the kind it was typed as. */
export const measureKindOf = (m: Pick<Markup, 'type' | 'manual'>): MeasureKind => (isMeasureKind(m.type) ? effectiveKind(m.type, m) : 'length');
/** The change that sets a markup's Label. */
export const labelPatch = (m: Pick<Markup, 'type'>, value: string): Partial<Markup> => {
  const v = value.trim() || undefined;
  return isMeasureKind(m.type) ? { text: v } : { label: v };
};

/** Markups whose content is typed text laid out in their box. */
export function isTextType(type: string): type is 'text' | 'callout' | 'typewriter' | 'flagLabel' | 'flowShape' {
  return TYPE_INFO[type as MarkupType]?.content === 'text';
}

/** Markups that draw a picture (`Markup.image`) in their box. */
export function isImageType(type: string): type is 'image' | 'signature' {
  return TYPE_INFO[type as MarkupType]?.content === 'image';
}

/** Markups drawn click by click (including measurements), and their point rules. */
export const CLICK_SHAPES: Partial<Record<MarkupType, { min: number; fixed?: number; closes?: boolean }>> = Object.fromEntries(
  MARKUP_TYPES.flatMap((t) => (TYPE_INFO[t].click ? [[t, TYPE_INFO[t].click]] : [])),
);

/** The shapes of a flowchart (Diagram tab), each drawn in its box with its text inside. */
export type FlowShapeKind = 'process' | 'decision' | 'terminator' | 'data' | 'document' | 'predefined' | 'preparation' | 'manualInput' | 'database' | 'circle';

/** A side of a shape's box, where a connector meets it. */
export type Side = 'top' | 'right' | 'bottom' | 'left';

/** One end of a connector glued to a shape: at the middle of `side`, or the side facing the other end when unset. */
export interface ConnectorEnd {
  id: string;
  side?: Side;
}

/** A person's approval of an AI takeoff proposal, kept on the measurement as the document's record of it. */
export interface TakeoffApproval {
  /** Who approved it. */
  by: string;
  at: number;
  /** The proposal it came from. */
  proposalId: string;
  /** The AI client that proposed it. */
  source: string;
  reasoning?: string;
  /** The assembly or a quantity was changed before approving. */
  edited?: boolean;
  /** The assembly the AI proposed, when the person approved another. */
  proposedAssemblyId?: string;
  /** How sure the AI said it was (0–1). */
  confidence?: number;
}

/** What a piece of evidence is, for the person checking an AI result against it. */
export type SourceKind = 'drawing' | 'legend' | 'schedule' | 'note' | 'specification' | 'layer' | 'symbol' | 'dimension' | 'other';

/** How an AI result was found: line work, pixels, PDF layers, the page's text, or the model's own reading. */
export type AiMethod = 'vector' | 'raster' | 'layer' | 'text' | 'llm';

/** Where in the document an AI result came from, so a person can check it there. */
export interface SourceRef {
  /** 0-based page index. */
  pageIndex: number;
  /** The part of the page, in PDF points (top-left origin, y down). */
  rect?: { x: number; y: number; w: number; h: number };
  /** What the source says: a legend entry, a note, a schedule row, a layer name. */
  text?: string;
  kind?: SourceKind;
}

/** A quantity an AI client expects, to check against what redcolumn works out. */
export interface ProposedQuantity {
  item: string;
  quantity: number;
  unit?: string;
}

/** What an AI-made markup was when the AI made it, so a person's changes show against it. */
export interface AiOriginal {
  points: Point[];
  subject?: string;
  text?: string;
  comment?: string;
  assemblyId?: string;
}

/**
 * A markup an AI client made through the assistant. While `status` is pending it is a draft: drawn
 * dashed, left out of quantities and reports, and saved hidden so other PDF viewers do not show
 * it. A person approves it (or rejects it, which takes it off the drawing) in Review AI Takeoff.
 */
export interface AiOrigin {
  /** The AI client's name. */
  source: string;
  at: number;
  status: 'pending' | 'approved';
  reasoning?: string;
  /** How sure the AI said it was (0–1). */
  confidence?: number;
  method?: AiMethod;
  sources?: SourceRef[];
  expected?: ProposedQuantity[];
  original: AiOriginal;
  /** Who approved it, and when. */
  review?: { by: string; at: number };
}

/** What a connector joins; its points are routed between them again whenever either moves. */
export interface ConnectorLinks {
  from?: ConnectorEnd;
  to?: ConnectorEnd;
  /** Right-angled bends (the default) or one straight line. */
  route?: 'elbow' | 'straight';
  /**
   * An elbow route set by hand (its segments dragged): kept as the shapes move while it still fits,
   * else the connector is routed again for the time being.
   */
  bends?: ManualRoute;
}

/**
 * A right-angled route by its segments: the first runs `first` (h across, v up and down) out of the
 * start, each next one turns, and `mids` are where the segments between the first and the last run
 * (a y for an across one, an x for an up-and-down one), measured from the start end so the route
 * moves with it. The first and last run through the ends.
 */
export interface ManualRoute {
  first: 'h' | 'v';
  mids: number[];
}

/** Count markers (Bluebeam's count styles). */
export type CountShape = 'circle' | 'check' | 'square' | 'diamond' | 'triangle' | 'cross';

/** CAD elevation marker styles (level triangle, target circle, arrow, filled flag). */
export type ElevationSymbol = 'triangle' | 'target' | 'arrow' | 'flag';

export const ELEVATION_SYMBOLS: readonly ElevationSymbol[] = ['triangle', 'target', 'arrow', 'flag'];

export type BoxShape = 'ellipse' | 'triangle' | 'hexagon';

export interface MarkupStyle {
  /** CSS hex color, e.g. `#ff0000`. */
  stroke: string;
  /** Fill color, or null for none. */
  fill: string | null;
  /** Line width in PDF points. */
  width: number;
  /** 0..1 */
  opacity: number;
  /** Line (outer border) opacity (0..1) multiplied with `opacity`; unset means 1. */
  strokeOpacity?: number;
  /** Font size in points (text markups). */
  fontSize?: number;
  /**
   * Radius in points of a cloud's arcs or a count's markers; set at creation so they look the
   * same size on screen whatever the zoom was.
   */
  arcRadius?: number;
  /** Clouds: arcs bulge inward rather than outward. */
  cloudInside?: boolean;
  /**
   * Clouds: Bluebeam's scallops, evenly spaced round the whole outline, each running a little past
   * the next to leave a hook. Set on clouds imported from Bluebeam; `arcRadius` is the arcs' radius.
   */
  cloudHooks?: boolean;
  /** Clouds: draw the outline with a straight line style instead of cloud bubbles. */
  noCloud?: boolean;
  /** Rectangles, polygons and polylines: corners rounded to this radius in points (Round All Corners). */
  cornerRadius?: number;
  /** Counts: the marker drawn at each item (circle when unset). */
  countShape?: CountShape;
  /** Counts: a custom saved symbol (vector markups or picture) drawn instead of `countShape`. */
  countSymbol?: CountSymbol;
  /** Elevations: the CAD symbol drawn at the measured point (`triangle` when unset). */
  elevationSymbol?: ElevationSymbol;
  /** Fill opacity (0..1) multiplied with `opacity`; used for translucent area fills. */
  fillOpacity?: number;
  /** Line style; solid when unset. */
  dash?: LineDash;
  /** An exact dash pattern in points (on, off, ...), as other tools store it; `dash` is the nearest preset for the menu. */
  dashArray?: number[];
  /** A Bluebeam custom line style (a pattern of dashes, text and symbols) drawn instead of `dash`. */
  lineStyle?: CustomLine;
  /** Line endings (line, arrow, length, polylength); unset uses the type's default look. */
  startCap?: LineEnding;
  endCap?: LineEnding;
  /** Line ending size as a multiple of the default size. */
  capScale?: number;
  /** How the markup blends with what is under it; unset is Normal (Multiply for highlighters). */
  blendMode?: BlendMode;
  /** Hatch pattern drawn inside closed shapes. */
  hatch?: StoredHatch;
  /** Hatch color. The line color when unset. */
  hatchColor?: string;
  /** Hatch scale in percent. 100 is the pattern's authored size (a quarter inch). Unset means 100. */
  hatchScale?: number;
  /** The pattern of an imported hatch (`hatch` is `set:…`), so the markup draws where the set is not installed. */
  hatchSpec?: HatchSpec;
  /** Text boxes and callouts: the box's outline; a rectangle when unset. Kept in our own data, not a Revu key. */
  boxShape?: BoxShape;
  /** Text boxes and callouts: draw the text without its box (no outline or fill). */
  noBox?: boolean;
  /** Text boxes and callouts: no outline around the text; its fill (and a callout's leader) still draw. */
  borderless?: boolean;
  /** Font for text boxes and measurement labels. */
  fontFamily?: FontFamily;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  /** Text and label color; the line color when unset. */
  textColor?: string;
  textAlign?: TextAlign;
  verticalAlign?: VerticalAlign;
  /** Line spacing as a multiple of the font size (default 1.2) for text boxes and callouts. */
  lineHeight?: number;
  /** Gap between a text box's edge and its text, in points (default `TEXT_PADDING`); Bluebeam's `margin` in /DS. */
  textMargin?: number;
  /** Measurement label visibility (default shown) and background (default white; null for none). */
  showLabel?: boolean;
  labelBackground?: string | null;
  /** Measurement label background opacity (0..1; default 0.85). */
  labelBackgroundOpacity?: number;
  /** Polylengths: label each segment's length as well as the total (default shown; false shows only the total). */
  showSegmentLabels?: boolean;
  /**
   * Polylengths and areas: draw the total (default shown; false shows only the segment or side lengths). The value is
   * still the markup's measurement: lists, /Contents and exports keep it.
   */
  showTotalLabel?: boolean;
  /** Length dimensions: offset of the dimension line from the measured points, with extension lines. */
  leader?: number;
  /**
   * Length and Dimension: how far the text is slid along the dimension line from its middle, in
   * points toward the end point. Past an end, the dimension line runs on out to it.
   */
  labelOffset?: number;
  /**
   * Length and Dimension: the text's turn in degrees, clockwise, from where it would sit. Other
   * imported measurements keep their label's turn here too.
   */
  labelRotation?: number;
  /**
   * The label runs along the measured line (a path's: its last segment, and each segment's label
   * along its own), reading whichever way is nearer this angle in degrees, clockwise. Set on
   * measurements imported from Bluebeam.
   */
  labelAlong?: number;
  /** Length and Dimension: the line breaks around the text, which sits on it (as Bluebeam draws them). */
  labelInline?: boolean;
  /**
   * Other measurements: how far their label (the total) has been dragged from where it would sit, in
   * page points (by the knob under it).
   */
  labelShift?: [dx: number, dy: number];
  /**
   * Polylengths: per segment, how far its length's label has been dragged off the segment's middle, in
   * page points (null where it has not). Ignored unless there is one entry per segment.
   */
  segmentLabelShifts?: ([dx: number, dy: number] | null)[];
}

/** A file embedded in the PDF (File Attachment markups, sound notes). */
export interface Attachment {
  name: string;
  /** MIME type, e.g. `application/pdf`, `audio/webm`. */
  mime: string;
  size: number;
  /** The file's bytes, base64 encoded. */
  data: string;
}

/**
 * A mark drawn on a markup's photo (Capture): a pen stroke, an arrow or a text note. Positions are
 * fractions of the photo's width and height (0 to 1, y down), so they stay put at any size.
 */
export type PhotoMark =
  | { kind: 'pen'; points: [number, number][]; color: string; width: number }
  | { kind: 'arrow'; from: [number, number]; to: [number, number]; color: string; width: number }
  | { kind: 'text'; at: [number, number]; text: string; color: string; size: number };

/**
 * A photo attached to a markup (Capture): a site photo of the place the markup points at. The
 * picture is kept as taken; marks drawn on it are kept separately so they can be changed later.
 */
export interface MarkupPhoto {
  id: string;
  /** The picture: a JPEG or PNG data URL. */
  data: string;
  /** File name it came from, or one made up for a camera shot. */
  name: string;
  /** Pixel size of the picture. */
  width: number;
  height: number;
  author: string;
  /** When it was added (ms since 1970). */
  addedAt: number;
  marks?: PhotoMark[];
}

/** Id of one of the document's statuses (see `MarkupStatusDef`); `none` means no status. */
export type MarkupStatus = string;

/** A reply in a markup's comment thread. */
export interface Reply {
  id: string;
  author: string;
  text: string;
  createdAt: number;
  /**
   * The reply this answers. Absent when it answers the markup itself. A reply can answer another
   * reply, the same chain PDF tools store with /IRT.
   */
  parentId?: string;
}

/**
 * Replies in thread order: each follows the one it answers, siblings oldest first. A reply whose
 * parent is missing, or a cycle, is shown as a reply to the markup.
 */
export function threadReplies(replies: readonly Reply[]): { reply: Reply; depth: number }[] {
  const ids = new Set(replies.map((r) => r.id));
  const byParent = new Map<string, Reply[]>();
  for (const r of replies) {
    const parent = r.parentId && r.parentId !== r.id && ids.has(r.parentId) ? r.parentId : '';
    const list = byParent.get(parent) ?? [];
    list.push(r);
    byParent.set(parent, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const out: { reply: Reply; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (parent: string, depth: number) => {
    for (const reply of byParent.get(parent) ?? []) {
      if (seen.has(reply.id)) continue;
      seen.add(reply.id);
      out.push({ reply, depth });
      walk(reply.id, depth + 1);
    }
  };
  walk('', 1);
  for (const reply of replies) {
    if (seen.has(reply.id)) continue;
    seen.add(reply.id);
    out.push({ reply, depth: 1 });
    walk(reply.id, 2);
  }
  return out;
}

/** The reply and every reply under it. Undefined when nothing is left, so the field can be cleared. */
export function withoutReply(replies: readonly Reply[], id: string): Reply[] | undefined {
  const drop = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of replies) {
      if (r.parentId && drop.has(r.parentId) && !drop.has(r.id)) {
        drop.add(r.id);
        grew = true;
      }
    }
  }
  const left = replies.filter((r) => !drop.has(r.id));
  return left.length ? left : undefined;
}

/** Who signed, when, and a digest of the document's markups at that moment (see the Signatures panel). */
export interface SignatureInfo {
  signer: string;
  signedAt: number;
  /** SHA-256 over the file and every non-signature markup when the signature was placed. */
  digest: string;
  /** Optional reason shown with the signature, e.g. "Approved for construction". */
  reason?: string;
}

/** One markup a linked field takes a value from, and which of its values. */
export interface FieldLinkSource {
  /** The other markup's id. */
  id: string;
  /** Which value: a markup list column's key, such as `measurement`, `length`, `area` or `custom:<column id>`. */
  key: string;
  /** For a custom column's value, the column's name: a file read again names its columns by name. */
  column?: string;
}

/** A custom column field linked to other markups: it shows the total of their values. */
export interface FieldLink {
  /** The linked field's column name: a file read again names its columns by name. */
  column?: string;
  sources: FieldLinkSource[];
  /**
   * The value last written to the field from the link. A field that no longer holds it was
   * changed elsewhere (in another PDF program), not by a linked markup.
   */
  value: string;
  /** The field was changed elsewhere: it is not updated until the link is restored or dropped. */
  broken?: true;
}

/** Per-paragraph layout override for text markups (index matches `text.split('\n')`). */
export interface ParagraphStyle {
  textAlign?: TextAlign;
  /** Line spacing as a multiple of the font size. */
  lineHeight?: number;
  /** Left indent in points (`margin-left` / `padding-left`). */
  indent?: number;
  /** First-line indent in points (`text-indent`). */
  firstIndent?: number;
}

export interface Markup {
  id: string;
  /**
   * The markup's ID as people quote it ("see markup 42"): numbered 1, 2, 3... in the order markups
   * were made in the document, never reused. See `MarkupStore.add`.
   */
  seq?: number;
  type: MarkupType;
  pageIndex: number;
  /**
   * Geometry. line/arrow/length: [start, end]. rect/ellipse/cloud/text/typewriter/note/image/hyperlink: two
   * opposite corners. callout: [arrow tip, knee, box corner, opposite box corner].
   * textHighlight/underline/strikeout/squiggly: two opposite corners per line of text. pen/highlighter/polyline/polylength: the path. polygon/area/perimeter:
   * vertices (implicitly closed). arc: [start, a point on the arc, end]. count: one point per item.
   * angle: [ray end, vertex, ray end]. space: its outline (implicitly closed); its name is `subject`. diameter: the two ends of a diameter. radius: [centre, a
   * point on the circle]. arcLength: [start, a point on the arc, end]. volume: like area.
   */
  points: Point[];
  style: MarkupStyle;
  text?: string;
  /**
   * Text markups: parts of `text` styled apart from the markup (bold, italic, underline, strikethrough,
   * colour). `text` stays the plain string, so /Contents and other tools read it unchanged.
   */
  spans?: TextSpan[];
  /** Text markups: per-paragraph layout overrides (alignment, line height, indents), indexed by paragraph. */
  paragraphs?: (ParagraphStyle | null)[];
  /** Free-form comment shown in the markup list. */
  comment?: string;
  /** Replies to the markup. A reply's `parentId` points at the reply it answers, when it answers one. */
  replies?: Reply[];
  /** Stamps: the wording (dynamic fields already filled in when placed) and frame. */
  stamp?: StampContent;
  /**
   * Elliptical arcs: where the arc starts and ends on the ellipse in `points`' box, in degrees
   * counter-clockwise from east as on paper, drawn counter-clockwise from start to end.
   */
  arcAngles?: [start: number, end: number];
  /** Ticked off (Bluebeam's checkmark, a review mark separate from the status). */
  checked?: boolean;
  /** Area, volume and perimeter measurements: cutouts, each a polygon inside the outline. */
  holes?: Point[][];
  /** Cutouts' curved edges: per cutout, its bulges (as `bulges`), or null where it is all straight. */
  holeBulges?: (number[] | null)[];
  /** Cutouts' cubic Bézier edges: per cutout, its `curves`, or null where straight. */
  holeCurves?: ((CubicCurve | null)[] | null)[];
  /** Measurements: depth or height in meters (volume for areas, wall area for lengths). */
  depth?: number;
  /**
   * An imported measurement's own scale, where the page's would read differently: it applies while
   * the page has no scale, or has this one in other units (see `scaleOfMarkup`).
   */
  measureScale?: Scale;
  /** Measurements: the document assembly (see `Assembly`) whose quantities it stands for. */
  assemblyId?: string;
  /** Measurements: per assembly item id, a quantity (before waste) set by hand instead of the item's formula. */
  assemblyOverrides?: Record<string, number>;
  /** Measurements: the assembly's inputs for this one (variable name to value), in place of the variables' defaults. */
  assemblyInputs?: Record<string, number>;
  /** Measurements: who approved its takeoff from an AI proposal, and when (Takeoff Review). */
  takeoffApproval?: TakeoffApproval;
  /** Made by an AI client through the assistant: its evidence, and whether a person has approved it yet. */
  ai?: AiOrigin;
  /** Measurements: slope of the measured surface or run. */
  slope?: Slope;
  /** Manual quantities: the typed quantity (SI base units), the unit it was typed in, and a note. */
  manual?: ManualQuantity;
  /** Polylength, area, perimeter and volume: curved segments (per segment, its bulge; see @nb/measure's arcSegment). */
  bulges?: number[];
  /** Cubic Bézier segments (e.g. Bluebeam /Curves): per segment, `[c1, c2]` in page space, or null when straight. */
  curves?: (CubicCurve | null)[];
  /** Hyperlinks: where clicking the markup goes. */
  link?: LinkAction;
  /** Legends: which markups they list, those on their own page or in the whole document. */
  legend?: {
    scope: 'page' | 'document';
    /** A Bluebeam legend's own page list (it can count pages other than its own); overrides scope. */
    pages?: number[];
    /**
     * A Bluebeam legend's rows: only markups of these types and subjects are listed (all of them
     * when unset). `key` is Bluebeam's own key, kept so its look survives a round trip.
     */
    keys?: { type: number; subject: string; key?: unknown }[];
    /** Bluebeam's id for this legend, kept when it came from there. */
    nameId?: string;
  };
  /** Tables: the grid and what is in its cells. */
  table?: TableData;
  /** Flowchart shapes: which shape is drawn in the box. */
  flowShape?: FlowShapeKind;
  /** Connectors: the shapes their ends are glued to. */
  connect?: ConnectorLinks;
  /** Subject shown in the markup list; the type's name when unset (tool library tools set it). */
  subject?: string;
  /** A category for the markup (Bluebeam's Label: "Tile 1", a count's kind); shown in the list, not drawn on a count. */
  label?: string;
  /** Values of the document's custom columns, keyed by column id. */
  fields?: Record<string, string>;
  /**
   * Custom column values worked out from other markups, keyed by column id (see `fieldLinks.ts`).
   * The value itself stays in `fields`, so exports and other programs read a plain value.
   */
  fieldLinks?: Record<string, FieldLink>;
  /** Image drawn in the markup's box (images, signatures, other tools' attachments): a PNG or JPEG data URL. */
  image?: string;
  /**
   * The part of `image` shown in the box (Crop Image), as fractions of the picture, y down. The
   * whole picture is kept, so a crop can be undone or widened later; unset shows all of it.
   */
  crop?: ImageCrop;
  /**
   * A Snapshot that stayed vector: the area of the page as a PDF of its own, drawn sharp at any
   * zoom, snapped to like the drawing and written to PDF as vector content. `image` keeps the
   * same area as a picture, for anything that cannot use the PDF.
   */
  vector?: VectorPicture;
  /**
   * Snapshots: the whole picture's size in page points when it was taken, its 100% size. The
   * Scale field reads the markup's size against it and resizes it to a percentage of it.
   */
  snapshotSize?: { width: number; height: number };
  signature?: SignatureInfo;
  /** Locked markups cannot be moved, reshaped, restyled or deleted; their status and comments stay editable. */
  locked?: boolean;
  /** Markups sharing a group id are selected, moved and deleted together. */
  groupId?: string;
  /**
   * Portals: this markup is one of the copies of a markup mirrored across a portal's
   * linked pages (see portals.ts); copies share `linkId` and are kept in sync.
   */
  portalLink?: { portalId: string; linkId: string; clipped?: boolean };
  /** The markup layer it is on (Layers panel); exported as a PDF layer of that name. */
  layer?: string;
  /**
   * A 3D model's issue (a BCF topic, by its GUID) this markup shows on the sheet, kept in step with
   * it: the cloud around the place, or the callout carrying its title, status and comments.
   */
  bcf?: { guid: string; role: 'cloud' | 'callout' };
  /** Flagged for follow-up (a linked flag, listed in the Flags panel). */
  flagged?: boolean;
  /** Hidden markups are not drawn or printed; they stay in the markups list. */
  hidden?: boolean;
  /** Left out of every legend's list (Legend › Show in Legends unticked). */
  legendHidden?: boolean;
  /**
   * Capture: a picture of the markup and the drawing around it, taken when asked (a JPEG data URL),
   * shown in the markups list's Capture column and in reports.
   */
  capture?: string;
  /** Capture: site photos attached to the markup, in order (saved in the markup's own data). */
  photos?: MarkupPhoto[];
  /** Clockwise rotation in degrees about the centre of the markup's box (box-shaped types). */
  rotation?: number;
  /**
   * Count markups: how far each marker is turned about its own point, in degrees clockwise (a
   * Bluebeam check mark that turned with its sheet). `rotation` would swing the points themselves.
   */
  markerRotation?: number;
  /**
   * Three-point arcs: how far the rotate grip has turned the arc, in degrees clockwise. Its points are
   * stored turned, as drawn; this only keeps the grip and selection box where the turn left them (it is
   * the frame `rotationCentre` and `rotateHandle` measure the arc in).
   */
  pointsTurn?: number;
  /** File Attachment markups: the embedded file. */
  attachment?: Attachment;
  /**
   * Comments: the revision of its sheet when the comment was raised. Set once, the first time the
   * comment is exported to a register or its sheet is slip-sheeted, so a close-out can say what a
   * comment still open on revision C was raised on.
   */
  raisedRev?: string;
  /**
   * Its pop-up note window, as other viewers show it (a PDF /Popup annotation, an XFDF <popup>):
   * where the window sits, in page space, and whether it is open. Unset: none of its own.
   */
  popup?: MarkupPopup;
  /** Imported from the PDF: the annotation it stands for, which saving replaces in place. */
  pdfAnnot?: PdfAnnotLink;
  status: MarkupStatus;
  /** Every status change, oldest first (who set which status, when). Saved as Bluebeam's state annotations. */
  statusHistory?: StatusChange[];
  author: string;
  createdAt: number;
  modifiedAt: number;
}

/** A markup's pop-up note window: its box in page space (y down) and whether it is open. */
export interface MarkupPopup {
  rect: { x: number; y: number; w: number; h: number };
  open: boolean;
}

/**
 * Links an imported markup to the PDF annotation it came from. On save an unchanged markup leaves
 * that annotation exactly as it was (every key other tools wrote survives); a changed one is
 * written over it in place, keeping the keys it has no equivalent for.
 */
export interface PdfAnnotLink {
  /** Position in its page's /Annots (or in /BSISpaces for a Space). */
  index: number;
  /** `markupDigest` of the markup as imported; empty until import finishes. */
  digest: string;
  /** Id of the markup it was imported as: copies made later (other ids) are new markups. */
  id?: string;
  /** The annotation's /NM when it differs from the id: replies from other tools name the markup by it. */
  nm?: string;
  /** Several markups from one annotation (an ink with several strokes): which one this is. */
  part?: number;
  /** Annotations that belong to it (its popup, replies and review states), by /Annots index. */
  owned?: number[];
  /** Status as imported: a different one now is saved as a new review state. */
  status?: string;
  /** Checkmark as imported: a different one now is saved as a new Marked state. */
  checked?: boolean;
  /**
   * A count imported from one annotation per item (Bluebeam): the /Annots index of each point's
   * annotation, in point order; `index` is the first.
   */
  members?: number[];
  /** Fingerprint of the picture imported from another tool's stamp: while unchanged its own appearance is kept. */
  image?: string;
  /** A Bluebeam Space (/BSISpaces entry) rather than an annotation. */
  space?: boolean;
  /**
   * A measurement whose value the file writes a little differently than we format it: `saved` is
   * shown for as long as the geometry and scale still give `computed`.
   */
  shownValue?: { computed: string; saved: string };
}

/**
 * One status change, as Bluebeam keeps them: which state was set, in which status set, by whom and
 * when. A markup's history is every change, oldest first; its `status` is the latest.
 */
export interface StatusChange {
  /** The state's name as set ("Accepted", "1.2 Client - Closed - Do Not Action"). */
  state: string;
  /** The state model: `Review`, or a custom status set's id (see `MarkupStatusDef.model`). */
  model: string;
  author: string;
  at: number;
  /** /NM of the state annotation that records it in the PDF; unset until it is written there. */
  nm?: string;
}

/** Look of a new markup of each type. */
export const DEFAULT_STYLES = Object.fromEntries(MARKUP_TYPES.map((t) => [t, TYPE_INFO[t].style])) as Record<MarkupType, MarkupStyle>;

/** Each type's name, as shown in menus and the markups list. */
export const MARKUP_LABELS = Object.fromEntries(MARKUP_TYPES.map((t) => [t, TYPE_INFO[t].label])) as Record<MarkupType, string>;

/** A Snapshot kept as vector content (`Markup.vector`). */
export interface VectorPicture {
  /** The area as a one-page PDF, base64. */
  pdf: string;
  /** Its page's size as shown (its /Rotate applied), in points: the area's size when taken. */
  width: number;
  height: number;
  /** The markups that were over the area, as a see-through PNG data URL the size of the page, drawn over it. */
  overlay?: string;
  /** Turned over left to right (`flipX`) or top to bottom (`flipY`) since it was taken. */
  flipX?: boolean;
  flipY?: boolean;
}

/** A part of a picture, as fractions of its width and height from its top-left corner. */
export interface ImageCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The box a markup's text or picture sits in: a callout's box, else the bounds of its points. */
export function contentBox(m: Pick<Markup, 'type' | 'points'> & { flowShape?: FlowShapeKind }): Rect {
  const b = boundsOf(m.type === 'callout' && m.points.length >= 4 ? m.points.slice(2, 4) : m.points);
  if (m.type === 'flowShape') return flowTextBox(m.flowShape ?? 'process', b);
  if (m.type !== 'flagLabel') return b;
  // A flag label's text sits right of its pointed end.
  const tip = flagTip(b);
  return { x: b.x + tip, y: b.y, w: Math.max(0, b.w - tip), h: b.h };
}

/**
 * The part of a flowchart shape's box its text sits in: clear of slanted sides, the diamond's
 * corners and the cylinder's rim. Inset evenly, so the text stays centred on the shape.
 */
export function flowTextBox(kind: FlowShapeKind, b: Rect): Rect {
  let ix = 0;
  let iy = 0;
  switch (kind) {
    case 'decision':
      ix = b.w * 0.2;
      iy = b.h * 0.2;
      break;
    case 'terminator':
      ix = Math.min(b.h / 2, b.w / 2) * 0.4;
      break;
    case 'data':
    case 'preparation':
      ix = flowSlant(b);
      break;
    case 'predefined':
      ix = flowBar(b);
      break;
    case 'document':
      iy = b.h * 0.12;
      break;
    case 'manualInput':
      iy = b.h * 0.15;
      break;
    case 'database':
      iy = flowRim(b) * 2;
      break;
    case 'circle':
      ix = b.w * 0.146;
      iy = b.h * 0.146;
      break;
  }
  return { x: b.x + ix, y: b.y + iy, w: Math.max(0, b.w - ix * 2), h: Math.max(0, b.h - iy * 2) };
}

/** How far a data shape's sides lean, and a preparation shape's points reach in. */
export function flowSlant(b: Rect): number {
  return Math.min(b.w * 0.2, b.h * 0.5);
}

/** How far in a predefined process's inner bars stand. */
export function flowBar(b: Rect): number {
  return Math.min(b.w * 0.1, 12);
}

/** Half the height of a database cylinder's rim. */
export function flowRim(b: Rect): number {
  return Math.min(b.h * 0.12, b.w * 0.25);
}

/** How far a flag label's point reaches in from its left side. */
export function flagTip(b: Rect): number {
  return Math.min(b.h / 2, b.w / 3);
}

/** Axis-aligned bounds of a set of points. */
export function boundsOf(points: readonly Point[]): Rect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of points) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Diameter and radius measurements: the circle they measure. */
export function circleOf(m: Pick<Markup, 'type' | 'points'>): { cx: number; cy: number; r: number } | null {
  const [a, b] = m.points;
  if (!a) return null;
  if (!b) return { cx: a[0], cy: a[1], r: 0 };
  if (m.type === 'radius') return { cx: a[0], cy: a[1], r: Math.hypot(b[0] - a[0], b[1] - a[1]) };
  if (m.type === 'diameter') return { cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2, r: Math.hypot(b[0] - a[0], b[1] - a[1]) / 2 };
  return null;
}

/** A markup's geometry: its points, cutouts and any cubic curve handles. */
export type Geometry = Pick<Markup, 'points' | 'holes' | 'bulges' | 'curves' | 'holeCurves'>;

/**
 * A measurement's dragged labels (`labelShift`, `segmentLabelShifts`) passed through `f`, the turn,
 * mirror or scale of the markup they belong to; null when none has been dragged.
 */
export function labelShiftsMapped(style: MarkupStyle, f: (v: [number, number]) => [number, number]): Pick<MarkupStyle, 'labelShift' | 'segmentLabelShifts' | 'labelAlong'> | null {
  const along = style.labelAlong;
  if (!style.labelShift && !style.segmentLabelShifts && along === undefined) return null;
  // (+ 0 turns a negative zero into zero.)
  const g = (v: [number, number]): [number, number] => {
    const [x, y] = f(v);
    return [x + 0, y + 0];
  };
  // A mirror leaves the reading direction alone: text is never mirrored, and turning the direction
  // would stand it on its head.
  const [x0, x1] = [f([1, 0]), f([0, 1])];
  const mirrored = x0[0] * x1[1] - x0[1] * x1[0] < 0;
  return {
    ...(style.labelShift ? { labelShift: g(style.labelShift) } : {}),
    ...(style.segmentLabelShifts ? { segmentLabelShifts: style.segmentLabelShifts.map((v) => (v ? g(v) : null)) } : {}),
    ...(along === undefined || mirrored ? {} : { labelAlong: directionOf(g([Math.cos((along * Math.PI) / 180), Math.sin((along * Math.PI) / 180)])) }),
  };
}

const directionOf = ([x, y]: [number, number]) => Math.round((Math.atan2(y, x) * 18000) / Math.PI) / 100 + 0;

/** The markup's points, cutouts and cubic curve handles passed through `f` (a move, flip or rotation). */
export function mapGeometry(m: Geometry, f: (p: Point) => Point): Geometry {
  const mapCurveList = (list: (CubicCurve | null)[]) => list.map((c): CubicCurve | null => (c ? [f(c[0]), f(c[1])] : null));
  return {
    points: m.points.map(f),
    ...(m.holes ? { holes: m.holes.map((h) => h.map(f)) } : {}),
    ...(m.curves ? { curves: mapCurveList(m.curves) } : {}),
    ...(m.holeCurves ? { holeCurves: m.holeCurves.map((h) => (h ? mapCurveList(h) : null)) } : {}),
  };
}

/** How many segments a measurement's path has: a closed shape's (area, volume, perimeter) closes back to its start. */
export function segmentCount(m: Pick<Markup, 'type' | 'points'>): number {
  return m.type === 'area' || m.type === 'volume' || m.type === 'perimeter' ? m.points.length : m.points.length - 1;
}

/** What a markup's measurement depends on besides its points. */
export function measureProps(m: Pick<Markup, 'holes' | 'depth' | 'slope' | 'bulges' | 'holeBulges' | 'curves' | 'holeCurves' | 'manual'>, scale?: Scale): MeasureProps {
  return {
    holes: m.holes,
    depth: m.depth,
    slope: m.slope,
    ...(m.manual ? { manual: m.manual } : {}),
    ...(scale?.elevationDatum ? { datum: scale.elevationDatum } : {}),
    ...(m.bulges?.some(Boolean) ? { bulges: m.bulges } : {}),
    ...(m.holeBulges ? { holeBulges: m.holeBulges } : {}),
    ...(m.curves?.some(Boolean) ? { curves: m.curves } : {}),
    ...(m.holeCurves?.some((h) => h?.some(Boolean)) ? { holeCurves: m.holeCurves } : {}),
  };
}

/** Bounds including stroke width and decorations (arrowheads, cloud bulges). */
export function markupBounds(m: Markup): Rect {
  const b = unrotatedBounds(m);
  if (!m.rotation) return b;
  // A rotated markup's bounds hold its box's rotated corners.
  const c = rotationCentre(m);
  const corners = ([[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]] as Point[]).map((p) => rotatePoint(p, c, m.rotation!));
  return boundsOf(corners);
}

/** Types that can be turned to any angle (Rotate): box-shaped markups, and an elliptical arc (its ellipse's box). */
export const ROTATABLE: ReadonlySet<MarkupType> = new Set<MarkupType>(['rect', 'ellipse', 'ellipticalArc', 'cloud', 'text', 'typewriter', 'image', 'signature', 'stamp', 'flagLabel', 'flowShape', 'callout', 'legend']);

/**
 * The point a markup turns about: the centre of its box. A turned three-point arc's box is its points'
 * box in its own turned frame (`pointsTurn`), so turning it again keeps the same middle.
 */
export function rotationCentre(m: Pick<Markup, 'type' | 'points'> & Partial<Pick<Markup, 'pointsTurn'>>): Point {
  const turn = TURNED_BY_POINTS.has(m.type) ? (m.pointsTurn ?? 0) : 0;
  if (turn) {
    const origin: Point = [0, 0];
    const b = boundsOf(m.points.map((p) => rotatePoint(p, origin, -turn)));
    return rotatePoint([b.x + b.w / 2, b.y + b.h / 2], origin, turn);
  }
  const b = contentBox(m);
  return [b.x + b.w / 2, b.y + b.h / 2];
}

/**
 * Types the rotate grip turns by moving their points (a three-point arc is its points, with no box to
 * turn): `turnedPoints` gives them where the grip leaves them, unturned, with the turn kept in `pointsTurn`.
 */
export const TURNED_BY_POINTS: ReadonlySet<MarkupType> = new Set<MarkupType>(['arc']);

/**
 * A `TURNED_BY_POINTS` markup as the rotate grip leaves it at `degrees` clockwise: its points turned
 * about its middle from its present turn (`pointsTurn`) to `degrees`, which it keeps as its new turn.
 */
export function turnedPoints(m: Pick<Markup, 'type' | 'points' | 'pointsTurn'>, degrees: number): Pick<Markup, 'points' | 'rotation' | 'pointsTurn'> {
  const c = rotationCentre(m);
  const tidy = (v: number) => Math.round(v * 1e6) / 1e6 + 0;
  const by = degrees - (m.pointsTurn ?? 0);
  const turn = tidy((((degrees % 360) + 360) % 360));
  return { points: m.points.map((p) => rotatePoint(p, c, by)).map(([x, y]) => [tidy(x), tidy(y)] as Point), rotation: undefined, pointsTurn: turn || undefined };
}

/** A `TURNED_BY_POINTS` markup's points in its own frame: turned back by its `pointsTurn` about its middle. */
export function pointsInOwnFrame(m: Pick<Markup, 'type' | 'points' | 'pointsTurn'>): Point[] {
  const turn = TURNED_BY_POINTS.has(m.type) ? (m.pointsTurn ?? 0) : 0;
  if (!turn) return [...m.points];
  const c = rotationCentre(m);
  return m.points.map((p) => rotatePoint(p, c, -turn));
}

/** `p` turned `degrees` clockwise (page space is y down) about `c`. */
export function rotatePoint(p: Point, c: Point, degrees: number): Point {
  const a = (degrees * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const dx = p[0] - c[0];
  const dy = p[1] - c[1];
  return [c[0] + dx * cos - dy * sin, c[1] + dx * sin + dy * cos];
}

/**
 * A callout's points re-stored for a new text box and turn, so its arrow tips and knees stay where they
 * are on the page. A callout turns about the middle of its box (`rotationCentre`) with all its points
 * stored in the box's own frame: changing the box or the turn would otherwise swing the leaders with it.
 * `points` is the callout's points with the new box in 2-3 (the leader points are read from `m`).
 */
export function calloutLeadersKept(m: Pick<Markup, 'type' | 'points' | 'rotation'>, points: readonly Point[], rotation = m.rotation ?? 0): Point[] {
  const r0 = m.rotation ?? 0;
  if (m.type !== 'callout' || points.length < 4 || (!r0 && !rotation)) return [...points];
  const c0 = rotationCentre(m);
  const c1 = rotationCentre({ type: m.type, points: points as Point[] });
  return points.map((p, i): Point => {
    if (i === 2 || i === 3) return p;
    const q = m.points[i] ?? p;
    return rotatePoint(r0 ? rotatePoint(q, c0, r0) : q, c1, -rotation);
  });
}

/**
 * The edit that turns `m` to `rotation` degrees (none for 0) about the middle of its box. A callout's
 * text box turns while its arrow tips and knees stay where they are on the page (its leaders then land
 * square on the turned box's sides).
 */
export function turnedTo(m: Pick<Markup, 'type' | 'points' | 'rotation'>, rotation: number): Pick<Markup, 'rotation'> & Partial<Pick<Markup, 'points'>> {
  const turn = rotation || undefined;
  if (m.type !== 'callout' || m.points.length < 4) return { rotation: turn };
  return { rotation: turn, points: calloutLeadersKept(m, m.points, rotation) };
}

/** A page point in a rotated markup's own (unrotated) frame. */
export function unrotate(m: Markup, p: Point): Point {
  return m.rotation ? rotatePoint(p, rotationCentre(m), -m.rotation) : p;
}

/** Samples a path with cubic Bézier segments into a polyline (for bounds, measurements and hit testing). */
export function expandCurves(points: readonly Point[], curves: readonly (CubicCurve | null)[], closed = false, steps = 16): Point[] {
  const n = points.length;
  if (n < 2) return [...points];
  const segs = closed ? n : n - 1;
  const out: Point[] = [];
  for (let i = 0; i < segs; i++) {
    const p = points[i]!;
    const q = points[(i + 1) % n]!;
    const c = curves[i];
    if (i === 0) out.push(p);
    if (!c) {
      if (!closed || i < segs - 1) out.push(q);
      continue;
    }
    const [c1, c2] = c;
    const end = closed && i === segs - 1 ? steps - 1 : steps;
    for (let k = 1; k <= end; k++) {
      const t = k / steps;
      const mt = 1 - t;
      out.push([
        mt ** 3 * p[0] + 3 * mt * mt * t * c1[0] + 3 * mt * t * t * c2[0] + t ** 3 * q[0],
        mt ** 3 * p[1] + 3 * mt * mt * t * c1[1] + 3 * mt * t * t * c2[1] + t ** 3 * q[1],
      ]);
    }
  }
  return out;
}

/** Cubic Bézier control points `[c1, c2]` matching a circular arc from `a` to `b` with `bulge`. */
export function bulgeToCubic(a: Point, b: Point, bulge: number): CubicCurve {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const chord = Math.hypot(dx, dy);
  if (!(chord > 0) || Math.abs(bulge) < 1e-6) return [a, b];
  const ux = dx / chord;
  const uy = dy / chord;
  const nx = uy;
  const ny = -ux;
  const half = 2 * Math.atan(bulge);
  const sinH = Math.sin(half);
  const cosH = Math.cos(half);
  const radius = chord / (2 * Math.abs(sinH));
  const h = (4 / 3) * Math.tan(Math.abs(half) / 2) * radius;
  const t0x = ux * cosH + nx * sinH;
  const t0y = uy * cosH + ny * sinH;
  const t1x = ux * cosH - nx * sinH;
  const t1y = uy * cosH - ny * sinH;
  return [
    [a[0] + t0x * h, a[1] + t0y * h],
    [b[0] - t1x * h, b[1] - t1y * h],
  ];
}

/** Draggable cubic Bézier control handles of a markup (in page space), from `curves` or `bulges`. */
export function curveHandles(m: Pick<Markup, 'type' | 'points' | 'curves' | 'bulges' | 'holes' | 'holeCurves' | 'holeBulges'>): CurveHandle[] {
  const out: CurveHandle[] = [];
  const collect = (
    pts: readonly Point[],
    curves: readonly (CubicCurve | null)[] | null | undefined,
    bulges: readonly number[] | null | undefined,
    closed: boolean,
    hole?: number,
  ) => {
    if (pts.length < 2 || (!curves?.some(Boolean) && !bulges?.some(Boolean))) return;
    const segs = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < segs; i++) {
      const p = pts[i]!;
      const q = pts[(i + 1) % pts.length]!;
      const c = curves?.[i] ?? (bulges?.[i] ? bulgeToCubic(p, q, bulges[i]!) : null);
      if (!c) continue;
      if (Math.hypot(c[0][0] - p[0], c[0][1] - p[1]) > 0.5) out.push({ segment: i, end: 0, anchor: p, at: c[0], ...(hole !== undefined ? { hole } : {}) });
      if (Math.hypot(c[1][0] - q[0], c[1][1] - q[1]) > 0.5) out.push({ segment: i, end: 1, anchor: q, at: c[1], ...(hole !== undefined ? { hole } : {}) });
    }
  };
  const closed = m.type !== 'polyline' && m.type !== 'polylength' && m.type !== 'connector';
  collect(m.points, m.curves, m.bulges, closed);
  m.holes?.forEach((h, i) => collect(h, m.holeCurves?.[i], m.holeBulges?.[i], true, i));
  return out;
}

/** The points of a markup's outline, with curved segments traced along their cubic curves or arcs. */
export function outlinePoints(m: Pick<Markup, 'type' | 'points' | 'bulges' | 'curves'>): Point[] {
  const closed = m.type !== 'polyline' && m.type !== 'polylength' && m.type !== 'connector';
  if (m.curves?.some(Boolean)) return expandCurves(m.points, m.curves, closed);
  if (!m.bulges?.some(Boolean)) return m.points;
  return expandArcs(m.points, m.bulges, closed);
}

/**
 * About where a manual quantity's tag sits: centred on its point, sized for its text (the real size
 * depends on the page's display units, so this is an estimate for bounds and hit testing).
 */
export function manualBox(m: Pick<Markup, 'points' | 'style' | 'subject' | 'text'>): Rect {
  const size = m.style.fontSize ?? 10;
  const [x, y] = m.points[0] ?? [0, 0];
  const chars = (m.subject?.trim() || 'Manual').length + 14;
  const w = chars * size * 0.55 + size * 0.6;
  const h = ((m.text ?? '').trim() ? 2 : 1) * size * 1.2 + size * 0.2;
  return { x: x - w / 2, y: y - h / 2, w, h };
}

function unrotatedBounds(m: Markup): Rect {
  if (m.type === 'manual' && m.points.length) {
    const b = manualBox(m);
    const pad = m.style.width / 2;
    return { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
  }
  if (m.type === 'elevation' && m.points.length) {
    const [x, y] = m.points[0]!;
    const s = Math.max(4, markerSize(m));
    const pad = m.style.width / 2 + 1;
    return { x: x - s * 1.4 - pad, y: y - s * 1.4 - pad, w: s * 5.9 + pad * 2, h: s * 2.8 + pad * 2 };
  }
  const circle = circleOf(m);
  // An arc bulges past its three defining points; a circle past its diameter.
  const b = circle ? { x: circle.cx - circle.r, y: circle.cy - circle.r, w: circle.r * 2, h: circle.r * 2 } : boundsOf(m.type === 'arc' || m.type === 'arcLength' ? arcPoints(m.points) : outlinePoints(m));
  const ends = lineEnds(m);
  const pad =
    m.style.width / 2 +
    (ends[0] !== 'none' || ends[1] !== 'none' ? capSize(m) : 0) +
    (m.type === 'cloud' || m.type === 'polygonCloud' ? cloudReach(m) : 0) +
    (isMeasureKind(m.type) ? markerSize(m) * (m.type === 'angle' ? 3 : 1) : 0) +
    (m.type === 'length' || m.type === 'dimension' ? Math.abs(m.style.leader ?? 0) : 0);
  let out = { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
  const tips = miterTips(m);
  if (tips.length) out = boundsOf([[out.x, out.y], [out.x + out.w, out.y + out.h], ...tips]);
  // Text slid past an end takes the dimension line out with it.
  const line = dimensionLine(m);
  if (!line) return out;
  const [tx, ty] = line.text;
  const x0 = Math.min(out.x, tx - pad);
  const y0 = Math.min(out.y, ty - pad);
  return { x: x0, y: y0, w: Math.max(out.x + out.w, tx + pad) - x0, h: Math.max(out.y + out.h, ty + pad) - y0 };
}

/**
 * A Length or Dimension's dimension line: its ends (the measured points moved off by any leader
 * offset), its unit direction and normal (the way a positive leader goes), and where its text is
 * anchored: the line's middle, slid along it by `labelOffset`.
 */
export function dimensionLine(m: Pick<Markup, 'type' | 'points' | 'style'>): { a: Point; b: Point; dir: Point; normal: Point; text: Point } | null {
  if ((m.type !== 'length' && m.type !== 'dimension') || m.points.length < 2) return null;
  const p = m.points[0]!;
  const q = m.points[m.points.length - 1]!;
  const d = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
  const dir: Point = [(q[0] - p[0]) / d, (q[1] - p[1]) / d];
  const normal: Point = [-dir[1], dir[0]];
  const lead = m.style.leader ?? 0;
  const a: Point = [p[0] + normal[0] * lead, p[1] + normal[1] * lead];
  const b: Point = [q[0] + normal[0] * lead, q[1] + normal[1] * lead];
  const along = m.style.labelOffset ?? 0;
  return { a, b, dir, normal, text: [(a[0] + b[0]) / 2 + dir[0] * along, (a[1] + b[1]) / 2 + dir[1] * along] };
}

/** Count marker radius, dimension tick half-length, and angle arc unit, in points. */
export function markerSize(m: Markup): number {
  return m.style.arcRadius ?? Math.max(3, m.style.width * 3);
}

/**
 * The size of a line ending in points: the length of an arrowhead's sides. As in Revu it is nine
 * line widths, and the other endings are in proportion (see `lineEnding`).
 */
export function capSize(m: Markup): number {
  return (m.style.width || 1) * 9 * (m.style.capScale ?? 1);
}

/** PDF's usual limit on how far a pointed corner reaches, as a multiple of the line width: sharper ones are cut off. */
export const MITER_LIMIT = 10;

/** The outer points of a path's pointed corners, which reach past half the line width. */
function miterTips(m: Markup): Point[] {
  // A triangle or hexagon text box has corners of its own, not at the markup's points.
  const shape = boxShapeOf(m);
  const corners = shape === 'triangle' || shape === 'hexagon' ? shapeVertices(shape, contentBox(m)) : null;
  const closed = !!corners || m.type === 'polygon' || m.type === 'area' || m.type === 'perimeter' || m.type === 'volume' || m.type === 'space';
  if (!closed && m.type !== 'polyline' && m.type !== 'polylength' && m.type !== 'connector' && m.type !== 'angle') return [];
  const points = corners ?? m.points;
  const n = points.length;
  return points.flatMap((p, i): Point[] => {
    if (!closed && (i === 0 || i === n - 1)) return [];
    const [u, v] = [points[(i - 1 + n) % n]!, points[(i + 1) % n]!].map((q) => {
      const d = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      return [(q[0] - p[0]) / d, (q[1] - p[1]) / d] as const;
    }) as [readonly [number, number], readonly [number, number]];
    // One over the sine of half the corner's angle.
    const ratio = 1 / Math.sqrt(Math.max((1 - u[0] * v[0] - u[1] * v[1]) / 2, 1e-12));
    const [sx, sy] = [u[0] + v[0], u[1] + v[1]];
    const s = Math.hypot(sx, sy);
    if (ratio > MITER_LIMIT || s < 1e-9) return [];
    const reach = (m.style.width / 2) * ratio;
    return [[p[0] - (sx / s) * reach, p[1] - (sy / s) * reach]];
  });
}

/** Radius of the arcs along a cloud's edge. */
export function cloudRadius(m: Markup): number {
  return m.style.arcRadius ?? Math.max(4, m.style.width * 4);
}

/** How an edge of `len` is split into bumps: their count, and the radius that makes them fit it exactly. */
export function cloudBumps(len: number, radius: number): { n: number; r: number } {
  const n = Math.max(1, Math.round(len / (radius * 2)));
  return { n, r: len / n / 2 };
}

/** A hooked scallop's radius as a share of the distance to the next one's centre. */
const HOOKED_RADIUS_PER_SPACING = 0.6;

/**
 * How a hooked cloud's outline is shared out: the number of scallops, the distance along the outline
 * between their centres (stretched so they fit it exactly, round the corners) and their radius.
 */
export function hookedCloudSpacing(corners: readonly Point[], radius: number): { n: number; spacing: number; r: number } {
  const perimeter = corners.reduce((sum, p, i) => {
    const q = corners[(i + 1) % corners.length]!;
    return sum + Math.hypot(q[0] - p[0], q[1] - p[1]);
  }, 0);
  const n = Math.max(3, Math.round(perimeter / (radius / HOOKED_RADIUS_PER_SPACING)));
  const spacing = perimeter / n;
  return { n, spacing, r: spacing * HOOKED_RADIUS_PER_SPACING };
}

/**
 * How far a cloud's bumps stand out from its outline. Bumps stretch to fit their edge, so a short
 * edge's single bump can be up to half again the nominal radius: padding by the nominal radius
 * alone clips them (Bluebeam cuts a cloud off at its Rect).
 */
export function cloudReach(m: Markup): number {
  if (m.style.noCloud) return 0;
  const radius = cloudRadius(m);
  const pts = m.type === 'cloud' ? cloudCorners(m.points) : m.points;
  if (m.style.cloudHooks) return hookedCloudSpacing(pts, radius).r;
  let reach = radius;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (len > 0) reach = Math.max(reach, cloudBumps(len, radius).r);
  }
  return reach;
}

/** The four corners of a cloud's box, clockwise from the top left. */
export function cloudCorners(points: readonly Point[]): Point[] {
  const b = boundsOf(points);
  return [
    [b.x, b.y],
    [b.x + b.w, b.y],
    [b.x + b.w, b.y + b.h],
    [b.x, b.y + b.h],
  ];
}
