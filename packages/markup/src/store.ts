import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { DEFAULT_SCALE, elevationDatumFromLine, inPreferredLengthUnit, scalesInPreferredLengthUnit, withScalesInPreferredLengthUnit, type ElevationDatum, type GeoRegion, type Scale } from '@nb/measure';
import { SOURCE_RANK, type DetectedLink, type SheetInfo } from '@nb/sheets';
import { DEFAULT_STATUSES, type ColumnSet, type CustomColumn, type MarkupStatusDef } from './columns';
import { mergeAssemblies, sanitizeAssemblies, type Assembly } from './assemblies';
import { EMPTY_ESTIMATING, mergeEstimating, resolveAssemblies, sanitizeItems, sanitizeProductLists, sanitizeTemplates, type Estimating } from './estimating';
import { mapGeometry, type Markup, type Point } from './model';
import type { EditRule } from './ownership';
import { planAdd, planRemove, planUpdate, type AddPlan } from './editing';
import { rotatePagePoint, type PagePlan } from './pages';
import { remapBookmarks, type Bookmark, type Place } from './bookmarks';
import { scaleOfMarkup, viewportAt, type Viewport } from './viewports';
import { TYPE_INFO } from './types';
import { unchangedSinceImport } from './digest';
import { aiReviewEntries, aiReviewFromEntries, aiReviewKey, EMPTY_AI_REVIEW, remapAiOrigin, remapAiReview, sanitizeAiReview, type AiReviewChange, type AiReviewData, type AiReviewKind, type ReviewPassSettings } from './aiReview';
import { movedAlignment, orphanedLinks, peerChangesFor, planPeerChanges, planPortalSync, portalLinks, realignedPortals, relinkPlan, remapPortals, sanitizePortals, withSafeLink, type MarkupChange, type Portal, type PortalPeerChange } from './portals';
import { MIN_TRANSFORM_SCALE, type PortalTransform } from './portalGeometry';

/** Bumped when the importer reads other tools' markups differently: older documents refresh the ones not edited since. */
export const IMPORT_VERSION = 4;
import { relinkCopies } from './flowchart';
import type { AiReviewFacet, EditorContext, FileStepFacet, GeoFacet, ImportFacet, LinkFacet, MarkupDocument, PortalAlignFacet, PortalFacet, StitchFacet, TakeoffFacet, UndoResult, YjsFacet } from './document';

/**
 * `auto`: detected with high confidence and active. `review`: detected with low confidence; active
 * but flagged for a person to check. `accepted`/`rejected`: a person decided; rejected links are
 * hidden and are not re-suggested by later detection runs.
 */
export type LinkStatus = 'auto' | 'review' | 'accepted' | 'rejected';

export interface StoredLink extends DetectedLink {
  status: LinkStatus;
}

/** One stitched run of sheets: each sheet's placement in a shared space, and the pairings. */
export interface StoredStitchGroup {
  placements: {
    pageIndex: number;
    /** Affine [a, b, c, d, e, f] from page space to the group's world space. */
    toWorld: [number, number, number, number, number, number];
    clips: { point: [number, number]; normal: [number, number] }[];
    /** The part of the sheet holding the drawing; the whole page when absent. */
    region?: Point[];
  }[];
  /** `line`: the match line on sheet `a`, when known (lets a detected join be taken over by hand). */
  edges: { a: number; b: number; station: string | null; votes: number; confidence: number; line?: { p0: Point; p1: Point; contentSide: 1 | -1 } }[];
}

/** A match line the user placed by clicking its two ends (see `@nb/stitch` `ManualMatchLine`). */
export interface StoredMatchLine {
  id: string;
  pageIndex: number;
  p0: Point;
  p1: Point;
  /** Which side of the line holds this sheet's drawing: +1 along perp(p1 - p0), -1 against it. */
  contentSide: 1 | -1;
  name: string;
  /** The line on another sheet this one joins. */
  matchTo: string | null;
  /** A hand adjustment of where this line's sheet sits: along the line and across it (see `@nb/stitch` `pairFrame`). */
  offset?: [number, number];
}

/** Stitching the user set up by hand: match lines and, per sheet, the region holding the drawing. */
export interface StoredManualStitch {
  lines: StoredMatchLine[];
  regions: Record<number, Point[]>;
}

const DEFAULT_COLUMN_SET: ColumnSet = { columns: [], statuses: DEFAULT_STATUSES };

/** What else a PDF's own markups bring with them besides the markups (see `importAnnotations`). */
export interface ImportedExtras {
  /** Page scales the PDF records (pages that already have one keep it). */
  scales?: Record<number, Scale>;
  viewports?: Viewport[];
  /** Custom columns, added to the document's own (matched by name). */
  columns?: CustomColumn[];
  /** Assemblies the file was saved with, added to the document's own (matched by id, then name). */
  assemblies?: Assembly[];
  /** Catalog items, product lists and takeoff templates the file was saved with, merged likewise. */
  estimating?: Partial<Estimating>;
  /** Statuses its review states use, added where the document lacks them. */
  statuses?: MarkupStatusDef[];
  /** Bluebeam Spaces brought in (by page, /BSISpaces index). */
  spaces?: Record<number, number[]>;
  /** The document's page count, which linked pages are checked against. */
  pageCount?: number;
  /** Portals the file was saved with (/NBPortals); taken when the document has none. */
  portals?: Portal[];
  /** AI proposals waiting for review the file was saved with (/NBAIReview); taken when the document has none. */
  aiReview?: AiReviewData;
  /** The file's map registrations (geospatial PDFs); replaces those recorded before. */
  geo?: GeoRegion[];
}
/** One page's attachments, copied with the page (see `copyPages`). */
export interface PageClip {
  markups: Markup[];
  scale: Scale | null;
  elevationDatum?: ElevationDatum | null;
  viewports: Viewport[];
  /** /Annots indices of the page's PDF annotations that its markups stand for. */
  imported: number[];
  /** /BSISpaces indices likewise. */
  spaces: number[];
}
const NO_STITCH: StoredStitchGroup[] = [];
const NO_MANUAL_STITCH: StoredManualStitch = { lines: [], regions: {} };
const NO_ASSEMBLIES: Assembly[] = [];
const NO_GEO: GeoRegion[] = [];

/** The file contents markups belong to, as recorded for undo. */
export interface FileState {
  /** The contents' hash. */
  hash: string;
  /** What changed the file to these contents (empty for the contents first recorded). */
  label: string;
}
const NO_BOOKMARKS: Bookmark[] = [];
const NO_PLACES: Place[] = [];

/** Detected links at or above this confidence are active without review. */
const LINK_AUTO_CONFIDENCE = 0.75;
/** Ids of links found from taught marks (see setMarkLinks). */
const MARK_LINK = 'mark-';
/** Links an AI assistant proposed over MCP: kept across detection runs, and always reviewed by a person. */
export const AI_LINK = 'ai-';

/** Transaction origin for edits made by this client; the undo manager only tracks these. */
const LOCAL = Symbol('local');
/** Where a document's markups are kept on this device: IndexedDB, unless the app sets another (encrypted) store. */
export interface MarkupPersistence {
  whenSynced: Promise<unknown>;
  destroy(): Promise<void> | void;
}

export type MarkupPersistenceFactory = (name: string, doc: Y.Doc) => MarkupPersistence;
/** Markups in IndexedDB as they are (the default). */
export const plainMarkupPersistence: MarkupPersistenceFactory = (name, doc) => new IndexeddbPersistence(name, doc);
let persistenceFactory: MarkupPersistenceFactory = plainMarkupPersistence;

/** Sets how markups are kept on this device; call before any store opens. */
export function setMarkupPersistence(factory: MarkupPersistenceFactory | null) {
  persistenceFactory = factory ?? plainMarkupPersistence;
}

/** Origin for automatic sheet detection: persisted and synced, but not undoable. */
const DETECTION = Symbol('detection');
/** Markup IDs handed out to markups that had none, or settled after two people made the same one. */
const NUMBERING = Symbol('numbering');
/** The copies a portal keeps in step with a local edit: undone with it, and never synced again in turn. */
const PORTAL = Symbol('portal');
/** What an AI client adds through the assistant for a person to review: saved and synced, never undone by the person's Undo. */
const AI = Symbol('ai');
/** Copies following an edit made in another open document a portal links: saved, not undone here (that document's Undo does). */
const PEER = Symbol('peer');
const NO_PORTALS: Portal[] = [];

/**
 * Markups for one PDF, held in a Yjs document so offline edits persist locally (IndexedDB) and
 * merge cleanly once a sync provider is attached. Each markup is stored whole under its id;
 * concurrent edits to the same markup resolve last-writer-wins, edits to different markups merge.
 */
export class MarkupStore implements MarkupDocument, TakeoffFacet, AiReviewFacet, PortalFacet, PortalAlignFacet, LinkFacet, StitchFacet, GeoFacet, ImportFacet, FileStepFacet, YjsFacet {
  /** Who is making changes here (recorded with each status change), and the app's hooks: read at each use. */
  private readonly context: EditorContext<MarkupStore>;

  readonly doc = new Y.Doc();
  readonly yjs = {
    doc: this.doc,
    encodeState: () => Y.encodeStateAsUpdate(this.doc),
    applyUpdate: (update: Uint8Array, origin?: unknown) => Y.applyUpdate(this.doc, update, origin),
  };
  readonly map: Y.Map<Markup>;
  /** Drawing scale per page, keyed by page index. */
  readonly scales: Y.Map<Scale>;
  /** Elevation reference level (datum) per page, keyed by page index. */
  readonly elevationDatums: Y.Map<ElevationDatum>;
  /** Sheet number/title per page, keyed by page index. */
  readonly sheets: Y.Map<SheetInfo>;
  /** Hyperlinks between sheets, keyed by the link's stable id. */
  readonly links: Y.Map<StoredLink>;
  /** Viewports (page regions with their own scale), keyed by id. */
  readonly viewports: Y.Map<Viewport>;
  /** The bookmark tree (`bookmarks`) and Places (`places`), each stored whole. */
  readonly outline: Y.Map<unknown>;
  /** Small document-level flags (e.g. whether link detection has run). */
  readonly meta: Y.Map<unknown>;
  /** AI proposals waiting for review and rejected AI drafts, one entry each (see `aiReview.ts`). */
  readonly aiReviewMap: Y.Map<unknown>;
  /** The file contents the markups belong to (`current`: a {@link FileState}), so undo can step over file changes. */
  readonly files: Y.Map<FileState>;
  private fileStepping = false;
  /** The highest markup ID this store has seen handed out (undo may take `meta.seq` below it). */
  private seqHigh = 0;
  readonly undoManager: Y.UndoManager;
  private persistence: MarkupPersistence | null;
  private listeners = new Set<() => void>();
  private snapshot: Markup[] = [];
  private scaleSnapshot: Readonly<Record<number, Scale>> = {};
  private elevationDatumSnapshot: Readonly<Record<number, ElevationDatum>> = {};
  private scaleWithDatumCache = new WeakMap<Scale, { datum: ElevationDatum; scale: Scale }>();
  private sheetSnapshot: Readonly<Record<number, SheetInfo>> = {};
  private linkSnapshot: StoredLink[] = [];
  private stitchSnapshot: StoredStitchGroup[] = [];
  private manualStitchSnapshot: StoredManualStitch = NO_MANUAL_STITCH;
  private bookmarkSnapshot: Bookmark[] = [];
  private placeSnapshot: Place[] = [];
  private viewportSnapshot: Viewport[] = [];
  private geoSnapshot: GeoRegion[] = NO_GEO;
  private portalRaw: unknown = undefined;
  private portalSnapshot: Portal[] = NO_PORTALS;
  private aiReviewSnapshot: AiReviewData = EMPTY_AI_REVIEW;
  /** The document's page count when known (portals' pages past it are ignored). */
  private pageCount: number | undefined = undefined;
  private columnRaw: unknown = undefined;
  private columnSnapshot: ColumnSet = DEFAULT_COLUMN_SET;
  private assemblyRaw: unknown = undefined;
  private assemblySnapshot: Assembly[] = NO_ASSEMBLIES;
  private estimatingRaw: unknown[] = [];
  private estimatingSnapshot: Estimating = EMPTY_ESTIMATING;
  private resolvedSnapshot: Assembly[] = NO_ASSEMBLIES;
  private resolvedFor: unknown = undefined;
  private locked = false;
  private editRule: EditRule | null = null;
  /** Some markup is a connector, so moving markups may need connectors re-routed. */
  private hasConnectors = false;

