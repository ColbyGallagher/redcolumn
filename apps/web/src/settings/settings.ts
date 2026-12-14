import { useSyncExternalStore } from 'react';
import type { ThemeChoice } from '../theme/themes';
import type { PrintSetup } from '../documents/printLayout';
import { DEFAULT_SCALE, SCALE_PRESETS, UNIT_PRECISION, type LengthUnit, type Scale } from '@nb/measure';
import {
  clampViewDistance,
  DEFAULT_DISPLAY_PREFS,
  DEFAULT_NAV_PREFS,
  type ModelBackground,
  type ModelDisplayPrefs,
  type ModelLighting,
  type ModelNavPrefs,
  type MouseBinding,
} from '@nb/model3d/controls';

/**
 * App preferences (File → Preferences…), kept per browser. Unlike profiles they are not about the
 * workspace layout but about how the app behaves: zoom steps, snapping, tool library placement.
 */
export type UnitSystem = 'imperial' | 'metric';

/** Scale preset groups offered for a measurement system. */
export const SCALE_GROUPS: Record<UnitSystem, readonly ('Architectural' | 'Engineering' | 'Metric')[]> = {
  imperial: ['Architectural', 'Engineering'],
  metric: ['Metric'],
};

const SYSTEM_UNITS: Record<UnitSystem, readonly string[]> = {
  imperial: ['in', 'ft', 'yd', 'mi'],
  metric: ['mm', 'cm', 'm', 'km'],
};

/** `units` limited to a system's own, plus `keep` (the one already in use) so it never vanishes from a picker. */
export function unitsFor<U extends string>(system: UnitSystem, units: readonly U[], keep?: U): U[] {
  return units.filter((u) => u === keep || SYSTEM_UNITS[system].includes(u));
}

/** The system a length unit belongs to. */
export const systemOf = (unit: LengthUnit): UnitSystem => (SYSTEM_UNITS.metric.includes(unit) ? 'metric' : 'imperial');

/** Units offered as defaults (Preferences › Units) for lengths, areas (their square) and volumes (their cube). */
export const DEFAULT_UNIT_CHOICES: Record<UnitSystem, Record<'length' | 'area' | 'volume', readonly LengthUnit[]>> = {
  metric: { length: ['mm', 'cm', 'm', 'km'], area: ['mm', 'cm', 'm', 'km'], volume: ['mm', 'cm', 'm'] },
  imperial: { length: ['in', 'ft', 'yd', 'mi'], area: ['in', 'ft', 'yd', 'mi'], volume: ['in', 'ft', 'yd'] },
};

const SYSTEM_DEFAULTS: Record<UnitSystem, Pick<Settings, 'lengthUnit' | 'areaUnit' | 'volumeUnit'>> = {
  metric: { lengthUnit: 'm', areaUnit: 'm', volumeUnit: 'm' },
  imperial: { lengthUnit: 'ft', areaUnit: 'ft', volumeUnit: 'ft' },
};

/** The unit the grid is spaced in on paper: millimetres for metric, inches for imperial. */
export const gridUnitOf = (system: UnitSystem): 'mm' | 'in' => (system === 'metric' ? 'mm' : 'in');

/** A grid spacing of `mm` millimetres, rounded to a whole millimetre or a sixteenth of an inch. */
function roundGrid(mm: number, system: UnitSystem): number {
  return system === 'metric' ? Math.max(1, Math.round(mm)) : Math.max(1 / 16, Math.round((mm / 25.4) * 16) / 16);
}

/**
 * The settings that change with the unit system: default units not in it go back to the system's
 * own, and the grid spacing is converted to the new system's paper unit.
 */
export function switchUnitSystem(s: Settings, system: UnitSystem): Partial<Settings> {
  if (s.unitSystem === system) return {};
  const choices = DEFAULT_UNIT_CHOICES[system];
  const own = SYSTEM_DEFAULTS[system];
  return {
    unitSystem: system,
    lengthUnit: choices.length.includes(s.lengthUnit) ? s.lengthUnit : own.lengthUnit,
    areaUnit: choices.area.includes(s.areaUnit) ? s.areaUnit : own.areaUnit,
    volumeUnit: choices.volume.includes(s.volumeUnit) ? s.volumeUnit : own.volumeUnit,
    gridSize: roundGrid(s.gridSize * (gridUnitOf(s.unitSystem) === 'mm' ? 1 : 25.4), system),
  };
}

/**
 * A page scale with the default units (Preferences › Units) filled in: areas and volumes in the
 * default units unless the scale already names its own, and a built-in preset's lengths in the
 * default length unit. Scales in the other unit system are left as they are.
 */
export function withDefaultUnits(scale: Scale, s: Settings = current): Scale {
  if (systemOf(scale.unit) !== s.unitSystem) return scale;
  const next: Scale = { ...scale, areaUnit: scale.areaUnit ?? s.areaUnit, volumeUnit: scale.volumeUnit ?? s.volumeUnit };
  const preset = SCALE_PRESETS.find((p) => p.label === scale.label)?.scale;
  if (preset && scale.unit === preset.unit && s.lengthUnit !== scale.unit) {
    next.unit = s.lengthUnit;
    next.feetInches = next.feetInches && (next.unit === 'ft' || next.unit === 'in');
    // The preset's own precision follows the unit; one picked in a dialog is kept.
    if (!next.feetInches && (scale.feetInches || scale.precision === preset.precision)) next.precision = UNIT_PRECISION[next.unit];
  }
  return next;
}

/**
 * A page scale shown in the default units (Preferences › Units): lengths in the default length unit,
 * areas and volumes in theirs. The ratio (metres per point) is untouched, so every measurement on the
 * page keeps its real size and only its wording changes.
 *
 * Nothing is thrown away, so a round trip through another unit system restores the page: the inch
 * fraction format and its precision stay on the scale (they only take effect while the unit is ft or
 * in, and lengths in other units then show two decimals), and Bluebeam's area and volume wording is
 * keyed by unit, so it applies again whenever areas return to that unit.
 */
