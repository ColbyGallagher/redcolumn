export interface PageSize {
  /** Width in PDF points, rotation applied. */
  width: number;
  /** Height in PDF points, rotation applied. */
  height: number;
}

/** A run of characters on one line with the same size and direction, in page space. */
export interface TextWord {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Font size in points. */
  size: number;
  /** Reading direction in radians, clockwise in page space: (cos, sin) points along the text. */
  angle: number;
}

/**
 * Annotation dictionary key under which this app stores a markup's full data (JSON) when it
 * exports, so re-opening an exported file restores markups exactly.
 */
export const APP_DATA_KEY = 'NBData';

/** An existing annotation in the PDF, in page space (points, top-left origin, y down). */
export interface PdfAnnotation {
  /** Position in the page's /Annots array. */
  index: number;
  /** PDF subtype name, e.g. `Line`, `Square`, `FreeText`, `Link`. */
  subtype: string;
  rect: { x: number; y: number; w: number; h: number };
  /** Stroke colour as #rrggbb, or null. */
  color: string | null;
  /** Interior (fill) colour, or null. */
  interior: string | null;
  opacity: number;
  borderWidth: number;
  contents: string;
  author: string;
  name: string;
  /** /IT intent, e.g. `LineDimension`, `PolygonCloud`. */
  intent: string;
  /** Has a cloudy border effect (/BE). */
  cloudy: boolean;
  /** Blend mode (/BM) is Multiply: a highlighter. */
  multiply?: boolean;
  /** Indirect object number of the annotation dictionary (0 when it is a direct object). */
  objectNumber?: number;
  /** /DA default appearance string (FreeText font and colour). */
  da: string;
  /** FreeText only: /DS default style string (alignment, margin, line height), when present. */
  ds?: string;
  /** FreeText only: /RC rich text (XHTML), when present. */
  rc?: string;
  /** FreeText only: /Q quadding (0 left, 1 centre, 2 right), when present. */
  quadding?: number;
  /** Lossless markup data this app writes into annotations it exports (JSON), if present. */
  appData: string;
  flags: number;
  vertices: [number, number][];
  ink: [number, number][][];
  line: [[number, number], [number, number]] | null;
  /** Text markup annotations: each marked line as four corners (page space), from /QuadPoints. */
  quads?: [number, number][][];
  /** FileAttachment annotations: the embedded file. */
  file?: { name: string; data: Uint8Array } | null;
  /** For Link annotations: where they go. */
  link: {
    targetPage: number | null;
    targetRect: { x: number; y: number; w: number; h: number } | null;
    uri: string | null;
    /** Another file the link opens (GoToR / Launch), e.g. `C-101.pdf`. */
    file: string | null;
  } | null;
}

/**
 * A page operation, applied in order. Page indices refer to the document as it stands when the
 * operation runs.
 */
export type PageOp =
  /** Rotate pages clockwise by quarter turns (1 = 90°). */
  | { type: 'rotate'; pages: number[]; quarterTurns: number }
  | { type: 'delete'; pages: number[] }
  /** Move pages (kept in their relative order) so the first lands at index `to` of the result. */
  | { type: 'move'; pages: number[]; to: number }
  /** Insert all pages of another PDF (`inserts[source]`) before index `at` (past the end appends). */
  | { type: 'insert'; source: number; at: number }
  /** Insert `count` blank pages of the given size (points) before index `at` (past the end appends). */
  | { type: 'blank'; at: number; count: number; width: number; height: number };

/** Document-level information (Document → Properties). */
export interface DocumentInfo {
  title: string;
  author: string;
  subject: string;
  keywords: string;
  creator: string;
  producer: string;
  /** PDF date strings (D:YYYYMMDDHHmmSS...), empty when unset. */
  creationDate: string;
  modDate: string;
  /** e.g. 17 for PDF 1.7; 0 when unknown. */
  version: number;
  /** Security handler revision, or -1 when the file is not encrypted. */
  securityRevision: number;
  /** Permission bits from the encryption dictionary (all set when unencrypted). */
  permissions: number;
  /** Digital signatures in the file. */
  signatures: number;
}