  readonly fileHash: string;

  /** The document's key: the id it was opened with. */
  get key(): string {
    return this.fileHash;
  }

  private constructor(fileHash: string, persist: boolean, context: EditorContext<MarkupStore>) {
    this.fileHash = fileHash;
    this.context = context;
    this.map = this.doc.getMap<Markup>('markups');
    this.scales = this.doc.getMap<Scale>('scales');
    this.elevationDatums = this.doc.getMap<ElevationDatum>('elevationDatums');
    this.sheets = this.doc.getMap<SheetInfo>('sheets');
    this.links = this.doc.getMap<StoredLink>('links');
    this.meta = this.doc.getMap('meta');
    this.outline = this.doc.getMap('outline');
    this.viewports = this.doc.getMap<Viewport>('viewports');
    this.files = this.doc.getMap<FileState>('files');
    this.aiReviewMap = this.doc.getMap('aiReview');
    this.undoManager = new Y.UndoManager([this.map, this.scales, this.elevationDatums, this.sheets, this.links, this.outline, this.viewports, this.files, this.meta, this.aiReviewMap], { trackedOrigins: new Set<unknown>([LOCAL, PORTAL]), captureTimeout: 300 });
    // Each undo step is labelled with what it did, for the Undo History list.
    const label = (event: { stackItem: { meta: Map<unknown, unknown> }; changedParentTypes: Map<Y.AbstractType<Y.YEvent<never>>, Y.YEvent<never>[]> }) => {
      const text = event.changedParentTypes.has(this.files as never) ? (this.files.get('current')?.label || 'Change document') : describeChange(event.changedParentTypes, this.map, this.scales, this.elevationDatums, this.viewports, this.outline, this.meta, this.aiReviewMap);
      const had = event.stackItem.meta.get('label') as string | undefined;
      // Changes merged into one step (typing, dragging) keep the first description unless it said less.
      if (!had || had === 'Edit') event.stackItem.meta.set('label', text);
      if (!event.stackItem.meta.has('at')) event.stackItem.meta.set('at', Date.now());
    };
    this.undoManager.on('stack-item-added', label as never);
    this.undoManager.on('stack-item-updated', label as never);
    this.undoManager.on('stack-item-popped', ((event: { changedParentTypes: Map<unknown, unknown> }) => {
      // Undo does not take markup IDs back: a number handed out is never handed out again.
      if (((this.meta.get('seq') as number | undefined) ?? 0) < this.seqHigh) this.doc.transact(() => this.meta.set('seq', this.seqHigh), NUMBERING);
      // Undoing or redoing a file change: the app is asked to bring the file's contents back.
      const now = event.changedParentTypes.has(this.files) ? this.files.get('current') : undefined;
      if (now) this.context.onFileRestored?.(this, now.hash);
    }) as never);
    this.persistence = persist ? persistenceFactory(`nb-markups-${fileHash}`, this.doc) : null;
    this.doc.on('afterTransaction', (tr: Y.Transaction) => {
      // Edits made here, and undoing or redoing them (not loading, detection or other people's edits).
      if (tr.changed.size && (tr.origin === LOCAL || tr.origin === PORTAL || tr.origin === AI || tr.origin === PEER || tr.origin === this.undoManager)) this.edits++;
      if (tr.changed.has(this.map as Y.AbstractType<any>)) this.lastEditOwn = tr.origin === LOCAL || tr.origin === PORTAL;
      // Portals: what this edit means for the other copies, worked out against the markups before it.
      const portalChanges = tr.origin === LOCAL && !this.fileStepping && this.portalSnapshot.length ? this.changedMarkups(tr) : null;
      // Undoing or redoing here changes copies in the other documents a portal links, too.
      const undone = tr.origin === this.undoManager && this.peerListeners.size && this.portalSnapshot.some((p) => p.peers?.length) ? this.changedMarkups(tr) : null;
      if (tr.changed.size) this.refresh(tr.changed);
      if (portalChanges?.length) this.syncPortals(portalChanges);
      const outgoing = portalChanges ?? undone;
      if (outgoing?.length && this.peerListeners.size) this.sendToPeers(outgoing);
      const seq = (this.meta.get('seq') as number | undefined) ?? 0;
      if (seq > this.seqHigh) this.seqHigh = seq;
      // Markups that arrive without an ID (stored before IDs, or from an older version in a Live
      // Session), or with one someone else handed out at the same time, are numbered once the
      // change has landed.
      if (tr.changed.has(this.map as Y.AbstractType<any>) && tr.origin !== NUMBERING && tr.origin !== LOCAL && tr.origin !== PORTAL && tr.origin !== PEER) this.scheduleNumbering();
    });
  }

  private numberingQueued = false;
  private destroyed = false;

  private scheduleNumbering() {
    if (this.numberingQueued) return;
    this.numberingQueued = true;
    queueMicrotask(() => {
      this.numberingQueued = false;
      if (!this.destroyed) this.numberMarkups();
    });
  }

  /** The highest markup ID handed out so far: kept in `meta`, so a deleted markup's ID is never reused. */
  private lastSeq(): number {
    let max = (this.meta.get('seq') as number | undefined) ?? 0;
    for (const m of this.map.values()) if (m.seq && m.seq > max) max = m.seq;
    return max;
  }

  /**
   * Gives markups without an ID the next ones, in the order they were made, and settles IDs handed
   * out twice: two people in a Live Session or Project adding a markup at the same moment both take
   * the next number. The markup made first keeps it; later ones move to new numbers after the
   * highest. Every copy of the document works out the same plan from the same markups, so they
   * agree; each renumbers only markups it may edit, so a duplicate on someone else's markup waits
   * for them (or the host) to be online.
   */
  numberMarkups() {
    if (this.locked) return;
    // Almost always every markup has an ID of its own: find that out without sorting them all.
    const ids = new Set<number>();
    let unsettled = false;
    for (const m of this.map.values()) {
      if (!m.seq || ids.has(m.seq)) {
        unsettled = true;
        break;
      }
      ids.add(m.seq);
    }
    if (!unsettled) return;
    const order = (a: Markup, b: Markup) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const taken = new Set<number>();
    const pending: Markup[] = [];
    for (const m of [...this.map.values()].sort(order)) {
      if (m.seq && !taken.has(m.seq)) taken.add(m.seq);
      else pending.push(m);
    }
    if (!pending.length) return;
    let next = (this.meta.get('seq') as number | undefined) ?? 0;
    for (const n of taken) if (n > next) next = n;
    const plan = pending.map((m) => [m, ++next] as const);
    const mine = plan.filter(([m]) => this.mayEdit(m));
    if (!mine.length) return;
    this.doc.transact(() => {
      for (const [m, seq] of mine) this.map.set(m.id, { ...m, seq });
      if (next > ((this.meta.get('seq') as number | undefined) ?? 0)) this.meta.set('seq', next);
    }, NUMBERING);
  }

  private edits = 0;

  /** Counts changes made here since the store opened; a different count than at the last save means unsaved changes. */
  get editCount(): number {
    return this.edits;
  }

  /**
   * Rebuilds the snapshots of the maps in `changed` (all of them when omitted) and notifies
   * listeners. Snapshots of unchanged maps keep their identity, so React skips what reads them.
   */
  private refresh(changed?: ReadonlyMap<Y.AbstractType<any>, unknown>) {
    const has = (t: Y.AbstractType<any>) => !changed || changed.has(t);
    if (has(this.map)) {
      this.snapshot = [...this.map.values()];
      this.hasConnectors = this.snapshot.some((m) => m.type === 'connector');
    }
    if (has(this.scales)) this.scaleSnapshot = Object.fromEntries([...this.scales.entries()].map(([k, v]) => [Number(k), v]));
    if (has(this.elevationDatums)) this.elevationDatumSnapshot = Object.fromEntries([...this.elevationDatums.entries()].map(([k, v]) => [Number(k), v]));
    if (has(this.sheets)) this.sheetSnapshot = Object.fromEntries([...this.sheets.entries()].map(([k, v]) => [Number(k), v]));
    if (has(this.links)) this.linkSnapshot = [...this.links.values()];
    if (has(this.viewports)) this.viewportSnapshot = [...this.viewports.values()];
    // Checked as it is read: Live Session peers write this map too.
    if (has(this.aiReviewMap)) this.aiReviewSnapshot = this.aiReviewMap.size ? aiReviewFromEntries(this.aiReviewMap.entries(), this.pageCount) : EMPTY_AI_REVIEW;
    if (has(this.meta)) {
      this.stitchSnapshot = (this.meta.get('stitch') as StoredStitchGroup[] | undefined) ?? NO_STITCH;
      const manual = this.meta.get('manualStitch') as StoredManualStitch | undefined;
      this.manualStitchSnapshot = manual ?? NO_MANUAL_STITCH;
      this.geoSnapshot = (this.meta.get('geo') as GeoRegion[] | undefined) ?? NO_GEO;
      const portals = this.meta.get('portals');
      if (portals !== this.portalRaw) {
        this.portalRaw = portals;
        // Checked here as well as on import: Live Session peers write this map too.
        this.portalSnapshot = portals ? sanitizePortals(portals, this.pageCount) : NO_PORTALS;
      }
      const raw = this.meta.get('columns');
      if (raw !== this.columnRaw) {
        this.columnRaw = raw;
        const set = raw as Partial<ColumnSet> | undefined;
        this.columnSnapshot = set ? { columns: set.columns ?? [], statuses: set.statuses?.length ? set.statuses : DEFAULT_STATUSES } : DEFAULT_COLUMN_SET;
      }
      const assemblies = this.meta.get('assemblies');
      if (assemblies !== this.assemblyRaw) {
        this.assemblyRaw = assemblies;
        // Checked here as well as on import: Live Session peers write this map too.
        this.assemblySnapshot = assemblies ? sanitizeAssemblies(assemblies) : NO_ASSEMBLIES;
      }
      const est = [this.meta.get('items'), this.meta.get('productLists'), this.meta.get('templates')];
      const estChanged = est.some((v, i) => v !== this.estimatingRaw[i]);
      if (estChanged) {
        this.estimatingRaw = est;
        this.estimatingSnapshot = est.every((v) => v === undefined) ? EMPTY_ESTIMATING : { items: sanitizeItems(est[0]), productLists: sanitizeProductLists(est[1]), templates: sanitizeTemplates(est[2]) };
      }
      if (estChanged || assemblies !== this.resolvedFor) {
        this.resolvedFor = assemblies;
        this.resolvedSnapshot = resolveAssemblies(this.assemblySnapshot, this.estimatingSnapshot.items, this.estimatingSnapshot.productLists);
      }
    }
    if (has(this.outline)) {
      this.bookmarkSnapshot = (this.outline.get('bookmarks') as Bookmark[] | undefined) ?? NO_BOOKMARKS;
      this.placeSnapshot = (this.outline.get('places') as Place[] | undefined) ?? NO_PLACES;
    }
    this.notify();
  }