export function scaleInDefaultUnits(scale: Scale, s: Settings = current): Scale {
  const areaUnit = s.areaUnit;
  const volumeUnit = s.volumeUnit;
  if (scale.unit === s.lengthUnit && scale.areaUnit === areaUnit && scale.volumeUnit === volumeUnit) return scale;
  return {
    ...scale,
    unit: s.lengthUnit,
    areaUnit,
    volumeUnit,
    // A precision picked in the scale dialog is kept while the length unit stays; a fraction format's
    // precision is kept so a return to ft or in finds it again.
    precision: scale.feetInches || scale.unit === s.lengthUnit ? scale.precision : UNIT_PRECISION[s.lengthUnit],
  };
}

/** A Sets category: sheets whose tag value starts with `filter` belong to it. */
export interface SetCategory {
  name: string;
  filter: string;
}

/** A named list of Sets categories (Preferences › Sets › Categories). */
export interface SetTemplate {
  /** The sheet tag categories are matched against. */
  assignBy: string;
  categories: SetCategory[];
}

/** A Sets sheet tag: AutoMark tags are read off the title block automatically. */
export interface SetTag {
  name: string;
  type: 'text' | 'number' | 'date';
  autoMark: boolean;
}

export const CONSTRUCTION_TEMPLATE: SetTemplate = {
  assignBy: 'Drawing Number',
  categories: (
    [
      ['General', 'G'],
      ['Civil', 'C'],
      ['Landscape', 'L'],
      ['Structural', 'S'],
      ['Architectural Demolition', 'AD'],
      ['Architectural', 'A'],
      ['Interiors', 'I'],
      ['Plumbing', 'P'],
      ['Mechanical', 'M'],
      ['Fire Protection', 'FP'],
      ['Electrical', 'E'],
      ['Telecommunications', 'T'],
    ] as const
  ).map(([name, filter]) => ({ name, filter })),
};