export interface TileRequest {
  docId: number;
  pageIndex: number;
  /** Device pixels per PDF point. */
  scale: number;
  /** Tile origin in device pixels at `scale`. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Draws the page content's lines one pixel wide and solid, not markups (Disable Line Weights). */
  thinLines?: boolean;
  /** Leaves unpainted page area transparent instead of white (Snapshot). */
  transparent?: boolean;
  /** Renders with PDFium's FPDF_PRINTING flag (print-mode strokes/annotations instead of screen anti-aliasing). */
  printing?: boolean;
  /**
   * Draws from the optimised render copy where it passed its check (on screen only: printing,
   * export, OCR and compare always draw the original).
   */
  copy?: boolean;
  /** Lower renders first; the viewer's own tiles are 0. */
  priority?: number;
}

/** A rendered region and what drawing it cost. */
export interface RenderResult {
  bitmap: ImageBitmap;
  /** Whole request, parse included. */
  ms: number;
  /** Parsing the page's content, when this render had to (0 when it was already parsed). */
  parseMs: number;
  /** Top-level objects on the page as drawn. */
  objects: number;
  /** Drawn from the optimised render copy. */
  fromCopy: boolean;
}

/** A page drawn from the render copy and from the original, compared. */
export interface CopyCheck {
  /** Close enough: the page is drawn from the copy from now on. */
  ok: boolean;
  /** Share of pixels that differ noticeably. */
  diff: number;
  /** Drawing the page small, parsing aside (for one of them it may have been done already). */
  originalMs: number;
  copyMs: number;
  /** Parsing the copy's page (the check is the first to): with the viewer's drawing time, what a first look at it costs. */
  copyParseMs: number;
  /** Top-level objects on the page. */
  originalObjects: number;
  copyObjects: number;
}

/** A bookmark from the PDF outline: its title, where it jumps, and its children. */
export interface OutlineItem {
  title: string;
  /** Target page, or null when the bookmark has no destination in this file. */
  pageIndex: number | null;
  /** Where on the target page, in page space: an area (FitR) or a point (XYZ, w = h = 0). */
  rect: { x: number; y: number; w: number; h: number } | null;
  /** XYZ destinations: the zoom they set (null or absent keeps the reader's zoom). */
  zoom?: number | null;
  children: OutlineItem[];
}

/** An annotation's appearance drawn to pixels: RGBA, row by row. */
export interface AnnotImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** A rectangle in page space: points, top-left origin, y down, rotation applied. */
export interface PageRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RedactRequest {
  /** Regions to clear, per page. */
  regions: {
    pageIndex: number;
    rects: PageRegion[];
    /** Outlined regions, as corners in page space (like `rects`), cleared as well. */
    polygons?: { x: number; y: number }[][];
  }[];
  /** Overlay drawn over each region (0–1 RGB), or null to leave it empty (Erase Content). */
  fill: [number, number, number] | null;
  /** Colour picture pixels inside a region become (0–1 RGB). */
  imageFill: [number, number, number];
  /** Text written on each overlay box (e.g. "REDACTED"), in `overlayTextColor`. */
  overlayText?: string;
  overlayTextColor?: [number, number, number];
  /** Remove only characters; lines, shapes and pictures in the regions are left as they are. */
  textOnly?: boolean;
  /**
   * Report the pages and areas where something reaching into a region is still there, so the caller
   * can hide it (Cut and Erase Content). Never for redaction: what is hidden stays in the file.
   */
  findCrossing?: boolean;
}

export interface RedactReport {
  /** Characters removed. */
  chars: number;
  /** Lines, shapes and forms removed (those wholly inside a region). */
  paths: number;
  /** Pictures removed or blanked in part. */
  images: number;
  /**
   * Things inside a region that could not be removed: text inside embedded forms, and forms only
   * partly inside. They stay in the file (under the overlay, if any).
   */
  skipped: number;
  /** With `findCrossing`: filled shapes and embedded forms reaching into a region that were left. */
  crossing: number;
  /**
   * With `findCrossing`: the pages that still hold content inside a region, and the regions'
   * outlines in the page's own (user space) coordinates.
   */
  hide: { pageIndex: number; areas: [number, number][][] }[];
}

/** A text object on a page (Edit Text). */
export interface TextObjectInfo {
  /** Index among the page's objects, for replacing it. */
  index: number;
  text: string;
  /** Bounds in page space. */
  rect: PageRegion;
}