  private notify() {
    for (const l of this.listeners) l();
  }

  /**
   * Read-only stores ignore every edit (a finished Live Session, or one where the host has locked
   * markups): the sync server would drop them, so they must not appear locally either.
   */
  get readOnly(): boolean {
    return this.locked;
  }

  setReadOnly(readOnly: boolean) {
    if (this.locked === readOnly) return;
    this.locked = readOnly;
    this.notify();
  }

  /**
   * Limits which markups this person may change beyond their status and replies (a Live Session
   * where they may edit only their own); null lifts the limit. Edits to others' markups are ignored.
   */
  setEditRule(rule: EditRule | null) {
    if (this.editRule === rule) return;
    this.editRule = rule;
    this.notify();
  }

  /** Whether this person may change the markup itself, not only its status and replies. */
  mayEdit(m: Pick<Markup, 'author'>): boolean {
    return !this.editRule || this.editRule(m);
  }

  /**
   * Opens a document's markups; `persist: false` keeps them in memory only (tests). `context` says
   * who is making changes and what the app hears; without one, changes are signed with no name.
   */
  static async open(fileHash: string, { persist = true, context = { actor: { id: null, name: '' } } }: { persist?: boolean; context?: EditorContext<MarkupStore> } = {}): Promise<MarkupStore> {
    const store = new MarkupStore(fileHash, persist, context);
    await store.persistence?.whenSynced;
    store.refresh();
    return store;
  }

  /** The page's scale, or the 1:1 default when none has been set. */
  scaleFor(pageIndex: number): Scale {
    const own = this.scaleSnapshot[pageIndex];
    // Lengths in the preferred unit (Preferences › Units); what is stored is unchanged.
    const base = own ? inPreferredLengthUnit(own) : DEFAULT_SCALE;
    const datum = this.elevationDatumSnapshot[pageIndex];
    if (!datum) return base;
    const hit = this.scaleWithDatumCache.get(base);
    if (hit && hit.datum === datum) return hit.scale;
    const combined: Scale = { ...base, elevationDatum: datum };
    this.scaleWithDatumCache.set(base, { datum, scale: combined });
    return combined;
  }

  /** The scale at a point: its viewport's, else the page's. */
  scaleAt(pageIndex: number, p: Point): Scale {
    const vp = viewportAt(this.allViewports(), pageIndex, p)?.scale;
    const page = this.scaleFor(pageIndex);
    if (!vp) return page;
    return page.elevationDatum && !vp.elevationDatum ? { ...vp, elevationDatum: page.elevationDatum } : vp;
  }

  /** The scale a markup is measured at: its viewport's, else its page's. */
  scaleOf(m: Pick<Markup, 'points' | 'pageIndex' | 'measureScale'>): Scale {
    return scaleOfMarkup(m, this.scaleFor(m.pageIndex), this.allViewports());
  }

  /** The file's map registrations (geospatial PDFs), stable until the next change. */
  allGeoRegions(): GeoRegion[] {
    return this.geoSnapshot;
  }

  /** Whether the file was read for map registrations (documents imported before that was read). */
  geoChecked(): boolean {
    return this.meta.get('geoChecked') === true;
  }

  /** Records the file's map registrations, read from its bytes (pages registered here keep theirs). */
  setGeoRegions(regions: GeoRegion[]) {
    if (this.locked) return;
    const edited = new Set(this.geoEditedPages());
    this.doc.transact(() => {
      this.meta.set('geo', [...regions.filter((r) => !edited.has(r.pageIndex)), ...this.geoSnapshot.filter((r) => edited.has(r.pageIndex))]);
      this.meta.set('geoChecked', true);
    }, DETECTION);
  }

  /** Pages whose map registration was made (or removed) here, which replaces the file's on export. */
  geoEditedPages(): number[] {
    return (this.meta.get('geoEdited') as number[] | undefined) ?? [];
  }

  /** The registrations made here, by page, for export (an empty list removes the file's). */
  editedGeo(): Record<number, GeoRegion[]> {
    return Object.fromEntries(this.geoEditedPages().map((p) => [p, this.geoSnapshot.filter((r) => r.pageIndex === p)]));
  }

  /** Registers a page to the earth (Geospatial panel), replacing what it had; an empty list removes it. */
  setPageGeo(pageIndex: number, regions: GeoRegion[]) {
    this.setPagesGeo({ [pageIndex]: regions });
  }

  /** Registers several pages at once (a stitch's sheets), as one undo step. */
  setPagesGeo(byPage: Readonly<Record<number, GeoRegion[]>>) {
    if (this.locked) return;
    const pages = new Set(Object.keys(byPage).map(Number));
    if (!pages.size) return;
    this.undoManager.stopCapturing();
    const edited = this.geoEditedPages();
    this.doc.transact(() => {
      const added = [...pages].flatMap((p) => byPage[p]!.map((r) => ({ ...r, pageIndex: p })));
      this.meta.set('geo', [...this.geoSnapshot.filter((r) => !pages.has(r.pageIndex)), ...added]);
      this.meta.set('geoEdited', [...new Set([...edited, ...pages])]);
    }, LOCAL);
  }

  /** Every viewport (stable until the next change). */
  allViewports(): Viewport[] {
    return withScalesInPreferredLengthUnit(this.viewportSnapshot);
  }