export interface Settings {
  /** Colour theme: one of THEMES, or 'system' to follow the operating system's light/dark setting. */
  theme: ThemeChoice;
  /** Units, metric or imperial: only its scales and units are offered in scale and unit pickers. */
  unitSystem: UnitSystem;
  /** Default units within the system: lengths, areas (the unit squared) and volumes (the unit cubed). */
  lengthUnit: LengthUnit;
  areaUnit: LengthUnit;
  volumeUnit: LengthUnit;
  /** Ctrl + mouse wheel: zoom step per wheel notch (each step scales the zoom by 1 + 2 × this). */
  ctrlWheelZoomStep: number;
  /** Plain mouse wheel where it zooms (single page view): percentage points per notch. */
  wheelZoomStep: number;
  /** Wheel up zooms out instead of in. */
  invertWheelZoom: boolean;
  /** Zoom buttons and Ctrl +/-: percentage points per press. */
  buttonZoomStep: number;
  /** Drawing tools snap to drawing geometry when a document opens. */
  snapToGeometry: boolean;
  /** Hyperlink areas are outlined when a document opens. */
  showHyperlinks: boolean;
  /** Numbers beside each item of a count: only on the selected count, or on every count (Select tool). */
  showCountNumbers: 'selected' | 'always';
  /** Clicking a sheet link shows the sheet or detail in a preview beside the plan, or jumps to it. */
  linkClick: 'preview' | 'jump';
  /** Tool Library tools saved from a markup place an exact copy of it, or draw new markups in its style. */
  toolChestMode: 'copy' | 'style';
  /** After placing a Tool Library copy, keep the tool armed to place more (Esc to stop). */
  toolChestSticky: boolean;
  /** Ask before deleting markups with the Delete key. */
  confirmDelete: boolean;
  /** Pressing Ctrl+Z / Undo while drawing a polyline, polygon or measurement removes the last placed point instead of undoing the previous markup. */
  undoRemovesLastPoint: boolean;
  /** Import the invisible comments AutoCAD writes for SHX-font text (PDFSHX) as markups; off keeps them out of the list. Applies to files opened afterwards. */
  importShxText: boolean;
  /** A dotted, non-printing grid over the page (View → Show Grid). */
  showGrid: boolean;
  /** Drawing tools snap to the nearest grid point when no drawing geometry is nearer. */
  snapToGrid: boolean;
  /** Drawing tools snap to the corners and vertices of other markups. */
  snapToMarkup: boolean;
  /** Right-clicking while clicking out a measurement or shape finishes it instead of opening the menu. */
  rightClickFinishes: boolean;
  /** Grid spacing on the page (paper): millimetres with metric units, inches with imperial. */
  gridSize: number;
  /** Rulers along the top and left of the view (View → Rulers). */
  showRulers: boolean;
  /** Keep File, Edit, View and the other menus across the top bar instead of under the redcolumn button. */
  showMenuBar: boolean;
  /** Full-screen crosshair cursor (View → Full-Screen Crosshair). */
  crosshair: boolean;
  /** CAD-style pickbox crosshair cursor in Select mode and when using tools that snap. */
  pickboxCursor: boolean;
  /** How latitudes and longitudes on maps (geospatial PDFs) are shown: decimal degrees or degrees, minutes and seconds. */
  geoFormat: 'decimal' | 'dms';
  /** Draw Spaces on the page (Spaces panel). Hidden Spaces still group markups. */
  showSpaces: boolean;
  /** Draw to Scale: type exact lengths, angles and sizes while drawing. */
  sketchToScale: boolean;
  /**
   * Draw to Scale, Ellipse tool: corner to corner by width and height, or a circle from its centre
   * by radius or diameter.
   */
  sketchEllipse: 'ellipse' | 'radius' | 'diameter';
  /** Page colours on screen: as printed, Dark Mode (inverted) or the Dimmer. */
  pageFilter: 'none' | 'dark' | 'dim';
  /** Disable Line Weights: PDF lines drawn as hairlines. */
  thinLines: boolean;
  /** The Print window's saved presets (Save as preset). */
  printPresets: { name: string; setup: PrintSetup }[];
  /** Keep View Between Pages: a plain page change keeps the zoom and the part of the sheet in view. */
  keepViewBetweenPages: boolean;
  /** Keep the tool active after placing a markup (status bar Reuse). */
  reuseTool: boolean;
  /** Hovering over a markup or Modify tool for a moment shows a short animation of how to use it. */
  toolPreviews: boolean;
  /** The chat asks before every change the assistant makes, as the MCP server does. Off: changes show live with an Undo button, and only what cannot be undone asks. */
  chatAskEveryChange: boolean;
  // Interface › Chat (limits in TUNING_LIMITS)
  /** Tool rounds per message sent: replies with tool calls before the chat stops and says so. */
  chatMaxToolRounds: number;
  /** Times a reply with malformed tool calls is sent back to be corrected before the chat gives up. */
  chatReasks: number;
  /** Most tool calls taken from one reply. */
  chatMaxCallsPerReply: number;
  /** A tool result longer than this many characters is cut. */
  chatMaxResultChars: number;
  /** Pictures from tool results passed on with one message (0: none). */
  chatPicturesPerMessage: number;
  /** Largest picture passed on, in megabytes. */
  chatPictureMaxMb: number;
  /** Most agents listed in the chat's model menu (read 100 at a time). */
  chatMaxAgents: number;
  /** Checkpoints: one after this many markups changed since the last. */
  checkpointEditCount: number;
  /** Checkpoints: one change of this many markups at once (an import, a paste) is taken at once. */
  checkpointBulkCount: number;
  /** Checkpoints: deleting this many markups at once is taken at once. */
  checkpointDeleteCount: number;
  /** Checkpoints kept per document; the oldest go first. */
  checkpointMaxPerDocument: number;
  /** Megabytes of checkpoints kept per document; the oldest go first. */
  checkpointMaxMb: number;
  /** Connect Shapes: shapes within this many points of a line count as in line (points). */
  connectInLineTolerance: number;
  // Tools › Smart Fill
  /** Scanned pages: ink marks smaller than this each way (points) are not walls. */
  fillSpeckSize: number;
  /** Scanned pages are read at this resolution (dots per inch)... */
  fillScanDpi: number;
  /** ...but never more than this many pixels along the longer side. */
  fillScanMaxSide: number;
  /** Scanned pages: a pixel is ink when this much darker than its surroundings, in percent... */
  fillInkContrast: number;
  /** ...and by at least this many grey levels (of 255). */
  fillInkLevels: number;
  // Import/Export › Reports
  /** Punch report snapshots show this many times the item's size... */
  punchSnapshotZoom: number;
  /** ...and at least this wide (points; the height is three quarters of it). */
  punchSnapshotMinWidth: number;
  // Import/Export › Hot Folder (desktop)
  /** A file in the hot folder is taken once unchanged for this many seconds. */
  hotFolderSettleSeconds: number;
  /** Also look at the hot folder every this many seconds, for drives that report no changes (0: only on changes). */
  hotFolderPollSeconds: number;
  // Advanced › Connections
  /** Live Sessions on a relay: while its change stream is down, look for changes every this many seconds. */
  relayPollSeconds: number;
  /** Minutes the Dropbox sign-in window waits before giving up. */
  dropboxSignInMinutes: number;
  /** Eraser size, and whether it deletes whole markups (annotation eraser) rather than parts of strokes. */
  eraserSize: 'small' | 'medium' | 'large';
  eraserWhole: boolean;
  /**
   * Offset: the distance copies are made at, as typed in the page's units (empty: through the
   * clicked point), and how many copies each click makes.
   */
  /** Smart Fill: openings up to this wide are closed, as typed: screen pixels (a number), or a length with a unit on a scaled page. Empty: automatic. */
  fillGap: string;
  offsetDistance: string;
  offsetCount: number;
  /** Fillet radius and Chamfer distance as typed (empty: a sharp corner). */
  filletRadius: string;
  chamferDistance: string;
  /** Lengthen: change by an amount, set the total, or a percentage of the length; and the value typed. */
  lengthenMode: 'delta' | 'total' | 'percent';
  lengthenValue: string;
  /** Polar and Path Array: items (the original included), the angle a polar array fills, and whether items turn. */
  arrayCount: number;
  arrayAngle: number;
  arrayRotate: boolean;
  arrayAlign: boolean;
  /** Divide: into equal parts, or a mark every spacing (AutoCAD's Measure). */
  divideMode: 'count' | 'spacing';
  divideCount: number;
  divideSpacing: string;
  /** Mirror keeps the originals (copies the mirror image). */
  mirrorKeep: boolean;
  /** Mirror reverses pictures' pixels too; off, they are moved and kept upright, unreversed. */
  mirrorPictures: boolean;
  /** Rotate: an angle typed (counter-clockwise degrees), else by reference points. */
  rotateAngle: string;
  /** Align scales to fit the second pair of points. */
  alignScale: boolean;
  /** Move and Copy: a distance typed, gone the way the pointer points (empty: to the point clicked). */
  moveDistance: string;
  /** Scale: a factor typed (empty: by reference points). */
  scaleFactor: string;
  /** Languages OCR reads (Tesseract codes). */
  ocrLanguages: string[];
  /** A speech bubble with the reply count on markups that have replies (View menu). */
  replyIndicators: boolean;
  /** How the page shows markups the Markups list's filter leaves out. */
  filteredMarkups: 'show' | 'dim' | 'hide';
  /** File › Open Recent: how many documents, and how far back (days; 0 no limit). */
  recentCount: number;
  recentDays: number;
  /** Reopen the documents that were open when the app was last closed. */
  restoreTabs: boolean;
  /** Opening a document turns the side panel to Thumbnails; off leaves the panel as the user had it. */
  showThumbnailsOnOpen: boolean;
  /** The start screen (no document open) shows a step-by-step tip from the help. */
  startTips: boolean;
  /** Ribbon groups the user switched off, as "tab/Group name" (Customize Ribbon). */
  hiddenRibbonGroups: string[];
  /** Snapshot: resolution of the picture it copies, in dots per inch. */
  snapshotDpi: number;
  /** Snapshot: a rectangle keeps the drawing as vector content (sharp at any zoom, snapped to); off copies a picture only. */
  snapshotVector: boolean;
  /** Advanced › Experimental: an application embedding RedColumn may set the library id of files it launches and turn commands off (desktop/embedHost.ts). */
  embedHostHooks: boolean;