export type WorkerRequest =
  | { id: number; type: 'open'; bytes: ArrayBuffer; password?: string }
  | { id: number; type: 'close'; docId: number }
  | ({ id: number; type: 'render' } & TileRequest)
  | { id: number; type: 'geometry'; docId: number; pageIndex: number }
  | { id: number; type: 'clipRegion'; docId: number; pageIndex: number; rect: PageRegion }
  | { id: number; type: 'text'; docId: number; pageIndex: number }
  | { id: number; type: 'annotations'; docId: number; pageIndex: number; includeShx?: boolean }
  | { id: number; type: 'hideAnnots'; docId: number; pageIndex: number; indices: number[] }
  | { id: number; type: 'edit'; bytes: ArrayBuffer; ops: PageOp[]; inserts: ArrayBuffer[]; rewrite?: boolean }
  | { id: number; type: 'extract'; bytes: ArrayBuffer; pages: number[] }
  | { id: number; type: 'unlock'; bytes: ArrayBuffer; password: string }
  | { id: number; type: 'create'; pages: PageSize[] }
  | { id: number; type: 'info'; docId: number }
  | { id: number; type: 'outline'; docId: number }
  | { id: number; type: 'pageLabels'; docId: number }
  | { id: number; type: 'annotImage'; docId: number; pageIndex: number; index: number; scale: number }
  | ({ id: number; type: 'redact'; bytes: ArrayBuffer } & RedactRequest)
  | { id: number; type: 'textObjectAt'; docId: number; pageIndex: number; x: number; y: number }
  | { id: number; type: 'replaceText'; bytes: ArrayBuffer; pageIndex: number; index: number; text: string }
  | { id: number; type: 'addText'; bytes: ArrayBuffer; pageIndex: number; x: number; y: number; text: string; size: number; color: [number, number, number] }
  /** Stops renders (answered with RENDER_CANCELLED); this message itself gets no answer. */
  | { id: number; type: 'cancel'; ids: number[] }
  | { id: number; type: 'bytes'; docId: number }
  | { id: number; type: 'setRenderCopy'; docId: number; bytes: ArrayBuffer | null; keepChecked?: boolean }
  | { id: number; type: 'checkCopy'; docId: number; pageIndex: number };

export type WorkerResponse =
  | { id: number; ok: true; type: 'open'; docId: number; pages: PageSize[] }
  | { id: number; ok: true; type: 'close' }
  | ({ id: number; ok: true; type: 'render' } & RenderResult)
  | { id: number; ok: true; type: 'bytes'; bytes: ArrayBuffer }
  | { id: number; ok: true; type: 'setRenderCopy' }
  | { id: number; ok: true; type: 'checkCopy'; check: CopyCheck }
  | { id: number; ok: true; type: 'clipRegion'; bytes: ArrayBuffer }
  | { id: number; ok: true; type: 'geometry'; segments: Float32Array; curves: Uint8Array; paper: Uint8Array; ms: number }
  | { id: number; ok: true; type: 'text'; words: TextWord[] }
  | { id: number; ok: true; type: 'annotations'; annotations: PdfAnnotation[] }
  | { id: number; ok: true; type: 'hideAnnots' }
  | { id: number; ok: true; type: 'edit' | 'extract' | 'create'; bytes: ArrayBuffer }
  | { id: number; ok: true; type: 'unlock'; bytes: ArrayBuffer | null }
  | { id: number; ok: true; type: 'info'; info: DocumentInfo }
  | { id: number; ok: true; type: 'outline'; outline: OutlineItem[] }
  | { id: number; ok: true; type: 'pageLabels'; labels: (string | null)[] }
  | { id: number; ok: true; type: 'annotImage'; image: AnnotImage | null }
  | { id: number; ok: true; type: 'redact'; bytes: ArrayBuffer; report: RedactReport }
  /** Pages of a redaction done so far; sent before the answer, which follows later. */
  | { id: number; ok: true; type: 'progress'; done: number; total: number }
  | { id: number; ok: true; type: 'textObjectAt'; object: TextObjectInfo | null }
  | { id: number; ok: true; type: 'replaceText'; bytes: ArrayBuffer; keptFont: boolean }
  | { id: number; ok: true; type: 'addText'; bytes: ArrayBuffer }
  | { id: number; ok: false; error: string };

/** The error message when a PDF needs a (different) password to open. */
export const NEEDS_PASSWORD = 'This PDF needs a password to open';

/** The error a render (or render-copy check) is rejected with when it was cancelled. */
export const RENDER_CANCELLED = 'Render cancelled';