  setViewport(v: Viewport) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.viewports.set(v.id, v), LOCAL);
  }

  removeViewport(id: string) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.viewports.delete(id), LOCAL);
  }

  hasScale(pageIndex: number): boolean {
    return pageIndex in this.scaleSnapshot;
  }

  /** Whether a point has a real scale: a calibrated viewport's, else its page's. */
  isScaledAt(pageIndex: number, p: Point): boolean {
    const viewport = viewportAt(this.viewportSnapshot, pageIndex, p);
    if (viewport && viewport.scale.metersPerPoint !== DEFAULT_SCALE.metersPerPoint) return true;
    return this.hasScale(pageIndex);
  }

  /** Stable object until the next change (safe for React's useSyncExternalStore). */
  allScales(): Readonly<Record<number, Scale>> {
    return scalesInPreferredLengthUnit(this.scaleSnapshot);
  }

  setScale(pageIndexes: Iterable<number>, scale: Scale) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => {
      for (const i of pageIndexes) this.scales.set(String(i), scale);
    }, LOCAL);
  }

  /** A different scale on each of several pages, as one undo step. */
  setScales(entries: Iterable<readonly [number, Scale]>) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => {
      for (const [i, scale] of entries) this.scales.set(String(i), scale);
    }, LOCAL);
  }

  /** The page's elevation reference level (datum), or null when not set. */
  elevationDatum(pageIndex: number): ElevationDatum | null {
    return this.elevationDatumSnapshot[pageIndex] ?? null;
  }

  /** Every page's elevation datum (stable until the next change). */
  allElevationDatums(): Readonly<Record<number, ElevationDatum>> {
    return this.elevationDatumSnapshot;
  }

  /** Sets or clears a page's elevation reference level (datum). */
  setElevationDatum(pageIndex: number, datum: ElevationDatum | null) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => {
      if (datum) this.elevationDatums.set(String(pageIndex), datum);
      else this.elevationDatums.delete(String(pageIndex));
    }, LOCAL);
  }

  /** Stable object until the next change (safe for React's useSyncExternalStore). */
  allSheets(): Readonly<Record<number, SheetInfo>> {
    return this.sheetSnapshot;
  }

  /**
   * Records detected sheet info. An entry only replaces one from an equal or weaker source, so an
   * AI result never overwrites a manual edit and a re-run of text detection never overwrites AI.
   */
  setDetectedSheets(entries: Iterable<[pageIndex: number, info: SheetInfo]>) {
    if (this.locked) return;
    this.doc.transact(() => {
      for (const [i, info] of entries) {
        const current = this.sheets.get(String(i));
        if (!current || SOURCE_RANK[info.source] >= SOURCE_RANK[current.source]) this.sheets.set(String(i), info);
      }
    }, DETECTION);
  }

  /**
   * Chooses the drawing standard this document is read with (its id, and a hash of what it holds,
   * so a changed standard reads the set again), or none. Sheet info the previous standard read is
   * removed, so text detection and other sources can fill those pages again.
   */
  setDrawingStandard(standard: { id: string; hash: string } | null) {
    if (this.locked) return;
    this.doc.transact(() => {
      for (const [key, info] of this.sheets) if (info.source === 'standard') this.sheets.delete(key);
      if (standard) this.meta.set('drawingStandard', { id: standard.id, hash: standard.hash });
      else this.meta.delete('drawingStandard');
    }, DETECTION);
  }

  /** Drawing standards a person said this document is not drawn to, so they are not suggested again. */
  declinedStandards(): string[] {
    const v = this.meta.get('declinedStandards');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  }

  declineStandard(id: string) {
    if (this.locked) return;
    this.doc.transact(() => this.meta.set('declinedStandards', [...new Set([...this.declinedStandards(), id])]), DETECTION);
  }

  /** The drawing standard this document was last read with, if any (see setDrawingStandard). */
  drawingStandard(): { id: string; hash: string } | null {
    const v = this.meta.get('drawingStandard') as { id?: unknown; hash?: unknown } | undefined;
    return v && typeof v.id === 'string' && typeof v.hash === 'string' ? { id: v.id, hash: v.hash } : null;
  }

  /** Stable array until the next change (safe for React's useSyncExternalStore). */
  allLinks(): StoredLink[] {
    return this.linkSnapshot;
  }

  linksDetected(): boolean {
    return this.meta.get('linksDetected') === true;
  }

  /** Ids of the taught marks this document was last searched for (see setMarkLinks). */
  marksSearched(): string[] {
    return (this.meta.get('marksSearched') as string[] | undefined) ?? [];
  }

  /**
   * Replaces automatically detected links with a new detection run. Links a person accepted or
   * rejected keep that decision (matched by stable id); stale undecided links are removed.
   */
  setDetectedLinks(detected: readonly DetectedLink[]) {
    if (this.locked) return;
    // Callouts already covered by a link that came with the PDF are not suggested again.
    const pdfLinks = [...this.links.values()].filter((l) => l.id.startsWith('pdf-'));
    const overlaps = (a: DetectedLink, b: DetectedLink) => {
      const w = Math.min(a.rect.x + a.rect.w, b.rect.x + b.rect.w) - Math.max(a.rect.x, b.rect.x);
      const h = Math.min(a.rect.y + a.rect.h, b.rect.y + b.rect.h) - Math.max(a.rect.y, b.rect.y);
      return w > 0 && h > 0 && w * h > 0.5 * Math.min(a.rect.w * a.rect.h, b.rect.w * b.rect.h);
    };
    detected = detected.filter((l) => !pdfLinks.some((p) => p.pageIndex === l.pageIndex && overlaps(p, l)));
    this.doc.transact(() => {
      const fresh = new Set(detected.map((l) => l.id));
      for (const [id, link] of this.links) {
        if (!fresh.has(id) && !id.startsWith('pdf-') && !id.startsWith(MARK_LINK) && !id.startsWith(AI_LINK) && (link.status === 'auto' || link.status === 'review')) this.links.delete(id);
      }
      for (const l of detected) {
        const current = this.links.get(l.id);
        const decided = current && (current.status === 'accepted' || current.status === 'rejected');
        const status: LinkStatus = decided ? current.status : l.confidence >= LINK_AUTO_CONFIDENCE ? 'auto' : 'review';
        this.links.set(l.id, { ...l, status });
      }
      this.meta.set('linksDetected', true);
    }, DETECTION);
  }

  /**
   * Replaces the link candidates found from taught marks (ids starting `mark-`). Every one waits
   * in review until a person keeps it; decisions stick across runs, as for detected links. Places
   * already linked another way (from the text or the PDF) are not suggested again. `markIds` are
   * the taught marks searched for.
   */
  setMarkLinks(found: readonly DetectedLink[], markIds: readonly string[]) {
    if (this.locked) return;
    const others = [...this.links.values()].filter((l) => !l.id.startsWith(MARK_LINK) && !l.id.startsWith(AI_LINK) && l.status !== 'rejected');
    const overlaps = (a: DetectedLink, b: DetectedLink) => {
      const w = Math.min(a.rect.x + a.rect.w, b.rect.x + b.rect.w) - Math.max(a.rect.x, b.rect.x);
      const h = Math.min(a.rect.y + a.rect.h, b.rect.y + b.rect.h) - Math.max(a.rect.y, b.rect.y);
      return w > 0 && h > 0 && w * h > 0.5 * Math.min(a.rect.w * a.rect.h, b.rect.w * b.rect.h);
    };
    found = found.filter((l) => l.id.startsWith(MARK_LINK) && !others.some((o) => o.pageIndex === l.pageIndex && overlaps(o, l)));
    this.doc.transact(() => {
      const fresh = new Set(found.map((l) => l.id));
      for (const [id, link] of this.links) if (id.startsWith(MARK_LINK) && !fresh.has(id) && link.status === 'review') this.links.delete(id);
      for (const l of found) {
        const current = this.links.get(l.id);
        const decided = current && (current.status === 'accepted' || current.status === 'rejected');
        this.links.set(l.id, { ...l, status: decided ? current.status : 'review' });
      }
      this.meta.set('marksSearched', [...markIds]);
    }, DETECTION);
  }

  /**
   * Adds links an AI assistant proposed (ids get the `ai-` prefix). Each waits in review for a
   * person; one already decided keeps its decision. One undo step. Returns the stored ids.
   */
  proposeLinks(links: readonly DetectedLink[]): string[] {
    if (this.locked) return [];
    const ids = links.map((l) => (l.id.startsWith(AI_LINK) ? l.id : AI_LINK + l.id));
    this.undoManager.stopCapturing();
    this.doc.transact(() => {
      links.forEach((l, i) => {
        const current = this.links.get(ids[i]!);
        const decided = current && (current.status === 'accepted' || current.status === 'rejected');
        this.links.set(ids[i]!, { ...l, id: ids[i]!, status: decided ? current.status : 'review' });
      });
    }, LOCAL);
    return ids;
  }

  /** Stitched sheet groups (stable until the next change). */
  stitchGroups(): StoredStitchGroup[] {
    return this.stitchSnapshot;
  }

  stitchDetected(): boolean {
    return this.meta.has('stitch');
  }

  setStitch(groups: StoredStitchGroup[]) {
    if (this.locked) return;
    this.doc.transact(() => this.meta.set('stitch', groups), DETECTION);
  }

  /** Match lines and drawing regions the user placed (stable until the next change). */
  manualStitch(): StoredManualStitch {
    return this.manualStitchSnapshot;
  }

  /** Replaces the hand-placed stitching (one undo step). */
  setManualStitch(next: StoredManualStitch) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => {
      if (!next.lines.length && !Object.keys(next.regions).length) this.meta.delete('manualStitch');
      else this.meta.set('manualStitch', next);
    }, LOCAL);
  }

  setLinkStatus(id: string, status: LinkStatus) {
    if (this.locked) return;
    const link = this.links.get(id);
    if (!link) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.links.set(id, { ...link, status }), LOCAL);
  }

  /** The bookmark tree (stable until the next change). */
  bookmarks(): Bookmark[] {
    return this.bookmarkSnapshot;
  }

  places(): Place[] {
    return this.placeSnapshot;
  }

  setBookmarks(tree: Bookmark[]) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.outline.set('bookmarks', tree), LOCAL);
  }

  setPlaces(places: Place[]) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.outline.set('places', places), LOCAL);
  }

  /** Whether the PDF's own outline has been read in (after which the tree here is the outline). */
  outlineImported(): boolean {
    return this.meta.get('outlineImported') === true;
  }

  /** One-time import of the PDF's bookmarks; not undoable. */
  importOutline(tree: Bookmark[]) {
    if (this.locked) return;
    this.doc.transact(() => {
      if (!this.outline.has('bookmarks')) this.outline.set('bookmarks', tree);
      this.meta.set('outlineImported', true);
    }, DETECTION);
  }

  annotationsImported(): boolean {
    return this.meta.get('annotationsImported') === true;
  }

  /** Which version of the importer read this document's own markups (0 before versions were kept). */
  importVersion(): number {
    return (this.meta.get('importVersion') as number | undefined) ?? 0;
  }

  /**
   * Reads other tools' markups again with a newer importer: those not edited since they were
   * imported are replaced by the fresh reading (same ID and place in the order); edited and deleted
   * ones are left as they are. Not an undo step.
   */
  refreshImported(markups: readonly Markup[], version: number) {
    if (this.locked) return;
    this.doc.transact(() => {
      for (const m of markups) {
        const old = this.map.get(m.id);
        if (!old || !old.pdfAnnot || !unchangedSinceImport(old)) continue;
        this.map.set(m.id, { ...m, seq: old.seq, createdAt: old.createdAt, modifiedAt: old.modifiedAt });
      }
      this.meta.set('importVersion', version);
    }, DETECTION);
  }

  /** True after image markups imported as empty rectangles have been checked once. */
  imageMarkupsChecked(): boolean {
    return this.meta.get('imageMarkupsChecked') === true;
  }

  /** Records that image markups were checked, so opening the file does not scan them again. */
  setImageMarkupsChecked() {
    if (this.locked || this.imageMarkupsChecked()) return;
    this.doc.transact(() => this.meta.set('imageMarkupsChecked', true), DETECTION);
  }

  /**
   * Gives image markups that were imported as empty rectangles their pictures back. Not an undo
   * step: it restores what the PDF already showed.
   */
  restoreImageMarkups(patches: readonly { id: string; image: string; points: Markup['points'] }[]) {
    if (this.locked) return;
    const mine = patches.filter((p) => {
      const m = this.map.get(p.id);
      return !!m && this.mayEdit(m) && (m.type !== 'image' || !m.image);
    });
    if (!mine.length) return;
    this.doc.transact(() => {
      for (const p of mine) {
        const current = this.map.get(p.id)!;
        this.map.set(p.id, { ...current, type: 'image', image: p.image, points: p.points, style: { ...current.style, fill: null, width: 0 } });
      }
    }, DETECTION);
  }

  /**
   * Existing PDF annotations now represented here, by page and /Annots index. They stay hidden
   * while viewing (even if the markup is later deleted) and are replaced on export.
   */
  importedAnnotations(): Record<number, number[]> {
    return (this.meta.get('importedAnnotations') as Record<number, number[]> | undefined) ?? {};
  }

  /** The PDF's own Bluebeam Spaces now represented here, by page and /BSISpaces index. */
  importedSpaces(): Record<number, number[]> {
    return (this.meta.get('importedSpaces') as Record<number, number[]> | undefined) ?? {};
  }

  /**
   * One-time import of the PDF's own markups and links (and the scales, viewports, columns and
   * statuses they come with). Runs once per document: afterwards the imported markups are edited
   * here like any others.
   */
  importAnnotations(markups: readonly Markup[], links: readonly DetectedLink[], imported: Record<number, number[]>, extras: ImportedExtras = {}) {
    if (this.locked) return;
    this.doc.transact(() => {
      let seq = this.lastSeq();
      for (const raw of markups) {
        if (this.map.has(raw.id)) continue;
        // The portal link came out of the file: check it before keeping it.
        const m = withSafeLink(raw);
        this.map.set(m.id, m.seq ? m : { ...m, seq: ++seq });
      }
      if (seq > ((this.meta.get('seq') as number | undefined) ?? 0)) this.meta.set('seq', seq);
      for (const l of links) if (!this.links.has(l.id)) this.links.set(l.id, { ...l, status: 'accepted' });
      for (const [page, scale] of Object.entries(extras.scales ?? {})) if (!this.scales.has(page)) this.scales.set(page, scale);
      for (const v of extras.viewports ?? []) if (!this.viewports.has(v.id)) this.viewports.set(v.id, v);
      if (extras.columns?.length || extras.statuses?.length) {
        const set = this.columnSet();
        const names = new Set(set.columns.map((c) => c.name.trim().toLowerCase()));
        const ids = new Set(set.statuses.map((x) => x.id));
        const columns = [...set.columns, ...(extras.columns ?? []).filter((c) => {
          const key = c.name.trim().toLowerCase();
          return !names.has(key) && !!names.add(key);
        })];
        const statuses = [...set.statuses, ...(extras.statuses ?? []).filter((x) => !ids.has(x.id))];
        if (columns.length !== set.columns.length || statuses.length !== set.statuses.length) this.meta.set('columns', { columns, statuses });
      }
      if (extras.assemblies?.length) this.meta.set('assemblies', mergeAssemblies(this.assemblies(), extras.assemblies));
      if (extras.estimating) this.writeEstimating(mergeEstimating(this.estimating(), extras.estimating));
      if (extras.pageCount !== undefined) this.pageCount = extras.pageCount;
      if (extras.portals?.length && !this.meta.has('portals')) this.meta.set('portals', sanitizePortals(extras.portals, this.pageCount));
      if (extras.aiReview && !this.aiReviewMap.size) this.applyAiReview({ ...sanitizeAiReview(extras.aiReview, this.pageCount) });
      if (extras.aiReview?.reviewPass?.enabled && !this.meta.has('reviewPass')) this.meta.set('reviewPass', { enabled: true });
      // Copies whose portal the file does not have (or no longer links their page) are ordinary markups.
      this.stripOrphanLinks(sanitizePortals(this.meta.get('portals'), this.pageCount));
      this.meta.set('importedAnnotations', imported);
      if (extras.spaces) this.meta.set('importedSpaces', extras.spaces);
      if (extras.geo) {
        // Pages registered by hand while the file was being read keep their registration.
        const edited = new Set(this.geoEditedPages());
        this.meta.set('geo', [...extras.geo.filter((r) => !edited.has(r.pageIndex)), ...this.geoSnapshot.filter((r) => edited.has(r.pageIndex))]);
        this.meta.set('geoChecked', true);
      }
      this.meta.set('annotationsImported', true);
      this.meta.set('importVersion', IMPORT_VERSION);
    }, DETECTION);
  }

  /**
   * Follows the PDF through page operations (delete, move, insert, rotate): every markup, scale,
   * sheet, link and imported-annotation record moves to its page's new index, geometry on rotated
   * pages is rotated with the page, and anything on deleted pages is dropped. Stitching is cleared
   * to be recomputed. Undo history is cleared: it refers to the old page numbers.
   */
  remapPages(plan: PagePlan, oldSizes: readonly { width: number; height: number }[]) {
    if (this.locked) return;
    const to = (i: number) => plan.oldToNew[i] ?? null;
    const turn = (page: number, p: readonly [number, number]): Point => {
      const size = oldSizes[page];
      return size && plan.turns[page] ? rotatePagePoint([p[0], p[1]], size.width, size.height, plan.turns[page]!) : [p[0], p[1]];
    };
    const turnRect = (page: number, r: { x: number; y: number; w: number; h: number }) => {
      const a = turn(page, [r.x, r.y]);
      const b = turn(page, [r.x + r.w, r.y + r.h]);
      return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(b[0] - a[0]), h: Math.abs(b[1] - a[1]) };
    };
    this.doc.transact(() => {
      for (const [id, m] of [...this.map.entries()]) {
        const n = to(m.pageIndex);
        if (n === null) this.map.delete(id);
        else {
          const moved: Markup = turnedWithPage({ ...m, pageIndex: n, ...mapGeometry(m, (p) => turn(m.pageIndex, p)) }, m, plan.turns[m.pageIndex] ?? 0);
          const next: Markup = m.ai ? remapAiOrigin(moved, m.pageIndex, to, turn, turnRect) : moved;
          // Hyperlinks to a page follow it; one whose target page was deleted loses its action.
          if (m.link?.kind === 'page') {
            const t = to(m.link.pageIndex);
            if (t === null) delete next.link;
            else next.link = { kind: 'page', pageIndex: t, rect: m.link.rect ? turnRect(m.link.pageIndex, m.link.rect) : null };
          }
          this.map.set(id, next);
        }
      }
      for (const [id, l] of [...this.links.entries()]) {
        const from = to(l.pageIndex);
        const target = to(l.targetPage);
        if (from === null || target === null) this.links.delete(id);
        else this.links.set(id, { ...l, pageIndex: from, targetPage: target, rect: turnRect(l.pageIndex, l.rect), targetRect: l.targetRect ? turnRect(l.targetPage, l.targetRect) : null });
      }
      for (const ymap of [this.scales, this.sheets] as Y.Map<unknown>[]) {
        const entries = [...ymap.entries()];
        ymap.clear();
        for (const [k, v] of entries) {
          const n = to(Number(k));
          if (n !== null) ymap.set(String(n), v);
        }
      }
      {
        const entries = [...this.elevationDatums.entries()];
        this.elevationDatums.clear();
        for (const [k, d] of entries) {
          const oldPage = Number(k);
          const n = to(oldPage);
          if (n === null) continue;
          if (d.line) {
            const p0 = turn(oldPage, [d.line[0][0], d.line[0][1]]);
            const p1 = turn(oldPage, [d.line[1][0], d.line[1][1]]);
            this.elevationDatums.set(String(n), elevationDatumFromLine(p0, p1, d.elevation));
          } else {
            const o = turn(oldPage, [d.origin[0], d.origin[1]]);
            const tip = turn(oldPage, [d.origin[0] + d.up[0], d.origin[1] + d.up[1]]);
            const ux = tip[0] - o[0];
            const uy = tip[1] - o[1];
            const len = Math.hypot(ux, uy) || 1;
            this.elevationDatums.set(String(n), { origin: o, up: [ux / len, uy / len], elevation: d.elevation });
          }
        }
      }
      const imported: Record<number, number[]> = {};
      for (const [k, v] of Object.entries(this.importedAnnotations())) {
        const n = to(Number(k));
        if (n !== null) imported[n] = v;
      }
      this.meta.set('importedAnnotations', imported);
      const spaces: Record<number, number[]> = {};
      for (const [k, v] of Object.entries(this.importedSpaces())) {
        const n = to(Number(k));
        if (n !== null) spaces[n] = v;
      }
      this.meta.set('importedSpaces', spaces);
      if (this.meta.has('stitch')) {
        const pureReorder = plan.oldToNew.length === plan.newCount && plan.oldToNew.every((n) => n !== null) && plan.turns.every((t) => !t);
        if (pureReorder) {
          this.meta.set(
            'stitch',
            this.stitchSnapshot.map((g) => ({
              placements: g.placements.map((p) => ({ ...p, pageIndex: to(p.pageIndex)! })),
              edges: g.edges.map((e) => ({ ...e, a: to(e.a)!, b: to(e.b)! })),
            })),
          );
        } else {
          this.meta.delete('stitch');
        }
      }
      if (this.meta.has('manualStitch')) this.meta.set('manualStitch', mapManualStitch(this.manualStitchSnapshot, to, turn));
      if (this.aiReviewMap.size) {
        // Read without the page filter (the page count may not have caught up with an insert), and
        // write back only the entries that changed, so a peer's decision on another one is kept.
        const was = aiReviewFromEntries(this.aiReviewMap.entries());
        const next = remapAiReview(was, to, turn, turnRect, (m, n) => ({ ...m, pageIndex: n, ...mapGeometry(m, (p) => turn(m.pageIndex, p)) }));
        const keep = aiReviewEntries(next);
        const old = aiReviewEntries(was);
        for (const key of old.keys()) if (!keep.has(key)) this.aiReviewMap.delete(key);
        for (const [key, v] of keep) if (JSON.stringify(v) !== JSON.stringify(old.get(key))) this.aiReviewMap.set(key, structuredClone(v));
      }
      if (this.meta.has('portals')) {
        // Turns differ with the page's size, so pages are alike only with the same turn and size
        // (to within half a point: one sheet size is written as 841.92 by one tool, 842 by another).
        const sizes: { width: number; height: number }[] = [];
        const sizeKey = (size: { width: number; height: number } | undefined) => {
          if (!size) return '';
          const i = sizes.findIndex((s) => Math.abs(s.width - size.width) <= 0.5 && Math.abs(s.height - size.height) <= 0.5);
          return i < 0 ? sizes.push(size) - 1 : i;
        };
        const turnKey = (page: number) => (plan.turns[page] ? `${plan.turns[page]}:${sizeKey(oldSizes[page])}` : '');
        const portals = remapPortals(this.portalSnapshot, to, { key: turnKey, point: turn });
        if (portals.length) this.meta.set('portals', portals);
        else this.meta.delete('portals');
        // A portal left with one page is gone: its copies are ordinary markups now.
        this.stripOrphanLinks(portals);
      }
      for (const [id, v] of [...this.viewports.entries()]) {
        const n = to(v.pageIndex);
        if (n === null) this.viewports.delete(id);
        else this.viewports.set(id, { ...v, pageIndex: n, rect: turnRect(v.pageIndex, v.rect) });
      }
      if (this.meta.has('geo'))
        this.meta.set('geo', this.geoSnapshot.flatMap((g) => {
          const n = to(g.pageIndex);
          if (n === null) return [];
          const p = (q: readonly [number, number]) => turn(g.pageIndex, q);
          return [{ ...g, pageIndex: n, bounds: g.bounds.map(p), points: g.points.map((c) => ({ ...c, at: p(c.at) })) }];
        }));
      if (this.meta.has('geoEdited')) this.meta.set('geoEdited', this.geoEditedPages().flatMap((p) => { const n = to(p); return n === null ? [] : [n]; }));
      if (this.outline.has('bookmarks')) this.outline.set('bookmarks', remapBookmarks(this.bookmarkSnapshot, to, turnRect));
      if (this.outline.has('places'))
        this.outline.set('places', this.placeSnapshot.flatMap((p) => {
          const n = to(p.pageIndex);
          return n === null ? [] : [{ ...p, pageIndex: n, rect: p.rect ? turnRect(p.pageIndex, p.rect) : null }];
        }));
    }, DETECTION);
    this.forgetHistory();
  }

  /**
   * What is attached to `pages` (Copy Pages): their markups, scales and viewports, and which of
   * their PDF annotations the markups stand for. {@link pastePages} puts it on pasted copies.
   */
  copyPages(pages: readonly number[]): PageClip[] {
    const imported = this.importedAnnotations();
    const spaces = this.importedSpaces();
    return pages.map((p) => ({
      markups: structuredClone(this.forPage(p)),
      scale: this.scaleSnapshot[p] ?? null,
      elevationDatum: this.elevationDatumSnapshot[p] ?? null,
      viewports: structuredClone(this.viewportSnapshot.filter((v) => v.pageIndex === p)),
      imported: imported[p] ?? [],
      spaces: spaces[p] ?? [],
    }));
  }

  /**
   * Puts what {@link copyPages} took onto the copies of those pages, pasted from the same PDF pages
   * starting at index `at`. Markups and viewports are new ones (their own IDs, groups kept together,
   * connectors glued to the copies); the copied pages' PDF annotations stay hidden behind them.
   * Like pasted markups, the copies are this user's, with no status, made now.
   */
  pastePages(clips: readonly PageClip[], at: number) {
    if (this.locked || !clips.length) return;
    const all = clips.flatMap((c, k) => c.markups.map((m) => ({ ...m, pageIndex: at + k })));
    const ids = new Map(all.map((m) => [m.id, crypto.randomUUID()]));
    const groups = new Map<string, string>();
    const groupOf = (g: string) => groups.get(g) ?? groups.set(g, crypto.randomUUID()).get(g)!;
    const now = Date.now();
    this.doc.transact(() => {
      let seq = this.lastSeq();
      relinkCopies(all, ids).forEach((m, i) => {
        const copy: Markup = { ...m, id: ids.get(m.id)!, seq: ++seq, author: this.context.actor.name, status: 'none', createdAt: now + i, modifiedAt: now + i };
        if (m.groupId) copy.groupId = groupOf(m.groupId);
        else delete copy.groupId;
        // New annotations when saved: none of the original's PDF or Bluebeam ids, its replies' included.
        delete copy.pdfAnnot;
        delete copy.statusHistory;
        delete copy.locked;
        // A pasted page is not one of a portal's pages: its copies are ordinary markups.
        delete copy.portalLink;
        if (copy.legend?.nameId) {
          const { nameId: _, ...legend } = copy.legend;
          copy.legend = legend;
        }
        if (m.replies) {
          const replyIds = new Map(m.replies.map((r) => [r.id, crypto.randomUUID()]));
          copy.replies = m.replies.map((r) => ({ ...r, id: replyIds.get(r.id)!, ...(r.parentId ? { parentId: replyIds.get(r.parentId) ?? r.parentId } : {}) }));
        }
        this.map.set(copy.id, copy);
      });
      this.meta.set('seq', seq);
      const imported = { ...this.importedAnnotations() };
      const spaces = { ...this.importedSpaces() };
      clips.forEach((c, k) => {
        if (c.scale) this.scales.set(String(at + k), c.scale);
        if (c.elevationDatum) this.elevationDatums.set(String(at + k), c.elevationDatum);
        for (const v of c.viewports) {
          const id = crypto.randomUUID();
          this.viewports.set(id, { ...v, id, pageIndex: at + k });
        }
        if (c.imported.length) imported[at + k] = c.imported;
        if (c.spaces.length) spaces[at + k] = c.spaces;
      });
      this.meta.set('importedAnnotations', imported);
      this.meta.set('importedSpaces', spaces);
    }, LOCAL);
  }

  /**
   * Follows pages whose content was moved or scaled in page space (Crop Pages, Page Setup): every
   * markup, link, viewport, bookmark and Place on them goes through `p → p × scale + (dx, dy)`,
   * and markups' line widths and text sizes scale too. Undo history is cleared: the file changed.
   */
  transformPages(transforms: ReadonlyMap<number, { scale: number; dx: number; dy: number }>) {
    if (this.locked || !transforms.size) return;
    const pt = (page: number, [x, y]: readonly [number, number]): Point => {
      const t = transforms.get(page);
      return t ? [x * t.scale + t.dx, y * t.scale + t.dy] : [x, y];
    };
    const rect = (page: number, r: { x: number; y: number; w: number; h: number }) => {
      const t = transforms.get(page);
      return t ? { x: r.x * t.scale + t.dx, y: r.y * t.scale + t.dy, w: r.w * t.scale, h: r.h * t.scale } : r;
    };
    const rectOrNull = <R extends { x: number; y: number; w: number; h: number }>(page: number, r: R | null) => (r ? rect(page, r) : null);
    this.doc.transact(() => {
      for (const [id, m] of [...this.map.entries()]) {
        const t = transforms.get(m.pageIndex);
        const link = m.link?.kind === 'page' && transforms.has(m.link.pageIndex) ? { ...m.link, rect: rectOrNull(m.link.pageIndex, m.link.rect) } : m.link;
        if (!t && link === m.link) continue;
        const next: Markup = { ...m, ...(t ? mapGeometry(m, (p) => pt(m.pageIndex, p)) : {}) };
        if (link) next.link = link;
        if (t && t.scale !== 1) {
          const k = t.scale;
          next.style = { ...m.style, width: m.style.width * k };
          if (m.style.fontSize !== undefined) next.style.fontSize = Math.max(1, Math.round(m.style.fontSize * k));
          for (const key of ['arcRadius', 'leader'] as const) if (m.style[key] !== undefined) next.style[key] = m.style[key]! * k;
        }
        this.map.set(id, next);
      }
      for (const [id, l] of [...this.links.entries()]) {
        if (!transforms.has(l.pageIndex) && !transforms.has(l.targetPage)) continue;
        this.links.set(id, { ...l, rect: rect(l.pageIndex, l.rect), targetRect: rectOrNull(l.targetPage, l.targetRect) });
      }
      for (const [id, v] of [...this.viewports.entries()]) if (transforms.has(v.pageIndex)) this.viewports.set(id, { ...v, rect: rect(v.pageIndex, v.rect) });
      if (this.meta.has('manualStitch')) this.meta.set('manualStitch', mapManualStitch(this.manualStitchSnapshot, (i) => i, pt, (page) => transforms.get(page)?.scale ?? 1));
      if (this.geoSnapshot.some((g) => transforms.has(g.pageIndex)))
        this.meta.set('geo', this.geoSnapshot.map((g) => (transforms.has(g.pageIndex) ? { ...g, bounds: g.bounds.map((q) => pt(g.pageIndex, q)), points: g.points.map((c) => ({ ...c, at: pt(g.pageIndex, c.at) })) } : g)));
      if (this.outline.has('bookmarks')) {
        // Point destinations (w = h = 0) move like areas.
        const walk = (list: Bookmark[]): Bookmark[] => list.map((b) => ({ ...b, rect: rectOrNull(b.pageIndex, b.rect), children: walk(b.children) }));
        this.outline.set('bookmarks', walk(this.bookmarkSnapshot));
      }
      if (this.outline.has('places')) this.outline.set('places', this.placeSnapshot.map((p) => ({ ...p, rect: rectOrNull(p.pageIndex, p.rect) })));
      // A portal's drawing on those pages moved with them (its copies did, above).
      if (this.portalSnapshot.some((p) => p.pages.some((i) => transforms.has(i)))) this.meta.set('portals', realignedPortals(this.portalSnapshot, pageMoves(transforms)));
    }, DETECTION);
    this.forgetHistory();
  }

  /**
   * Forgets which of the PDF's own annotations were imported on these pages (their pages were
   * replaced, so the old /Annots indices no longer apply), the maps registered on them, and the
   * sheet information read from them.
   */
  forgetImported(pages: Iterable<number>) {
    if (this.locked) return;
    const imported = { ...this.importedAnnotations() };
    const spaces = { ...this.importedSpaces() };
    const replaced = new Set(pages);
    for (const p of replaced) {
      delete imported[p];
      delete spaces[p];
    }
    this.doc.transact(() => {
      this.meta.set('importedAnnotations', imported);
      this.meta.set('importedSpaces', spaces);
      // The new pages may be maps of their own: read the file again for them.
      if (this.meta.has('geo')) this.meta.set('geo', this.geoSnapshot.filter((g) => !replaced.has(g.pageIndex)));
      if (this.meta.has('geoEdited')) this.meta.set('geoEdited', this.geoEditedPages().filter((p) => !replaced.has(p)));
      this.meta.delete('geoChecked');
      // Their sheet numbers were read from the old pages: read again (one a person typed stays).
      for (const p of replaced) if (this.sheets.get(String(p)) && this.sheets.get(String(p))!.source !== 'manual') this.sheets.delete(String(p));
    }, DETECTION);
  }

  /**
   * Some markups were flattened into their pages (`ids`), and the PDF's own annotations at
   * `removed` (per page, /Annots positions) went with them. The markups are dropped, and those
   * standing for annotations further down a page's list move up to their annotations' new positions.
   * Not undoable: the file changed underneath.
   */
  removeFlattened(ids: Iterable<string>, removed: Record<number, readonly number[]>) {
    if (this.locked) return;
    const gone = (page: number) => new Set(removed[page] ?? []);
    const shift = (page: number, i: number) => i - (removed[page] ?? []).filter((r) => r < i).length;
    this.doc.transact(() => {
      for (const id of ids) this.map.delete(id);
      for (const m of [...this.map.values()]) {
        const l = m.pdfAnnot;
        if (!l || l.space || !removed[m.pageIndex]?.length) continue;
        const g = gone(m.pageIndex);
        const keep = (list?: number[]) => list?.filter((i) => !g.has(i)).map((i) => shift(m.pageIndex, i));
        this.map.set(m.id, { ...m, pdfAnnot: { ...l, index: shift(m.pageIndex, l.index), ...(l.owned ? { owned: keep(l.owned) } : {}), ...(l.members ? { members: keep(l.members) } : {}) } });
      }
      const imported: Record<number, number[]> = {};
      for (const [k, list] of Object.entries(this.importedAnnotations())) {
        const page = Number(k);
        const g = gone(page);
        imported[page] = list.filter((i) => !g.has(i)).map((i) => shift(page, i));
      }
      this.meta.set('importedAnnotations', imported);
    }, DETECTION);
    this.forgetHistory();
  }

  /**
   * Replaces every markup (Flatten burns them into the page; Unflatten brings them back). The PDF's
   * own annotations are no longer represented here, so the imported-annotation record is cleared.
   * Not undoable: the file changed underneath.
   */
  resetMarkups(markups: readonly Markup[]) {
    if (this.locked) return;
    this.doc.transact(() => {
      this.map.clear();
      for (const m of markups) this.map.set(m.id, m);
      this.meta.set('importedAnnotations', {});
      this.meta.set('importedSpaces', {});
    }, DETECTION);
    this.forgetHistory();
  }

  /** A user's correction; always wins over detection. */
  editSheet(pageIndex: number, patch: Partial<Pick<SheetInfo, 'number' | 'title'>>) {
    if (this.locked) return;
    const current = this.sheets.get(String(pageIndex));
    const base: SheetInfo = current ?? { number: null, title: null, discipline: null, scaleText: null, revision: null, source: 'manual', confidence: 1 };
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.sheets.set(String(pageIndex), { ...base, ...patch, source: 'manual', confidence: 1 }), LOCAL);
  }

  /** The document's custom columns and statuses (stable until they change). */
  columnSet(): ColumnSet {
    return this.columnSnapshot;
  }

  /** Whether this document has its own column definitions (rather than the built-in defaults). */
  hasColumnSet(): boolean {
    return this.meta.has('columns');
  }

  setColumnSet(set: ColumnSet) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.meta.set('columns', { columns: set.columns, statuses: set.statuses }), LOCAL);
  }

  /** The document's portals (Experimental; stable until they change). */
  portals(): Portal[] {
    return this.portalSnapshot;
  }

  /** AI proposals waiting for review, and the AI drafts a person rejected (see `aiReview.ts`). */
  aiReview(): AiReviewData {
    return this.aiReviewSnapshot;
  }

  /** The review list as a saved file keeps it: with the review pass turned on, when it is. */
  aiReviewForSave(): AiReviewData {
    return this.reviewPass().enabled ? { ...this.aiReviewSnapshot, reviewPass: { enabled: true } } : this.aiReviewSnapshot;
  }

  /**
   * The optional AI review pass for this document: whether it runs after each AI takeoff
   * (`enabled`, off by default) and a person's request to run one now (`requested`).
   */
  reviewPass(): ReviewPassSettings {
    const raw = this.meta.get('reviewPass') as Partial<ReviewPassSettings> | undefined;
    const r = raw?.requested;
    return { enabled: raw?.enabled === true, ...(r && typeof r.by === 'string' && typeof r.at === 'number' ? { requested: { by: r.by, at: r.at, ...(typeof r.taken === 'number' ? { taken: r.taken } : {}) } } : {}) };
  }

  setReviewPass(next: ReviewPassSettings, byAi = false) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.meta.set('reviewPass', structuredClone(next)), byAi ? AI : LOCAL);
  }

  /**
   * Adds, replaces or removes entries of the document's AI review list. `byAi`: an AI client added to it, which is saved and
   * synced but is not a step the person's Undo takes back; a person's decisions are undoable, and
   * inside `batch` join its step (approving a count with the markups it places).
   */
  changeAiReview(change: AiReviewChange, byAi = false) {
    if (this.locked) return;
    this.doc.transact(() => this.applyAiReview(change), byAi ? AI : LOCAL);
  }

  private applyAiReview(change: AiReviewChange) {
    for (const p of change.takeoff ?? []) this.aiReviewMap.set(aiReviewKey('takeoff', p.id), structuredClone(p));
    for (const p of change.counts ?? []) this.aiReviewMap.set(aiReviewKey('counts', p.id), structuredClone(p));
    for (const r of change.rejected ?? []) this.aiReviewMap.set(aiReviewKey('rejected', r.markup.id), structuredClone(r));
    for (const g of change.columns ?? []) this.aiReviewMap.set(aiReviewKey('columns', g.id), structuredClone(g));
    for (const f of change.findings ?? []) this.aiReviewMap.set(aiReviewKey('findings', f.id), structuredClone(f));
    for (const [kind, ids] of Object.entries(change.remove ?? {}) as [AiReviewKind, string[]][]) for (const id of ids) this.aiReviewMap.delete(aiReviewKey(kind, id));
  }

  /**
   * The document's page count, so portals' linked pages past its end are ignored (a file or a peer
   * may say otherwise). Re-reads the portals when it changes.
   */
  setPageCount(count: number) {
    if (this.pageCount === count) return;
    this.pageCount = count;
    this.portalRaw = undefined;
    this.refresh(new Map<Y.AbstractType<any>, unknown>([[this.meta, null], [this.aiReviewMap, null]]));
  }

  /**
   * Adds a portal, or replaces the one with its id, as one undo step. Says what linking or
   * unlinking pages did: copies made, local markups adopted, copies unlinked.
   */
  setPortal(portal: Portal): { copied: number; adopted: number; unlinked: number; moved: number } {
    const none = { copied: 0, adopted: 0, unlinked: 0, moved: 0 };
    if (this.locked) return none;
    // Kept only as it would be read back from a saved file (the JSON round trip turns -0 into 0).
    const [next] = sanitizePortals(JSON.parse(JSON.stringify([portal])), this.pageCount, true);
    if (!next) return none;
    const was = this.portalSnapshot.find((p) => p.id === portal.id);
    if (!portalLinks(next)) {
      // Narrowed by the caller until it links nothing: that removes it. Not when pages were
      // refused (a bad index or alignment), which is a malformed portal and changes nothing.
      if (!was || next.pages.length !== new Set(portal.pages).size) return none;
      const unlinked = [...this.map.values()].filter((m) => m.portalLink?.portalId === was.id && !next.pages.includes(m.pageIndex) && this.mayEdit(m)).length;
      this.removePortal(was.id);
      return { ...none, unlinked };
    }
    this.undoManager.stopCapturing();
    const list = this.portalSnapshot.filter((p) => p.id !== portal.id);
    // A page newly linked gets a copy of each mirrored item; one no longer linked keeps its
    // copies as ordinary markups. All in the portal's undo step, and not synced again.
    const relinked = relinkPlan(was, next, this.map.values(), () => crypto.randomUUID(), Date.now(), (m) => this.mayEdit(m));
    this.doc.transact(() => {
      this.meta.set('portals', structuredClone([...list, next]));
      let seq = this.lastSeq();
      for (const m of relinked.set) this.map.set(m.id, this.map.has(m.id) ? m : { ...m, seq: ++seq });
      for (const id of relinked.remove) this.map.delete(id);
      if (seq > ((this.meta.get('seq') as number | undefined) ?? 0)) this.meta.set('seq', seq);
    }, PORTAL);
    this.undoManager.stopCapturing();
    return { copied: relinked.copied, adopted: relinked.adopted, unlinked: relinked.unlinked, moved: relinked.moved };
  }

  /** Inside a transaction: markups linked to a portal that is gone (or no longer links their page) lose the link. */
  private stripOrphanLinks(portals: readonly Portal[]) {
    for (const m of orphanedLinks(this.map.values(), portals)) if (this.mayEdit(m)) this.map.set(m.id, m);
  }

  /** Removes a portal; its copies stay, as ordinary markups on their pages (one undo step). */
  removePortal(id: string) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => {
      const rest = this.portalSnapshot.filter((p) => p.id !== id);
      if (rest.length) this.meta.set('portals', structuredClone(rest));
      else this.meta.delete('portals');
      for (const m of [...this.map.values()]) if (m.portalLink?.portalId === id && this.mayEdit(m)) this.map.set(m.id, withoutLink(m));
    }, PORTAL);
    this.undoManager.stopCapturing();
  }

  /** Break Link: the markups become ordinary ones on their pages; their copies elsewhere stay linked to each other. */
  breakPortalLinks(ids: Iterable<string>) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => {
      for (const id of ids) {
        const m = this.map.get(id);
        if (m?.portalLink && this.mayEdit(m)) this.map.set(id, { ...withoutLink(m), modifiedAt: Date.now() });
      }
    }, PORTAL);
    this.undoManager.stopCapturing();
  }

  private peerListeners = new Set<(changes: PortalPeerChange[]) => void>();

  /**
   * Portals across documents: called with what each local edit (or Undo/Redo) did to items mirrored
   * through a portal that links another document, for the app to pass to that document.
   */
  onPortalPeerChanges(listener: (changes: PortalPeerChange[]) => void): () => void {
    this.peerListeners.add(listener);
    return () => this.peerListeners.delete(listener);
  }

  private sendToPeers(changes: readonly MarkupChange[]) {
    if (!this.portalSnapshot.some((p) => p.peers?.length)) return;
    // As they are now, after the portal sync gave new markups their links.
    const now = changes.map((c) => ({ ...(c.was ? { was: c.was } : {}), ...(c.now && this.map.get(c.now.id) ? { now: this.map.get(c.now.id)! } : {}) }));
    const out = peerChangesFor(now, this.map.values(), this.portalSnapshot);
    if (out.length) for (const l of this.peerListeners) l(out);
  }

  /** Copies follow changes made in another open document that a portal links (not an undo step here). */
  applyPortalPeerChanges(changes: readonly PortalPeerChange[]) {
    if (this.locked || !changes.length) return;
    const plan = planPeerChanges(changes, this.map.values(), this.portalSnapshot, () => crypto.randomUUID(), Date.now(), (m) => this.mayEdit(m));
    if (!plan.set.length && !plan.remove.length) return;
    this.doc.transact(() => {
      let seq = this.lastSeq();
      for (const m of plan.set) this.map.set(m.id, this.map.has(m.id) ? m : { ...m, seq: ++seq });
      if (seq > ((this.meta.get('seq') as number | undefined) ?? 0)) this.meta.set('seq', seq);
      for (const id of plan.remove) this.map.delete(id);
    }, PEER);
  }

  /**
   * A linked page's drawing moved (Slip Sheet brought a revision plotted elsewhere): the portal's
   * alignment for the page follows, and so do its copies there. Other markups stay where they are.
   */
  realignPortalPages(transforms: ReadonlyMap<number, { scale: number; dx: number; dy: number }>) {
    if (this.locked || !this.portalSnapshot.length) return;
    // A move that cannot be applied (non-finite, or collapsing the page) is ignored.
    const usable = new Map([...transforms].filter(([, t]) => Number.isFinite(t.scale) && t.scale >= MIN_TRANSFORM_SCALE && Number.isFinite(t.dx) && Number.isFinite(t.dy)));
    if (!usable.size) return;
    const moves = pageMoves(usable);
    const byId = new Map(this.portalSnapshot.map((p) => [p.id, p]));
    this.doc.transact(() => {
      for (const [id, m] of [...this.map.entries()]) {
        const t = usable.get(m.pageIndex);
        const portal = m.portalLink && byId.get(m.portalLink.portalId);
        // Copies move only where the portal's alignment can follow them.
        if (!t || !portal?.pages.includes(m.pageIndex) || !movedAlignment(portal, m.pageIndex, moves.get(m.pageIndex)!)) continue;
        this.map.set(id, { ...m, ...mapGeometry(m, ([x, y]) => [x * t.scale + t.dx, y * t.scale + t.dy]) });
      }
      this.meta.set('portals', realignedPortals(this.portalSnapshot, moves));
    }, DETECTION);
  }

  /** The markups a local transaction added, changed or deleted, before and after. */
  private changedMarkups(tr: Y.Transaction): MarkupChange[] | null {
    const keys = tr.changed.get(this.map as Y.AbstractType<any>);
    if (!keys?.size) return null;
    const before = new Map<string, Markup>();
    for (const m of this.snapshot) if (keys.has(m.id)) before.set(m.id, m);
    const out: MarkupChange[] = [];
    for (const key of keys) {
      if (key === null) continue;
      const was = before.get(key);
      const now = this.map.get(key);
      if (was || now) out.push({ ...(was ? { was } : {}), ...(now ? { now } : {}) });
    }
    return out;
  }

  /**
   * Keeps every copy of a mirrored markup in step with a local edit (see `planPortalSync`). Runs in
   * a transaction of its own right after the edit's, which the undo manager merges into the edit's
   * step; its origin is not LOCAL, so it never sets off another round.
   */
  private syncPortals(changes: readonly MarkupChange[]) {
    const plan = planPortalSync({ changes, markups: this.map.values(), portals: this.portalSnapshot, newId: () => crypto.randomUUID(), mayEdit: (m) => this.mayEdit(m) });
    if (!plan.set.length && !plan.remove.length) return;
    this.doc.transact(() => {
      let seq = this.lastSeq();
      for (const m of plan.set) {
        const existing = this.map.get(m.id);
        this.map.set(m.id, existing ? m : { ...m, seq: ++seq });
      }
      if (seq > ((this.meta.get('seq') as number | undefined) ?? 0)) this.meta.set('seq', seq);
      for (const id of plan.remove) this.map.delete(id);
    }, PORTAL);
  }

  /** The document's assemblies (stable until they change). */
  assemblies(): Assembly[] {
    return this.assemblySnapshot;
  }

  setAssemblies(list: readonly Assembly[]) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.meta.set('assemblies', structuredClone(list)), LOCAL);
  }

  /** The assemblies with their items' catalog links filled in, for working out quantities (stable until either changes). */
  resolvedAssemblies(): Assembly[] {
    return this.resolvedSnapshot;
  }

  /** The document's catalog items, product lists and takeoff templates (stable until they change). */
  estimating(): Estimating {
    return this.estimatingSnapshot;
  }

  /** Replaces some or all of the catalog items, product lists and templates, as one undo step. */
  setEstimating(patch: Partial<Estimating>) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => this.writeEstimating(patch), LOCAL);
  }

  private writeEstimating(patch: Partial<Estimating>) {
    for (const key of ['items', 'productLists', 'templates'] as const) {
      const v = patch[key];
      if (v) this.meta.set(key, structuredClone(v));
    }
  }

  /**
   * Sets one custom column's value on several markups as one undo step (empty clears it). A markup
   * whose field is linked to other markups is skipped, as the list and Properties do not let its
   * value be typed over: the app would put the total back at the next sync. Unlink it first (the
   * link is `fieldLinks[columnId]`; the app's own link updates go through `update`).
   */
  setField(ids: Iterable<string>, columnId: string, value: string) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    this.doc.transact(() => {
      for (const id of ids) {
        const m = this.map.get(id);
        if (!m || !this.mayEdit(m) || m.fieldLinks?.[columnId]) continue;
        const fields = { ...m.fields };
        if (value === '') delete fields[columnId];
        else fields[columnId] = value;
        this.map.set(id, { ...m, fields, modifiedAt: Date.now() });
      }
    }, LOCAL);
  }

  /** Stable array reference until the next change (safe for React's useSyncExternalStore). */
  all(): Markup[] {
    return this.snapshot;
  }

  forPage(pageIndex: number): Markup[] {
    return this.snapshot.filter((m) => m.pageIndex === pageIndex);
  }

  get(id: string): Markup | undefined {
    return this.map.get(id);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Adds a new markup, numbered with the document's next markup ID (a copy or a pasted markup is a
   * new markup with its own). A markup already here (same id) is replaced and keeps its ID.
   */
  add(markup: Markup) {
    if (this.locked) return;
    let plan!: AddPlan;
    this.doc.transact(() => {
      plan = planAdd(this.map, markup, {
        lastSeq: (this.meta.get('seq') as number | undefined) ?? 0,
        mayEdit: (m) => this.mayEdit(m),
        hasConnectors: this.hasConnectors,
      });
      if (plan.nextSeq !== undefined) this.meta.set('seq', plan.nextSeq);
      for (const m of plan.put) this.map.set(m.id, m);
      if (markup.type === 'connector') this.hasConnectors = true;
    }, LOCAL);
    if (plan.added) this.context.onAdded?.(this, plan.added);
  }

  /** Merges `patch` into a markup; a field patched to undefined is removed. */
  update(id: string, patch: Partial<Omit<Markup, 'id'>>) {
    if (this.locked) return;
    const plan = planUpdate(this.map, id, patch, {
      actor: this.context.actor.name,
      now: Date.now(),
      statuses: this.columnSet().statuses,
      mayEdit: (m) => this.mayEdit(m),
      hasConnectors: this.hasConnectors,
    });
    if (!plan.put.length) return;
    this.doc.transact(() => {
      for (const m of plan.put) this.map.set(m.id, m);
    }, LOCAL);
  }

  remove(ids: Iterable<string>) {
    if (this.locked) return;
    const plan = planRemove(this.map, ids, { mayEdit: (m) => this.mayEdit(m) });
    if (!plan.remove.length) return;
    this.doc.transact(() => {
      for (const id of plan.remove) this.map.delete(id);
      // Fields that were linked to the removed markups.
      for (const m of plan.put) this.map.set(m.id, m);
    }, LOCAL);
  }

  /**
   * Runs several edits as one transaction: listeners hear once, and IndexedDB and a Live Session
   * receive one update instead of one per markup. Edits inside join it.
   */
  batch(fn: () => void) {
    if (this.locked) return;
    this.doc.transact(fn, LOCAL);
  }

  /** Whether the latest change to the markups was this person's own edit (not an undo, or someone else's). */
  private lastEditOwn = false;

  /**
   * Runs edits that follow the change just made to the markups (custom column fields linked to
   * other markups' values). After this person's own edit they join its undo step, so Undo takes
   * both back together. After an undo or anyone else's change they are not undoable, as `follow`.
   */
  followLatest(fn: () => void) {
    if (this.locked) return;
    if (!this.lastEditOwn || this.undoManager.undoStack.length === 0) {
      this.doc.transact(fn, DETECTION);
      return;
    }
    // A change captured now joins the last undo step; afterwards capturing goes on as it was (a
    // drag still in progress keeps adding to its step, a step the app ended stays ended).
    const before = this.undoManager.lastChange;
    this.undoManager.lastChange = Date.now();
    this.doc.transact(fn, LOCAL);
    this.undoManager.lastChange = before;
  }

  /**
   * Runs edits that follow another source (a 3D model's issues kept in step with their markups):
   * saved and shared like any edit, but not undoable, so Undo takes back only what the user did.
   */
  follow(fn: () => void) {
    if (this.locked) return;
    this.doc.transact(fn, DETECTION);
  }

  /**
   * Records a change to the document's file (its contents went from `before` to `after`, both
   * still readable by hash) as one undo step, together with `remap`: the markups, scales, links...
   * following the change. Undoing it brings the markups back as they were and calls
   * the context's `onFileRestored` with `before`; redoing it, with `after`.
   */
  fileStep(label: string, before: string, after: string, remap?: () => void) {
    if (this.locked) return;
    this.undoManager.stopCapturing();
    // What the file was: undoing the step brings this back.
    if (this.files.get('current')?.hash !== before) this.doc.transact(() => this.files.set('current', { hash: before, label: '' }), DETECTION);
    this.fileStepping = true;
    try {
      this.doc.transact(() => {
        remap?.();
        this.files.set('current', { hash: after, label });
      }, LOCAL);
    } finally {
      this.fileStepping = false;
    }
    this.undoManager.stopCapturing();
  }

  /** Clears undo history (the file changed in a way it cannot follow), unless a file step is recording it. */
  private forgetHistory() {
    if (!this.fileStepping) this.undoManager.clear();
  }

  /** Ends the current undo step so the next edit is undone separately. */
  checkpoint() {
    this.undoManager.stopCapturing();
  }

  undo(): UndoResult {
    if (this.locked) return { ok: false, reason: 'forbidden' };
    return this.undoManager.undo() ? { ok: true } : { ok: false, reason: 'nothing' };
  }

  /** What can be undone, newest first: each step's description and when it was made. */
  undoHistory(): { label: string; at: number }[] {
    return this.undoManager.undoStack
      .map((item) => ({ label: (item.meta.get('label') as string | undefined) ?? 'Edit', at: (item.meta.get('at') as number | undefined) ?? 0 }))
      .reverse();
  }

  /** Undoes the newest `steps` steps (Undo History: step back to an earlier point). */
  undoSteps(steps: number) {
    if (this.locked) return;
    for (let i = 0; i < steps && this.undoManager.undoStack.length; i++) this.undoManager.undo();
  }

  redo(): UndoResult {
    if (this.locked) return { ok: false, reason: 'forbidden' };
    return this.undoManager.redo() ? { ok: true } : { ok: false, reason: 'nothing' };
  }

  async destroy() {
    this.destroyed = true;
    this.listeners.clear();
    this.undoManager.destroy();
    await this.persistence?.destroy();
    this.doc.destroy();
  }
}