  // Preferences laid out after Bluebeam Revu's. Those marked "stored" are kept, imported and
  // exported with the rest, but nothing in RedColumn reads them yet.

  // General › Options
  /** Interface language: a code from @nb/i18n's LOCALES, or 'auto' to follow the browser or system. Applies at the next start. */
  uiLanguage: string;
  /** How numbers are written and read: a locale such as 'de-DE', or 'auto' for the system's. Applies at the next start. */
  numberFormat: string;
  /** Which part of a long document name the tabs cut short. */
  tabTruncation: 'start' | 'middle' | 'end';
  /** Collapse a shared prefix across open tabs (at a delimiter boundary) so the differentiating part shows first. */
  tabElideCommonPrefix: boolean;
  /** Library id of a document opened (in front) every time the app starts; '' for none. */
  startupFile: string;
  // General › Document
  /** Changes not saved to a document's file survive closing it and restarting (it stays marked unsaved); off, Don't Save discards them. */
  documentRecovery: boolean;
  /** Save changes to a document's file in the background a few seconds after the last edit (documents opened from a file only). */
  autosave: boolean;
  /** How a document is laid out when first shown: Auto puts drawings (larger than tabloid) a page at a time and scrolls smaller pages. */
  pageLayout: 'auto' | 'single' | 'continuous' | 'sideBySide' | 'continuousSideBySide';
  /** Initial zoom when a document is first shown: Auto fits the page in single/side-by-side and fits the width in continuous. */
  pageZoom: 'auto' | 'fitPage' | 'fitWidth' | 'actualSize';
  /** Show the first page alone on the right (as a book cover) when opening in Side-by-Side layout. */
  coverPage: boolean;
  /** Highest zoom the view allows, in percent. */
  maxZoom: number;
  /** Splitting a single document into two panes starts with Synchronise Document switched on. */
  syncSplitView: boolean;
  /**
   * Sheets slow to draw (hundreds of thousands of hatch lines, clipped hatches): offer to draw them
   * from an optimised copy, do it without asking, or leave them be. The file itself never changes.
   */
  optimiseDrawings: 'ask' | 'always' | 'never';
  // General › Navigation
  /** What the plain mouse wheel does in single page view and in continuous view. */
  singlePageWheel: 'zoom' | 'scroll';
  continuousWheel: 'zoom' | 'scroll';
  /** How far a wheel notch scrolls, and how fast a trackpad zooms (1–10; 4 is the browser's rate). */
  wheelSensitivity: number;
  /** Clicking a search result zooms in on it (otherwise the view moves to it at the current zoom). */
  zoomToSearchResults: boolean;
  // General › Grid & Snap
  /** Snap to Content: nearest point on straight lines. */
  snapLines: boolean;
  /** Snap to Content also snaps onto curves (arcs, circles, splines) in the drawing. */
  snapCurves: boolean;
  /** Which kinds of drawing geometry Snap to Content snaps to. */
  snapMidpoints: boolean;
  snapEndpoints: boolean;
  snapIntersections: boolean;
  /** Centres of circles and arcs, and their quadrants (top, bottom, left and right). */
  snapCenters: boolean;
  snapQuadrants: boolean;
  /** Geometric centres of closed markups (rectangles, polygons, areas). */
  snapGeoCenters: boolean;
  /** From the point being drawn from: the foot of a perpendicular to a line or circle, or a tangent to a circle. */
  snapPerpendicular: boolean;
  snapTangent: boolean;
  /** Where two lines near the pointer would cross if they were extended. */
  snapApparent: boolean;
  /** Extension: an acquired line end gives a path on past it. */
  snapExtension: boolean;
  /** Parallel: resting on a line acquires its direction, giving a path that way from the point being drawn from. */
  snapParallel: boolean;
  /** Object Snap Tracking: resting on a snap acquires it, giving paths straight across and up and down from it. */
  objectSnapTracking: boolean;
  /** Polar Tracking: paths from the point being drawn from at multiples of `polarAngle` degrees. */
  polarTracking: boolean;
  polarAngle: number;
  /** Object Snap Tracking follows every polar angle, not only straight across and up and down. */
  polarForObjects: boolean;
  /** How near (screen pixels) the pointer must come to a point to snap to it. */
  snapSensitivity: number;
  /** Colour of the snap marker. */
  snapColour: string;
  // General › Spelling
  /** Browser spell check (underlines) while typing markup text and comments. */
  spellCheck: boolean;
  /** Check Spelling also checks words in capitals (often abbreviations on drawings). */
  spellUpperCase: boolean;
  /** Dictionary Check Spelling uses. */
  dictionary: 'en-AU' | 'en-GB' | 'en-US' | 'de-DE' | 'fr-FR' | 'pt-PT';
  // Interface › Markups List
  /** Selecting a markup in the list zooms to fit it (otherwise the view only goes to its page). */
  zoomFitSelected: boolean;
  richTextComments: boolean; // stored
  /** Markup exports (CSV, Markup Summary) leave out the markups the list's filters hide. */
  excludeFilteredOnExport: boolean;
  /** Opacity of markups the list's filter dims, in percent. */
  filteredDim: number;
  // Interface › Layers
  /** Hiding a PDF layer hides the layers nested in it too (and showing it shows them). */
  hideChildLayers: boolean;
  /** The Layers panel lists only the layers the current page uses. */
  layersOnPageOnly: boolean;
  /** The Layers Dial shows one layer alone (Isolate) or draws the other markup layers faintly (Fade). */
  layerDial: 'isolate' | 'fade';
  // Tools › Markup
  /** Text boxes and callouts are fitted to their text whenever it is edited. */
  autoSizeText: boolean;
  /** Pasted markups stay on the layer they were copied from (else they go on no layer). */
  retainLayerOnCopy: boolean;
  /** A markup pasted onto a document on a server brings its replies, as new replies by the person pasting. */
  pasteReplies: boolean;
  /** Saved documents embed the font files markup text uses, instead of only naming standard fonts. */
  embedFonts: boolean;
  /** Comment pop-ups (shown when the pointer rests on a markup) start with its author and date. */
  popupAuthorDate: boolean;
  /** Opacity of comment pop-ups, in percent. */
  popupOpacity: number;
  /** Highlight, underline and strikeout markups get the text they mark as their comment. */
  copyHighlightedText: boolean;
  /**
   * A measurement being clicked out shows its labels (its total and each segment's length) as it goes.
   * Off, they appear only once it is finished, so they do not cover the next point to click.
   */
  measureLabelsWhileDrawing: boolean;
  /** How placed pictures are stored: Auto (photos JPEG, others lossless), JPEG, or Flate (lossless PNG). */
  imageEncoding: 'auto' | 'jpeg' | 'flate';
  // Tools › Sketch
  /** Draw to Scale angles: from east (Absolute) or from the previous segment's direction (Relative). */
  rotationInput: 'absolute' | 'relative';
  // Tools › Forms
  /** How fillable form fields are tinted on the page. */
  formHighlightColour: string;
  formHighlightOpacity: number;
  /** With the Forms panel open, T, C, R, D, L, B and S start drawing that kind of field. */
  formSingleKeys: boolean;
  // Tools › Signature
  /** Minutes a Digital ID stays unlocked after its password is typed (0: ask every time). */
  signaturePasswordTimeout: number;
  /** Digest new signatures are made over. */
  signatureAlgorithm: 'SHA-256' | 'SHA-384' | 'SHA-512';
  /** PAdES (ETSI.CAdES.detached), the standard; or the older Adobe PKCS #7 format for old readers. */
  signatureFormat: 'pades' | 'pkcs7';
  /** Refuse changes to a signed document that rewrite it (and so invalidate its signatures). */
  restrictSignedChanges: boolean;
  // Sets › Set Options (the Sets panel)
  setOpenDocuments: 'inPlace' | 'newTab';
  setOpenEdited: 'inPlace' | 'newTab';
  setShow: 'fileAndLabel' | 'fileName' | 'pageLabel';
  setPreview: boolean;
  setCategories: 'auto' | 'manual' | 'none';
  setDefaultTemplate: string;
  setPromptTemplate: boolean;
  // Sets › Sorting
  setSortBy: 'fileAndLabel' | 'fileName' | 'pageLabel' | 'sheetNumber';
  setSortTagged: boolean;
  setSortOrder: 'asc' | 'desc';
  setStackMultiPage: boolean;
  setRevisionFilter: 'auto' | 'none' | 'wildcard';
  setWildcard: string;
  setPreviousRevisions: 'crossOut' | 'hide' | 'none';
  setCurrentRevisions: 'stack' | 'none';
  setCopyMarkups: boolean;
  setUnflatten: boolean;
  setFlattenAfter: boolean;
  setStampSuperseded: boolean;
  // Sets › Categories and Tags
  setTemplates: Record<string, SetTemplate>;
  setTags: SetTag[];
  setAutoTagRevision: boolean;
  setAutoTagDiscipline: boolean;
  setAutoTagSheetType: boolean;
  // Import/Export › Images: the camera (File › Create › From Camera), pictures placed or dropped on a
  // page, pictures made into PDFs, and File › Export › Page Images.
  photoResolution: 'low' | 'medium' | 'high';
  videoResolution: 'low' | 'medium' | 'high';
  cameraOrientation: 'none' | 'rotate90' | 'rotate180' | 'rotate270';
  importImageResolution: 'original' | '300' | '150' | '72';
  imageDrop: 'attachPhoto' | 'image' | 'newPage';
  importColourspace: 'auto' | 'colour' | 'grey' | 'mono';
  // DWG/DXF drawings converted to PDF (remembered from the Convert dialog).
  cadColorMode: 'auto' | 'color' | 'grey' | 'mono';
  cadLineweights: boolean;
  importResolution: 'auto' | '72' | '150' | '300' | '600';
  scannedJpeg: boolean;
  exportColourspace: 'auto' | 'colour' | 'grey' | 'mono';
  exportResolution: 'auto' | '72' | '150' | '300' | '600';
  tiffCompression: 'ccittG4' | 'lzw' | 'none';
  multiPageTiff: boolean;
  imagePageNumber: string;
  // 3D › Navigation
  /** Mouse button + modifier to pan the 3D view. */
  model3dPan: MouseBinding;
  /** Mouse button + modifier to orbit the 3D view. */
  model3dOrbit: MouseBinding;
  /** Zoom toward the point under the pointer, scaling speed by distance to the surface. */
  model3dZoomToCursor: boolean;
  /** Orbit around the surface point under the pointer when starting an orbit. */
  model3dOrbitAtCursor: boolean;
  /** Show a subtle 3D marker at the orbit pivot point while orbiting. */
  model3dShowPivot: boolean;
  /** 3D wheel zoom speed (1–10). */
  model3dZoomSpeed: number;
  /** Reverse scroll-wheel zoom direction in 3D views. */
  model3dInvertZoom: boolean;
  /** 3D orbit drag sensitivity (1–10). */
  model3dOrbitSpeed: number;
  /** Invert vertical (up/down) orbit drag in 3D views. */
  model3dInvertOrbitY: boolean;
  /** 3D pan drag sensitivity (1–10; 5 tracks 1:1 with the surface under the cursor). */
  model3dPanSpeed: number;
  /** 3D camera smoothing / damping (0 = instant, 1–10 = progressively smoother). */
  model3dSmoothing: number;
  // 3D › Display & Scene
  model3dBackground: ModelBackground;
  model3dBackgroundColour: string;
  model3dLighting: ModelLighting;
  model3dAmbientIntensity: number;
  model3dSunIntensity: number;
  model3dSunAzimuth: number;
  model3dSunElevation: number;
  model3dFov: number;
  model3dGhostOpacity: number;
  model3dWireframe: boolean;
  /** How far the 3D camera sees, in metres (its far clipping distance). */
  model3dViewDistance: number;
}

/** Grid spacing in PDF points. */
export function gridSpacingPoints(s: Pick<Settings, 'gridSize' | 'unitSystem'>): number {
  return s.gridSize * (gridUnitOf(s.unitSystem) === 'mm' ? 72 / 25.4 : 72);
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'graphite',
  unitSystem: 'metric',
  lengthUnit: 'm',
  areaUnit: 'm',
  volumeUnit: 'm',
  ctrlWheelZoomStep: 5,
  wheelZoomStep: 10,
  invertWheelZoom: false,
  buttonZoomStep: 10,
  snapToGeometry: true,
  showHyperlinks: true,
  showCountNumbers: 'selected',
  linkClick: 'preview',
  toolChestMode: 'copy',
  toolChestSticky: false,
  confirmDelete: false,
  undoRemovesLastPoint: true,
  importShxText: false,
  showGrid: false,
  snapToGrid: false,
  snapToMarkup: true,
  rightClickFinishes: false,
  gridSize: 5,
  showRulers: false,
  showMenuBar: false,
  crosshair: false,
  pickboxCursor: false,
  geoFormat: 'decimal',
  showSpaces: true,
  sketchToScale: false,
  sketchEllipse: 'ellipse',
  pageFilter: 'none',
  thinLines: false,
  printPresets: [],
  keepViewBetweenPages: true,
  reuseTool: true,
  toolPreviews: true,
  chatAskEveryChange: false,
  chatMaxToolRounds: 12,
  chatReasks: 1,
  chatMaxCallsPerReply: 8,
  chatMaxResultChars: 30_000,
  chatPicturesPerMessage: 4,
  chatPictureMaxMb: 8,
  chatMaxAgents: 1000,
  checkpointEditCount: 10,
  checkpointBulkCount: 20,
  checkpointDeleteCount: 3,
  checkpointMaxPerDocument: 60,
  checkpointMaxMb: 25,
  connectInLineTolerance: 1,
  fillSpeckSize: 9,
  fillScanDpi: 150,
  fillScanMaxSide: 2400,
  fillInkContrast: 15,
  fillInkLevels: 16,
  punchSnapshotZoom: 8,
  punchSnapshotMinWidth: 360,
  hotFolderSettleSeconds: 2,
  hotFolderPollSeconds: 0,
  relayPollSeconds: 10,
  dropboxSignInMinutes: 10,
  eraserSize: 'medium',
  eraserWhole: false,
  fillGap: '',
  offsetDistance: '',
  offsetCount: 1,
  filletRadius: '',
  chamferDistance: '',
  lengthenMode: 'delta',
  lengthenValue: '',
  arrayCount: 4,
  arrayAngle: 360,
  arrayRotate: true,
  arrayAlign: true,
  divideMode: 'count',
  divideCount: 4,
  divideSpacing: '',
  mirrorKeep: true,
  mirrorPictures: false,
  rotateAngle: '',
  alignScale: false,
  moveDistance: '',
  scaleFactor: '',
  filteredMarkups: 'show',
  replyIndicators: false,
  ocrLanguages: ['eng'],
  recentCount: 10,
  recentDays: 0,
  restoreTabs: false,
  showThumbnailsOnOpen: false,
  startTips: true,
  hiddenRibbonGroups: [],
  snapshotDpi: 200,
  snapshotVector: true,
  embedHostHooks: false,

  uiLanguage: 'auto',
  numberFormat: 'auto',
  tabTruncation: 'middle',
  tabElideCommonPrefix: true,
  startupFile: '',
  documentRecovery: true,
  autosave: false,
  pageLayout: 'auto',
  pageZoom: 'auto',
  coverPage: false,
  maxZoom: 6400,
  syncSplitView: false,
  optimiseDrawings: 'ask',
  singlePageWheel: 'zoom',
  continuousWheel: 'scroll',
  wheelSensitivity: 4,
  zoomToSearchResults: true,
  snapLines: true,
  snapCurves: true,
  snapMidpoints: true,
  snapEndpoints: true,
  snapIntersections: true,
  snapCenters: true,
  snapQuadrants: true,
  snapGeoCenters: true,
  snapPerpendicular: true,
  snapTangent: false,
  snapApparent: false,
  snapExtension: true,
  snapParallel: false,
  objectSnapTracking: true,
  polarTracking: false,
  polarAngle: 45,
  polarForObjects: false,
  snapSensitivity: 10,
  snapColour: '#d946ef',
  spellCheck: true,
  spellUpperCase: false,
  dictionary: 'en-AU',
  zoomFitSelected: true,
  richTextComments: false,
  excludeFilteredOnExport: false,
  filteredDim: 20,
  hideChildLayers: true,
  layersOnPageOnly: false,
  layerDial: 'isolate',
  autoSizeText: false,
  retainLayerOnCopy: true,
  pasteReplies: true,
  embedFonts: true,
  popupAuthorDate: false,
  popupOpacity: 70,
  copyHighlightedText: true,
  measureLabelsWhileDrawing: true,
  imageEncoding: 'auto',
  rotationInput: 'absolute',
  formHighlightColour: '#c0c0ff',
  formHighlightOpacity: 25,
  formSingleKeys: false,
  signaturePasswordTimeout: 5,
  signatureAlgorithm: 'SHA-256',
  signatureFormat: 'pades',
  restrictSignedChanges: true,
  setOpenDocuments: 'inPlace',
  setOpenEdited: 'newTab',
  setShow: 'fileAndLabel',
  setPreview: true,
  setCategories: 'auto',
  setDefaultTemplate: 'Construction',
  setPromptTemplate: false,
  setSortBy: 'fileAndLabel',
  setSortTagged: true,
  setSortOrder: 'asc',
  setStackMultiPage: false,
  setRevisionFilter: 'auto',
  setWildcard: '',
  setPreviousRevisions: 'crossOut',
  setCurrentRevisions: 'stack',
  setCopyMarkups: true,
  setUnflatten: true,
  setFlattenAfter: false,
  setStampSuperseded: true,
  setTemplates: { Construction: CONSTRUCTION_TEMPLATE },
  setTags: [
    { name: 'Sheet Name', type: 'text', autoMark: true },
    { name: 'Sheet Number', type: 'text', autoMark: true },
    { name: 'Revision Number', type: 'number', autoMark: false },
  ],
  setAutoTagRevision: true,
  setAutoTagDiscipline: false,
  setAutoTagSheetType: false,
  photoResolution: 'medium',
  videoResolution: 'low',
  cameraOrientation: 'none',
  importImageResolution: 'original',
  imageDrop: 'attachPhoto',
  importColourspace: 'auto',
  cadColorMode: 'auto',
  cadLineweights: true,
  importResolution: 'auto',
  scannedJpeg: true,
  exportColourspace: 'auto',
  exportResolution: 'auto',
  tiffCompression: 'ccittG4',
  multiPageTiff: true,
  imagePageNumber: 'Page 001',
  model3dPan: DEFAULT_NAV_PREFS.pan,
  model3dOrbit: DEFAULT_NAV_PREFS.orbit,
  model3dZoomToCursor: DEFAULT_NAV_PREFS.zoomToCursor,
  model3dOrbitAtCursor: DEFAULT_NAV_PREFS.orbitAtCursor,
  model3dShowPivot: DEFAULT_NAV_PREFS.showPivot,
  model3dZoomSpeed: DEFAULT_NAV_PREFS.zoomSpeed,
  model3dInvertZoom: DEFAULT_NAV_PREFS.invertZoom,
  model3dOrbitSpeed: DEFAULT_NAV_PREFS.orbitSpeed,
  model3dInvertOrbitY: DEFAULT_NAV_PREFS.invertOrbitY,
  model3dPanSpeed: DEFAULT_NAV_PREFS.panSpeed,
  model3dSmoothing: DEFAULT_NAV_PREFS.smoothing,
  model3dBackground: DEFAULT_DISPLAY_PREFS.background,
  model3dBackgroundColour: DEFAULT_DISPLAY_PREFS.backgroundColour,
  model3dLighting: DEFAULT_DISPLAY_PREFS.lighting,
  model3dAmbientIntensity: DEFAULT_DISPLAY_PREFS.ambientIntensity,
  model3dSunIntensity: DEFAULT_DISPLAY_PREFS.sunIntensity,
  model3dSunAzimuth: DEFAULT_DISPLAY_PREFS.sunAzimuth,
  model3dSunElevation: DEFAULT_DISPLAY_PREFS.sunElevation,
  model3dFov: DEFAULT_DISPLAY_PREFS.fov,
  model3dGhostOpacity: DEFAULT_DISPLAY_PREFS.ghostOpacity,
  model3dWireframe: DEFAULT_DISPLAY_PREFS.wireframe,
  model3dViewDistance: DEFAULT_DISPLAY_PREFS.viewDistance,
};