/** A short description of one undo step: which markups it added, deleted or changed, or what else. */
function describeChange(
  changed: Map<Y.AbstractType<Y.YEvent<never>>, Y.YEvent<never>[]>,
  markups: Y.Map<Markup>,
  scales: Y.Map<Scale>,
  elevationDatums: Y.Map<ElevationDatum>,
  viewports: Y.Map<Viewport>,
  outline: Y.Map<unknown>,
  meta: Y.Map<unknown>,
  aiReview: Y.Map<unknown>,
): string {
  const ev = changed.get(markups as never)?.[0] as Y.YMapEvent<Markup> | undefined;
  if (ev) {
    const added: Markup[] = [];
    const removed: Markup[] = [];
    const updated: Markup[] = [];
    const kinds = new Set<string>();
    for (const [key, change] of ev.changes.keys) {
      if (change.action === 'add') added.push(markups.get(key)!);
      else if (change.action === 'delete') removed.push(change.oldValue as Markup);
      else {
        const now = markups.get(key)!;
        const was = change.oldValue as Markup | undefined;
        updated.push(now);
        kinds.add(was ? editKind(was, now) : 'Edit');
        // A single edit says what changed.
        if (ev.changes.keys.size === 1 && was) return `${editKind(was, now)} ${nameOf(now)}`;
      }
    }
    const say = (verb: string, list: Markup[]) => (list.length === 1 ? `${verb} ${nameOf(list[0]!)}` : `${verb} ${list.length} markups`);
    if (added.length && !removed.length && !updated.length) return say('Add', added);
    if (removed.length && !added.length && !updated.length) return say('Delete', removed);
    // Several markups changed the same way (moved, restyled...) say so.
    if (updated.length && !added.length && !removed.length) return say(kinds.size === 1 ? [...kinds][0]! : 'Edit', updated);
    if (added.length && removed.length) return `Replace ${removed.length} markup${removed.length === 1 ? '' : 's'}`;
    return 'Edit markups';
  }
  if (changed.has(scales as never)) return 'Set scale';
  if (changed.has(elevationDatums as never)) return 'Set elevation datum';
  if (changed.has(viewports as never)) return 'Change viewports';
  if (changed.has(outline as never)) return 'Edit bookmarks';
  if (changed.has(aiReview as never)) return 'Review AI takeoff';
  if (changed.has(meta as never)) {
    const keys = (changed.get(meta as never)?.[0] as Y.YMapEvent<unknown> | undefined)?.keysChanged;
    return keys?.has('assemblies') ? 'Edit assemblies' : keys?.has('items') ? 'Edit items' : keys?.has('productLists') ? 'Edit product lists' : keys?.has('templates') ? 'Edit takeoff templates' : keys?.has('manualStitch') ? 'Edit stitching' : keys?.has('geo') ? 'Georeference page' : keys?.has('portals') ? 'Edit portals' : keys?.has('reviewPass') ? 'AI review pass' : 'Edit columns';
  }
  return 'Edit';
}