/**
 * Smallest and largest values of the tuning numbers: Preferences offers only these, and a saved or
 * imported value outside them is brought back within them. `whole` ones are rounded.
 */
export const TUNING_LIMITS = {
  chatMaxToolRounds: { min: 1, max: 100, whole: true },
  chatReasks: { min: 0, max: 5, whole: true },
  chatMaxCallsPerReply: { min: 1, max: 50, whole: true },
  chatMaxResultChars: { min: 1000, max: 500_000, whole: true },
  // The desktop app takes at most 4 pictures of 8 MB in one upload.
  chatPicturesPerMessage: { min: 0, max: 4, whole: true },
  chatPictureMaxMb: { min: 1, max: 8, whole: false },
  chatMaxAgents: { min: 100, max: 10_000, whole: true },
  checkpointEditCount: { min: 1, max: 10_000, whole: true },
  checkpointBulkCount: { min: 2, max: 100_000, whole: true },
  checkpointDeleteCount: { min: 1, max: 10_000, whole: true },
  checkpointMaxPerDocument: { min: 1, max: 1000, whole: true },
  checkpointMaxMb: { min: 1, max: 1000, whole: false },
  connectInLineTolerance: { min: 0, max: 72, whole: false },
  fillSpeckSize: { min: 0, max: 144, whole: false },
  fillScanDpi: { min: 36, max: 600, whole: true },
  fillScanMaxSide: { min: 500, max: 10_000, whole: true },
  fillInkContrast: { min: 1, max: 90, whole: false },
  fillInkLevels: { min: 0, max: 255, whole: true },
  punchSnapshotZoom: { min: 1, max: 50, whole: false },
  punchSnapshotMinWidth: { min: 36, max: 2000, whole: false },
  hotFolderSettleSeconds: { min: 1, max: 600, whole: false },
  hotFolderPollSeconds: { min: 0, max: 3600, whole: false },
  relayPollSeconds: { min: 2, max: 600, whole: false },
  dropboxSignInMinutes: { min: 1, max: 60, whole: false },
} as const satisfies Partial<Record<NumKeyOf<Settings>, { min: number; max: number; whole: boolean }>>;

type NumKeyOf<T> = { [K in keyof T]: T[K] extends number ? K : never }[keyof T];
export type TuningKey = keyof typeof TUNING_LIMITS;

/** `value` for the tuning setting `key`, within its limits (the default when it is not a number). */
export function clampTuning(key: TuningKey, value: unknown): number {
  const { min, max, whole } = TUNING_LIMITS[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SETTINGS[key];
  const v = Math.min(max, Math.max(min, value));
  return whole ? Math.round(v) : v;
}

/** The settings with every tuning number within its limits. */
function withinLimits<T extends Partial<Settings>>(s: T): T {
  const out: Record<string, unknown> = { ...s };
  for (const k of Object.keys(TUNING_LIMITS) as TuningKey[]) if (k in out) out[k] = clampTuning(k, out[k]);
  return out as T;
}

/** Extracts the 3D navigation preferences from the app settings. */
export function model3dNavPrefs(s: Settings): ModelNavPrefs {
  return {
    pan: s.model3dPan,
    orbit: s.model3dOrbit,
    zoomToCursor: s.model3dZoomToCursor,
    orbitAtCursor: s.model3dOrbitAtCursor,
    showPivot: s.model3dShowPivot,
    zoomSpeed: s.model3dZoomSpeed,
    invertZoom: s.model3dInvertZoom,
    orbitSpeed: s.model3dOrbitSpeed,
    invertOrbitY: s.model3dInvertOrbitY,
    panSpeed: s.model3dPanSpeed,
    smoothing: s.model3dSmoothing,
  };
}

/** Extracts the 3D scene display preferences from the app settings. */
export function model3dDisplayPrefs(s: Settings): ModelDisplayPrefs {
  return {
    background: s.model3dBackground,
    backgroundColour: s.model3dBackgroundColour,
    lighting: s.model3dLighting,
    ambientIntensity: s.model3dAmbientIntensity,
    sunIntensity: s.model3dSunIntensity,
    sunAzimuth: s.model3dSunAzimuth,
    sunElevation: s.model3dSunElevation,
    fov: s.model3dFov,
    ghostOpacity: s.model3dGhostOpacity,
    wireframe: s.model3dWireframe,
    viewDistance: clampViewDistance(s.model3dViewDistance),
  };
}

const KEY = 'nb.settings';

function load(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
    // Settings since removed are dropped, so they are not written back.
    const known = Object.entries(saved).filter(([k]) => k in DEFAULT_SETTINGS);
    const loaded: Settings = withinLimits({ ...DEFAULT_SETTINGS, ...(Object.fromEntries(known) as Partial<Settings>) });
    // Grid spacing once had a unit of its own; it now follows the unit system.
    const oldUnit = saved.gridUnit as 'in' | 'cm' | 'mm' | 'pt' | undefined;
    if (oldUnit && typeof saved.gridSize === 'number') loaded.gridSize = roundGrid(saved.gridSize * { in: 25.4, cm: 10, mm: 1, pt: 25.4 / 72 }[oldUnit], loaded.unitSystem);
    return loaded;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

let current = load();
const listeners = new Set<() => void>();

/** Pages with no scale set measure at full size, shown in the default units. */
function applyDefaultScale(s: Settings) {
  Object.assign(DEFAULT_SCALE, { unit: s.lengthUnit, areaUnit: s.areaUnit, volumeUnit: s.volumeUnit, feetInches: false, precision: UNIT_PRECISION[s.lengthUnit] });
}
applyDefaultScale(current);

export const settings = {
  get: (): Settings => current,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  set(patch: Partial<Settings>) {
    current = { ...current, ...(patch.unitSystem ? switchUnitSystem(current, patch.unitSystem) : {}), ...withinLimits(patch) };
    applyDefaultScale(current);
    try {
      localStorage.setItem(KEY, JSON.stringify(current));
    } catch {
      // Not persisted; applies for this visit.
    }
    listeners.forEach((l) => l());
  },
  reset() {
    settings.set({ ...DEFAULT_SETTINGS });
  },
  /** Preferences exported to a file, read back: unknown keys and values of the wrong type are dropped. */
  parse(json: string): Partial<Settings> {
    const raw = JSON.parse(json) as { settings?: Record<string, unknown> };
    const out: Record<string, unknown> = {};
    const defaults = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(raw.settings ?? {})) {
      const d = defaults[k];
      if (d !== undefined && v !== null && typeof v === typeof d && Array.isArray(v) === Array.isArray(d)) out[k] = v;
    }
    return withinLimits(out as Partial<Settings>);
  },
};

export function useSettings(): Settings {
  return useSyncExternalStore(settings.subscribe, settings.get);
}

/**
 * Zoom after `notches` steps. Each step scales the zoom by 1 + 2 × `stepPercent` / 100 (10 → ×1.2),
 * so a notch feels the same at 10% and at 2000%; flat percentage-point steps crawled when zoomed
 * in and leapt when zoomed out.
 */
export function steppedZoom(zoom: number, stepPercent: number, notches: number): number {
  const f = 1 + (stepPercent / 100) * 2;
  return zoom * Math.pow(f, notches);
}