/**
 * Moves hand-placed stitching to new page numbers (`to` gives null for deleted pages) and maps
 * its points; lines left without their partner are unpaired.
 */
function mapManualStitch(s: StoredManualStitch, to: (page: number) => number | null, map: (page: number, p: readonly [number, number]) => Point, scaleOf?: (page: number) => number): StoredManualStitch {
  const byId = new Map(s.lines.map((l) => [l.id, l]));
  const lines = s.lines.flatMap((l) => {
    const n = to(l.pageIndex);
    if (n === null) return [];
    const next: StoredMatchLine = { ...l, pageIndex: n, p0: map(l.pageIndex, l.p0), p1: map(l.pageIndex, l.p1) };
    // Adjustments are points on the pair's reference sheet (the line with the lower ID, as in
    // `@nb/stitch` `referenceLine`), so they scale with that page.
    const partner = l.matchTo ? byId.get(l.matchTo) : undefined;
    const ref = partner && partner.id < l.id ? partner : l;
    const k = scaleOf?.(ref.pageIndex) ?? 1;
    if (l.offset && k !== 1) next.offset = [l.offset[0] * k, l.offset[1] * k];
    return [next];
  });
  const ids = new Set(lines.map((l) => l.id));
  // A line left without its partner loses the adjustment it had in that pair's frame.
  for (const l of lines) if (l.matchTo && !ids.has(l.matchTo)) {
    l.matchTo = null;
    delete l.offset;
  }
  const regions: Record<number, Point[]> = {};
  for (const [k, pts] of Object.entries(s.regions)) {
    const n = to(Number(k));
    if (n !== null) regions[n] = pts.map((p) => map(Number(k), p));
  }
  return { lines, regions };
}

/**
 * Pictures and count markers turn with their page, as the page's other viewers show their
 * annotations: moving their points alone would leave them upright. `moved` has its points already
 * turned; `was` is the markup before.
 */
function turnedWithPage(moved: Markup, was: Markup, quarterTurns: number): Markup {
  if (!quarterTurns) return moved;
  const turned = (degrees = 0) => (degrees + quarterTurns * 90) % 360 || undefined;
  if (was.type === 'count') return { ...moved, markerRotation: turned(was.markerRotation) };
  // A turned three-point arc's rotate grip turns with it.
  if (was.type === 'arc' && was.pointsTurn) return { ...moved, pointsTurn: turned(was.pointsTurn) };
  if (was.type !== 'image' || moved.points.length !== 2) return moved;
  // The box keeps its own width and height about its new middle; its rotation carries the turn.
  const [a, b] = was.points as [Point, Point];
  const [p, q] = moved.points as [Point, Point];
  const [cx, cy] = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const [hw, hh] = [Math.abs(b[0] - a[0]) / 2, Math.abs(b[1] - a[1]) / 2];
  return { ...moved, points: [[cx - hw, cy - hh], [cx + hw, cy + hh]], rotation: turned(was.rotation) };
}

function withoutLink(m: Markup): Markup {
  const { portalLink: _link, ...rest } = m;
  return rest as Markup;
}

function nameOf(m: Markup): string {
  return m.subject || TYPE_INFO[m.type]?.label || 'markup';
}

/** What an edit to one markup did: moved it, reshaped, restyled, changed its text, status or other fields. */
function editKind(was: Markup, now: Markup): string {
  if (JSON.stringify(was.points) !== JSON.stringify(now.points)) {
    const dx = now.points[0]![0] - was.points[0]![0];
    const dy = now.points[0]![1] - was.points[0]![1];
    const movedOnly = was.points.length === now.points.length && now.points.every((p, i) => Math.abs(p[0] - was.points[i]![0] - dx) < 1e-6 && Math.abs(p[1] - was.points[i]![1] - dy) < 1e-6);
    return movedOnly ? 'Move' : 'Reshape';
  }
  if (JSON.stringify(was.style) !== JSON.stringify(now.style)) return 'Restyle';
  if ((was.text ?? '') !== (now.text ?? '')) return 'Edit text of';
  if ((was.comment ?? '') !== (now.comment ?? '')) return 'Comment on';
  if (was.status !== now.status) return 'Set status of';
  if ((was.replies?.length ?? 0) !== (now.replies?.length ?? 0)) return 'Reply to';
  if (!!was.hidden !== !!now.hidden) return now.hidden ? 'Hide' : 'Show';
  if ((was.rotation ?? 0) !== (now.rotation ?? 0)) return 'Rotate';
  if (!!was.locked !== !!now.locked) return now.locked ? 'Lock' : 'Unlock';
  if ((was.assemblyId ?? '') !== (now.assemblyId ?? '')) return 'Set assembly of';
  if ((was.raisedRev ?? '') !== (now.raisedRev ?? '')) return 'Record revision of';
  return 'Edit';
}

/** Page moves (`p → p × scale + (dx, dy)`) as portal transforms. */
function pageMoves(transforms: ReadonlyMap<number, { scale: number; dx: number; dy: number }>): Map<number, PortalTransform> {
  return new Map([...transforms].map(([page, t]) => [page, [t.scale, 0, 0, t.scale, t.dx, t.dy] as PortalTransform]));
}
