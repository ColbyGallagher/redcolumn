import { msg } from '@nb/i18n';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { PageOp, PdfDocument } from '@nb/pdf-core';
import { drawMarkup, onImageLoad, type Markup, type MarkupDocument } from '@nb/markup';
import type { SheetInfo } from '@nb/sheets';
import { yScaleLabel, type Scale } from '@nb/measure';
import { ScaleControl } from './ScaleControl';
import { OverflowMenu } from './OverflowMenu';
import { DeletePagesDialog } from './DeletePagesDialog';
import { SetScaleDialog } from './SetScaleDialog';
import { screenMarkup } from '../markup/measureLabels';
import { useSettings } from '../settings/settings';
import { hasFacet } from '../review/facets';
import { isImageFile } from '../documents/imagePdf';
import { isCadFile } from '../cad/files';
import { desktop } from '../desktop/host';
import type { DragOut } from '../documents/dragOut';
import { edgeScrollStep, reorderPages, sideBySide, thumbDropIndex, visibleScrollBounds } from '../documents/thumbDrop';

/** Thumbnail width in CSS px. The slider moves between these; 150 is the default. */
const THUMB_MIN = 64;
const THUMB_MAX = 360;
const THUMB_DEFAULT = 150;
const THUMB_SIZE_KEY = 'nb.thumbSize';
/** How many default-size thumbnails to keep. Larger sizes keep fewer so memory stays similar. */
const MAX_THUMBS = 400;
/** Rendered thumbnail width, in device pixels. */
const MAX_BITMAP = 800;

function clampThumbWidth(width: number): number {
  return Math.min(THUMB_MAX, Math.max(THUMB_MIN, Math.round(width)));
}

function storedThumbWidth(): number {
  try {
    const raw = localStorage.getItem(THUMB_SIZE_KEY);
    if (raw == null || raw === '') return THUMB_DEFAULT;
    const n = Number(raw);
    if (Number.isFinite(n)) return clampThumbWidth(n);
  } catch {
    // Private mode: use the default for this visit.
  }
  return THUMB_DEFAULT;
}

/**
 * Renders thumbnails one at a time, only for items that are on screen, most recent request
 * first, and caches them per document. Shared by every thumbnail in the panel.
 */
class ThumbnailQueue {
  private cache = new Map<string, ImageBitmap>();
  private wanted = new Map<string, { doc: PdfDocument; page: number; width: number; done: (b: ImageBitmap) => void }>();
  private busy = false;
  private resetListeners = new Set<() => void>();

  /**
   * The renderer restarted: documents have new handles, so cached images and queued requests
   * (keyed by the old ones) are dropped and every thumbnail asks again.
   */
  reset() {
    for (const b of this.cache.values()) b.close();
    this.cache.clear();
    this.wanted.clear();
    for (const l of [...this.resetListeners]) l();
  }

  onReset(listener: () => void) {
    this.resetListeners.add(listener);
    return () => void this.resetListeners.delete(listener);
  }

  private key(doc: PdfDocument, page: number, width: number) {
    return `${doc.id}:${page}:${width}`;
  }

  get(doc: PdfDocument, page: number, width: number): ImageBitmap | undefined {
    return this.cache.get(this.key(doc, page, width));
  }

  request(doc: PdfDocument, page: number, width: number, done: (b: ImageBitmap) => void) {
    const key = this.key(doc, page, width);
    const hit = this.cache.get(key);
    if (hit) return done(hit);
    this.wanted.delete(key);
    this.wanted.set(key, { doc, page, width, done });
    void this.pump();
  }

  cancel(doc: PdfDocument, page: number, width: number) {
    this.wanted.delete(this.key(doc, page, width));
  }

  /** Transfers cached bitmaps from `fromDoc` to `toDoc` after a pure page reorder so thumbnails do not flash blank. */
  remap(fromDoc: PdfDocument, toDoc: PdfDocument, oldToNew: readonly (number | null)[]) {
    const prefix = `${fromDoc.id}:`;
    const entries: [string, string, ImageBitmap][] = [];
    for (const [k, bitmap] of this.cache) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      const colon = rest.indexOf(':');
      if (colon < 0) continue;
      const oldPage = Number(rest.slice(0, colon));
      const newPage = oldToNew[oldPage];
      if (newPage == null) continue;
      entries.push([k, `${toDoc.id}:${newPage}:${rest.slice(colon + 1)}`, bitmap]);
    }
    for (const [oldKey, newKey, bitmap] of entries) {
      this.cache.delete(oldKey);
      const prev = this.cache.get(newKey);
      if (prev && prev !== bitmap) prev.close();
      this.cache.set(newKey, bitmap);
    }
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.wanted.size) {
        // Newest request first: whatever just scrolled into view.
        const [key, job] = [...this.wanted].at(-1)!;
        this.wanted.delete(key);
        const size = job.doc.pages[job.page];
        if (!size) continue;
        const dpr = window.devicePixelRatio || 1;
        const targetW = Math.min(Math.ceil(job.width * dpr), MAX_BITMAP);
        const scale = targetW / size.width;
        try {
          // Behind the view's own renders, and from the optimised copy where there is one.
          const { bitmap } = await job.doc.renderTile(job.page, scale, 0, 0, Math.ceil(size.width * scale), Math.ceil(size.height * scale), { copy: true, priority: 1 });
          const prev = this.cache.get(key);
          if (prev) {
            prev.close();
            this.cache.delete(key);
          }
          this.cache.set(key, bitmap);
          const cap = Math.min(MAX_THUMBS, Math.max(24, Math.round(MAX_THUMBS * (THUMB_DEFAULT / job.width) ** 2)));
          while (this.cache.size > cap) {
            const oldest = this.cache.entries().next().value;
            if (!oldest || oldest[0] === key) break;
            oldest[1].close();
            this.cache.delete(oldest[0]);
          }
          job.done(bitmap);
        } catch (err) {
          console.error('Thumbnail failed', err);
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

const queue = new ThumbnailQueue();

/** Draws every page thumbnail again (after the PDF renderer restarted). */
export function resetThumbnails() {
  queue.reset();
}

/** Which markups the drawing shows (MarkupTools): hidden layers, the list's hide filter, Show Spaces. */
export interface MarkupView {
  /** The markups of a page the drawing shows, in drawing order. */
  shownMarkups(markups: readonly Markup[]): Markup[];
  subscribeView(listener: () => void): () => void;
}

const NO_MARKUPS: readonly Markup[] = [];

/**
 * Each page's shown markups in drawing order. One subscription for the whole panel; a page keeps
 * the same array while none of its markups changed, so only that page's thumbnail redraws.
 */
function usePagedMarkups(store: MarkupDocument | null, view: MarkupView | null): ReadonlyMap<number, readonly Markup[]> {
  const [byPage, setByPage] = useState<ReadonlyMap<number, readonly Markup[]>>(() => new Map());
  useEffect(() => {
    if (!store) {
      setByPage(new Map());
      return;
    }
    const read = () => {
      const grouped = new Map<number, Markup[]>();
      for (const m of store.all()) {
        const list = grouped.get(m.pageIndex);
        if (list) list.push(m);
        else grouped.set(m.pageIndex, [m]);
      }
      setByPage((prev) => {
        const next = new Map<number, readonly Markup[]>();
        for (const [page, list] of grouped) {
          const shown = view ? view.shownMarkups(list) : list.sort((a, b) => a.createdAt - b.createdAt);
          if (!shown.length) continue;
          // Markups are replaced on every edit, so unchanged entries compare equal by reference.
          const old = prev.get(page);
          next.set(page, old && old.length === shown.length && old.every((m, i) => m === shown[i]) ? old : shown);
        }
        return next;
      });
    };
    read();
    const offStore = store.subscribe(read);
    const offView = view?.subscribeView(read);
    return () => {
      offStore();
      offView?.();
    };
  }, [store, view]);
  return byPage;
}

interface ThumbProps {
  doc: PdfDocument;
  /** The document's markups, for their scales and legends. */
  store: MarkupDocument | null;
  /** This page's shown markups, drawn over the page. */
  markups: readonly Markup[];
  page: number;
  /** Width drawn on screen. Can change ahead of `renderW` while the slider is moving. */
  thumbW: number;
  /** Width the bitmap is rendered at, after the slider settles. */
  renderW: number;
  label: string;
  /** Printed sheet number, edited by double-clicking the label. */
  sheet: string;
  scale?: string;
  /** Vertical scale, shown under `scale` when the page is scaled differently in Y. */
  yScale?: string;
  editable: boolean;
  active: boolean;
  selected: boolean;
  dragging: boolean;
  dropBefore: boolean;
  /** A drop after this page: the line shows after it. */
  dropAfter: boolean;
  /** Visual slot index in the thumbnail grid (used for pointer hit-testing). */
  slot: number;
  onClick: (e: React.MouseEvent) => void;
  onPointerDown: (e: React.PointerEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onRename: (sheet: string) => void;
  onContextMenu: (e: React.MouseEvent) => void;
  /** Bumped to open the label editor from outside (the right-click menu's Rename Page Label). */
  renameTick: number;
}

function Thumbnail({ doc, store, markups, page, thumbW, renderW, label, sheet, scale, yScale, editable, active, selected, dragging, dropBefore, dropAfter, slot, onClick, onPointerDown, onDragOver, onDrop, onRename, onContextMenu, renameTick }: ThumbProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { showMeasureLabels } = useSettings();
  const [editing, setEditing] = useState(false);
  /** The rendered page, kept so markup edits redraw without rendering the page again. */
  const [base, setBase] = useState<ImageBitmap | null>(null);
  const [imageTick, setImageTick] = useState(0);
  /** Bumped to render the page again after the queue evicted (and closed) its bitmap. */
  const [renderTick, setRenderTick] = useState(0);
  useEffect(
    () =>
      queue.onReset(() => {
        setBase(null);
        setRenderTick((n) => n + 1);
      }),
    [],
  );
  const size = doc.pages[page]!;
  const height = Math.round((thumbW * size.height) / size.width);

  useEffect(() => {
    const canvas = canvasRef.current!;
    let cancelled = false;
    const draw = (b: ImageBitmap) => {
      if (!cancelled) setBase(b);
    };
    const cached = queue.get(doc, page, renderW);
    if (cached) {
      draw(cached);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) queue.request(doc, page, renderW, draw);
        else queue.cancel(doc, page, renderW);
      },
      { rootMargin: '200px' },
    );
    observer.observe(canvas);
    return () => {
      cancelled = true;
      observer.disconnect();
      queue.cancel(doc, page, renderW);
    };
  }, [doc, page, renderW, renderTick]);

  // Image markups load asynchronously; draw again once they arrive.
  useEffect(() => (markups.length ? onImageLoad(() => setImageTick((n) => n + 1)) : undefined), [markups]);

  useEffect(() => {
    const canvas = canvasRef.current!;
    if (!base) return;
    // The queue closes bitmaps it evicts; a closed one has zero size. Render the page again (once it
    // is in view) so markup changes still show.
    if (!base.width) {
      setBase(null);
      setRenderTick((n) => n + 1);
      return;
    }
    canvas.width = base.width;
    canvas.height = base.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(base, 0, 0);
    if (!markups.length || !store) return;
    const k = base.width / size.width;
    const legends = { all: () => store.all(), scaleFor: (p: number) => store.scaleFor(p), scaleOf: (m: Markup) => store.scaleOf(m) };
    ctx.save();
    ctx.scale(k, k);
    for (const m of markups) {
      try {
        drawMarkup(ctx, screenMarkup(m, showMeasureLabels), k, store.scaleOf(m), legends);
      } catch (err) {
        console.error('Thumbnail markup failed', err);
      }
    }
    ctx.restore();
  }, [base, markups, store, size.width, imageTick, showMeasureLabels]);

  useEffect(() => {
    if (renameTick && editable) setEditing(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renameTick]);

  return (
    <button
      className={`thumb${active ? ' active' : ''}${selected ? ' selected' : ''}${dragging ? ' dragging' : ''}${dropBefore ? ' drop-before' : ''}${dropAfter ? ' drop-after' : ''}`}
      data-page={slot}
      onClick={onClick}
      onPointerDown={editing ? undefined : onPointerDown}
      onContextMenu={editing ? undefined : onContextMenu}
      title={editable ? msg('{label} — double-click the label to rename', { label }) : label}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <canvas ref={canvasRef} style={{ width: thumbW, height }} />
      {editing ? (
        <input
          className="thumb-label-edit"
          autoFocus
          defaultValue={sheet}
          placeholder="A-101"
          aria-label={msg('Page label')}
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') e.currentTarget.blur();
            else if (e.key === 'Escape') setEditing(false);
          }}
          onKeyUp={(e) => e.preventDefault()}
          onBlur={(e) => {
            const v = e.target.value.trim();
            setEditing(false);
            if (v && v !== sheet) onRename(v);
          }}
        />
      ) : (
        <span
          onDoubleClick={(e) => {
            if (!editable) return;
            e.stopPropagation();
            setEditing(true);
          }}
        >
          {label}
        </span>
      )}
      {scale && (yScale ? (
        <>
          <span className="thumb-scale">X: {scale}</span>
          <span className="thumb-scale">Y: {yScale}</span>
        </>
      ) : (
        <span className="thumb-scale">{scale}</span>
      ))}
    </button>
  );
}

interface Props {
  doc: PdfDocument | null;
  /** The open document's markups, shown on the thumbnails. */
  store: MarkupDocument | null;
  /** Which of them the drawing shows; thumbnails show the same. */
  view: MarkupView | null;
  currentPage: number;
  sheets: Readonly<Record<number, SheetInfo>>;
  scales: Readonly<Record<number, Scale>>;
  busy: boolean;
  onGoTo: (pageIndex: number) => void;
  /** Applies page operations to the document (and everything attached to its pages). */
  onPageOps: (ops: PageOp[], inserts?: ArrayBuffer[]) => void;
  /** Files dropped on the thumbnails: their pages go in at page index `at` (the page count: at the end). */
  onInsertFiles: (files: File[], at: number) => void;
  /**
   * Whether dropped files can go in now. Like Insert Pages, a drop waits only for page operations
   * already running, not for the search index (`busy`), which can take minutes on a large set.
   */
  canInsertFiles: boolean;
  onSetScale: (pages: number[], scale: Scale) => void;
  onSetLabel: (pages: number[], label: string) => void;
  /** Starts the Calibrate tool; null when the document cannot take a scale. */
  onCalibrate: (() => void) | null;
  /** Opens Bulk Apply Page Scale for these pages. */
  onBulkScales: (pages: number[]) => void;
  /** Opens Page Labels (typed, or from regions) for these pages. */
  onPageLabels: (pages: number[]) => void;
  /**
   * Right-click in the thumbnails: `pages` are the pages it acts on (none between thumbnails);
   * `rename` opens that page's label editor.
   */
  onThumbMenu: (e: React.MouseEvent, pages: number[], rename: () => void) => void;
  /** Ctrl+C on the thumbnails: copies these pages. */
  onCopyPages: (pages: number[]) => void;
  /**
   * Ctrl+V on the thumbnails: pastes the copied pages before index `at`. False when there were
   * none to paste, and the key goes on to paste as it would elsewhere.
   */
  onPastePages: (at: number) => boolean;
  /** The selected thumbnails changed (empty when none, and when the panel closes). */
  onSelectionChange: (pages: number[]) => void;
  /** Starts pre-building the dragged pages' PDF once a thumbnail drag begins (desktop app). */
  onPrewarmDragOut?: ((pages: number[]) => void) | null;
  /**
   * Starts the way out of the window for a drag of these pages (desktop app); `onStarted` when the
   * system's drag has taken over. Null where pages cannot be dragged out.
   */
  onDragOut: ((pages: number[], onStarted: () => void) => DragOut | null) | null;
}

/** The nearest element around `el` that scrolls up and down and has something to scroll. */
function scrollerOf(el: HTMLElement | null): HTMLElement | null {
  for (let p = el; p; p = p.parentElement) {
    const overflow = getComputedStyle(p).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/** Page thumbnails with selection, reordering by drag, and page operations. */
export function PagesPanel({ doc, store, view, currentPage, sheets, scales, busy, onGoTo, onPageOps, onInsertFiles, canInsertFiles, onSetScale, onSetLabel, onCalibrate, onBulkScales, onPageLabels, onThumbMenu, onCopyPages, onPastePages, onSelectionChange, onPrewarmDragOut, onDragOut }: Props) {
  const [selected, setSelected] = useState<number[]>([]);
  const byPage = usePagedMarkups(store, view);
  const [anchor, setAnchor] = useState(0);
  /**
   * Where a drag would drop: page index `at`, and the thumbnail that shows the line (`thumb`, on
   * its "before" side when `at` is its page, on its "after" side when `at` is the next one).
   */
  const [dropAt, setDropAt] = useState<{ at: number; thumb: number } | null>(null);
  const dropAtRef = useRef<{ at: number; thumb: number } | null>(null);
  const updateDropAt = (next: { at: number; thumb: number } | null) => {
    const cur = dropAtRef.current;
    if (cur?.at === next?.at && cur?.thumb === next?.thumb) return;
    dropAtRef.current = next;
    setDropAt(next);
  };
  const [thumbW, setThumbW] = useState(storedThumbWidth);
  /** Bitmap width. Follows the slider after a short pause so dragging does not re-render every pixel. */
  const [renderW, setRenderW] = useState(thumbW);
  /** Optimistic page order shown immediately on drop while PDFium finishes saving the reordered PDF. */
  const [pendingMove, setPendingMove] = useState<{ fromDoc: PdfDocument; order: number[]; oldToNew: number[] } | null>(null);
  /** Floating translucent thumbnail clone shown while a thumbnail is dragged with the pointer. */
  const [dragGhost, setDragGhost] = useState<{
    label: string;
    pages: number[];
    width: number;
    height: number;
    offsetX: number;
    offsetY: number;
    srcCanvas: HTMLCanvasElement | null;
  } | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const ghostCanvasRef = useRef<HTMLCanvasElement>(null);
  /** Active pointer drag (internal thumbnail reorder, which keeps wheel scrolling working). */
  const pointerDrag = useRef<{
    pages: number[];
    startX: number;
    startY: number;
    x: number;
    y: number;
    offsetX: number;
    offsetY: number;
    width: number;
    height: number;
    srcCanvas: HTMLCanvasElement | null;
    active: boolean;
    label: string;
    out: DragOut | null;
    cleanup: () => void;
  } | null>(null);
  /** The pages last dragged out of the window: dropped back on the panel, they move as a reorder would. */
  const draggedOut = useRef<{ pages: number[]; doc: PdfDocument } | null>(null);
  const suppressClick = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const thumbsRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<HTMLLabelElement>(null);
  /** Scrolling while something is dragged near the list's top or bottom: where the pointer was, and when. */
  const edgeScroll = useRef<{ y: number; at: number; frame: number } | null>(null);
  /**
   * Scroll position captured when a drag-reorder starts its page op, kept across the resulting
   * document reload and active-page update so the list stays put after a drop.
   */
  const preserveScroll = useRef<{ scrollTop: number; fromDoc: PdfDocument; landedDoc: PdfDocument | null; fromPage: number; targetPage: number } | null>(null);
  const preserveScrollFrame = useRef(0);
  const wasBusy = useRef(busy);
  // Below this width the page buttons no longer fit on one row: they collapse into a menu.
  const head = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = head.current;
    if (!el) return;
    const measure = () => setNarrow(el.clientWidth < 330);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [!!doc]);
  const [rename, setRename] = useState<{ page: number; tick: number } | null>(null);
  const [scaleOpen, setScaleOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  // Selection refers to page numbers of the current document; reset when it changes.
  useEffect(() => setSelected([]), [doc]);

  // Rotate and Delete from the ribbon, menus and keys act on this selection too.
  useEffect(() => onSelectionChange(selected), [selected]);
  useEffect(() => () => onSelectionChange([]), []);

  useEffect(() => {
    try {
      localStorage.setItem(THUMB_SIZE_KEY, String(thumbW));
    } catch {
      // Not persisted; applies for this visit.
    }
    if (thumbW === renderW) return;
    const timeout = window.setTimeout(() => setRenderW(thumbW), 150);
    return () => window.clearTimeout(timeout);
  }, [thumbW, renderW]);

  const stopEdgeScroll = () => {
    if (edgeScroll.current) cancelAnimationFrame(edgeScroll.current.frame);
    edgeScroll.current = null;
  };
  useEffect(() => {
    window.addEventListener('dragend', stopEdgeScroll);
    window.addEventListener('drop', stopEdgeScroll);
    return () => {
      window.removeEventListener('dragend', stopEdgeScroll);
      window.removeEventListener('drop', stopEdgeScroll);
      pointerDrag.current?.cleanup();
      stopEdgeScroll();
      cancelAnimationFrame(preserveScrollFrame.current);
    };
  }, []);

  // Transfer cached thumbnail bitmaps before rendering when a reordered document arrives.
  if (pendingMove && doc && doc !== pendingMove.fromDoc) {
    queue.remap(pendingMove.fromDoc, doc, pendingMove.oldToNew);
  }
  useEffect(() => {
    if (pendingMove && doc !== pendingMove.fromDoc) setPendingMove(null);
  }, [doc, pendingMove]);

  // Keep the active thumbnail in view when navigating, but preserve the scroll position after a
  // drag-reorder reloads the document (and may shift the active page's index).
  useLayoutEffect(() => {
    if (!doc) return;
    const saved = preserveScroll.current;
    if (saved) {
      if (doc === saved.fromDoc) return;
      // Stop preserving scroll if the user navigated to a different page than the moved active page.
      if (currentPage !== saved.fromPage && currentPage !== saved.targetPage) {
        preserveScroll.current = null;
      } else {
        const list = scrollerOf(panelRef.current);
        if (list) list.scrollTop = saved.scrollTop;
        // Wait until currentPage has also caught up to targetPage before clearing preserveScroll,
        // so a late viewer page-change notification cannot trigger scrollIntoView.
        if (currentPage === saved.targetPage && saved.landedDoc !== doc) {
          saved.landedDoc = doc;
          cancelAnimationFrame(preserveScrollFrame.current);
          preserveScrollFrame.current = requestAnimationFrame(() => {
            preserveScrollFrame.current = requestAnimationFrame(() => {
              if (preserveScroll.current?.landedDoc === doc) preserveScroll.current = null;
            });
          });
        }
        return;
      }
    }
    const activeEl = thumbsRef.current?.children[currentPage];
    if (activeEl instanceof HTMLElement) activeEl.scrollIntoView({ block: 'nearest' });
  }, [doc, currentPage]);

  // Paint the grabbed thumbnail's bitmap into the floating drag preview once it mounts.
  useLayoutEffect(() => {
    const dst = ghostCanvasRef.current;
    const src = dragGhost?.srcCanvas;
    if (!dst || !src || !src.width || !src.height) return;
    dst.width = src.width;
    dst.height = src.height;
    dst.getContext('2d')?.drawImage(src, 0, 0);
  }, [dragGhost]);

  // If a reorder's page op failed or was rejected without replacing the document, revert optimistic state.
  useEffect(() => {
    if (wasBusy.current && !busy) {
      if (preserveScroll.current?.fromDoc === doc) preserveScroll.current = null;
      if (pendingMove?.fromDoc === doc) setPendingMove(null);
    }
    wasBusy.current = busy;
  }, [busy, doc, pendingMove]);

  if (!doc) return <p className="empty">{msg('No document open.')}</p>;
  const count = doc.pages.length;
  const chosen = selected.length ? [...selected].sort((a, b) => a - b) : [currentPage];

  const click = (i: number, e: React.MouseEvent) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    preserveScroll.current = null;
    if (e.shiftKey) {
      const [a, b] = [Math.min(anchor, i), Math.max(anchor, i)];
      setSelected(Array.from({ length: b - a + 1 }, (_, k) => a + k));
    } else if (e.ctrlKey || e.metaKey) {
      setSelected((s) => (s.includes(i) ? s.filter((x) => x !== i) : [...s, i]));
      setAnchor(i);
    } else {
      setSelected([i]);
      setAnchor(i);
      onGoTo(i);
    }
  };

  const menu = (i: number, e: React.MouseEvent) => {
    // Right-click on an unselected page selects it, as a plain click would.
    const pages = selected.includes(i) ? chosen : [i];
    if (!selected.includes(i)) {
      setSelected([i]);
      setAnchor(i);
      onGoTo(i);
    }
    onThumbMenu(e, pages, () => setRename((r) => ({ page: i, tick: (r?.tick ?? 0) + 1 })));
  };

  // Ctrl+C / Ctrl+V here copy and paste pages, not markups: the thumbnails' keys stop at the panel.
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === 'Delete' && !(e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) && !(e.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) {
      e.preventDefault();
      e.stopPropagation();
      if (!busy && count > 1) setDeleteOpen(true);
      return;
    }
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || (e.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return;
    const key = e.key.toLowerCase();
    if (key === 'c') onCopyPages(chosen);
    else if (key === 'a') setSelected(Array.from({ length: count }, (_, i) => i));
    else if (key !== 'v' || busy || !onPastePages(chosen.at(-1)! + 1)) return;
    e.preventDefault();
    e.stopPropagation();
  };

  const deletePages = () => setDeleteOpen(true);

  // Files from outside (PDFs, and the drawings and pictures Insert Pages takes) insert their pages
  // where they are dropped; thumbnails dragged within the panel move.
  const pagesEditable = !store || hasFacet(store, 'fileSteps');
  const filesDragged = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');
  const insertable = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name) || isCadFile(f) || isImageFile(f);
  const dragFilesOver = (e: React.DragEvent, at: number, thumb: number) => {
    e.preventDefault();
    e.stopPropagation();
    const accepted = pagesEditable && canInsertFiles;
    e.dataTransfer.dropEffect = accepted ? 'copy' : 'none';
    updateDropAt(accepted ? { at, thumb } : null);
  };
  const dropFiles = (e: React.DragEvent, at: number) => {
    e.preventDefault();
    e.stopPropagation();
    updateDropAt(null);
    let files = [...e.dataTransfer.files].filter(insertable);
    const own = files.filter((f) => desktop()?.dragOut?.isOwn(f));
    if (own.length) {
      files = files.filter((f) => !own.includes(f));
      if (draggedOut.current?.doc === doc && pagesEditable && canInsertFiles) moveTo(draggedOut.current.pages, at);
    }
    if (files.length && pagesEditable && canInsertFiles) onInsertFiles(files, at);
  };

  /** The page index a drag over thumbnail `i` would drop at: before it or after it, by the half the pointer is in. */
  const dropIndexOver = (e: React.DragEvent, i: number) => {
    const el = e.currentTarget as HTMLElement;
    const box = el.getBoundingClientRect();
    const neighbour = (el.nextElementSibling ?? el.previousElementSibling)?.getBoundingClientRect();
    return thumbDropIndex(i, box, e.clientX, e.clientY, { sideBySide: sideBySide(box, neighbour), rtl: getComputedStyle(el).direction === 'rtl' });
  };

  /** Hit-tests which thumbnail slot pointer coordinates `(x, y)` would drop onto. */
  const hitTestDrop = (x: number, y: number): { at: number; thumb: number } | null => {
    const panel = panelRef.current;
    const thumbs = thumbsRef.current;
    if (!panel || !thumbs) return null;
    const panelBox = panel.getBoundingClientRect();
    if (x < panelBox.left || x > panelBox.right || y < panelBox.top || y > panelBox.bottom) return null;
    const el = document.elementFromPoint(x, y);
    const thumbEl = el?.closest<HTMLElement>('.thumb');
    if (thumbEl && thumbs.contains(thumbEl)) {
      const slot = Number(thumbEl.dataset.page);
      if (Number.isInteger(slot) && slot >= 0 && slot < count) {
        const box = thumbEl.getBoundingClientRect();
        const neighbour = (thumbEl.nextElementSibling ?? thumbEl.previousElementSibling)?.getBoundingClientRect();
        const at = thumbDropIndex(slot, box, x, y, { sideBySide: sideBySide(box, neighbour), rtl: getComputedStyle(thumbEl).direction === 'rtl' });
        return { at, thumb: slot };
      }
    }
    if (el && thumbs.contains(el) && count > 0) return { at: count, thumb: count - 1 };
    return null;
  };

  // A drag near the top or bottom of the visible thumbnail area scrolls the list, so a page can go
  // somewhere out of view. Works for both pointer-based thumbnail drags and external file drags.
  const scrollStepFor = (y: number) => {
    const list = scrollerOf(panelRef.current);
    if (!list) return null;
    const { top, bottom } = visibleScrollBounds(
      list.getBoundingClientRect(),
      head.current?.getBoundingClientRect(),
      zoomRef.current?.getBoundingClientRect(),
    );
    return { list, step: edgeScrollStep(y, top, bottom) };
  };

  const updateEdgeScroll = (y: number, internal: boolean) => {
    const hit = scrollStepFor(y);
    if (!hit || !hit.step) {
      stopEdgeScroll();
      return;
    }
    const now = performance.now();
    if (edgeScroll.current) {
      edgeScroll.current.y = y;
      edgeScroll.current.at = now;
      return;
    }
    const tick = () => {
      const state = edgeScroll.current;
      // External file drags have no dragend inside the panel, so time out if dragover goes quiet.
      if (!state || (!internal && performance.now() - state.at > 1000)) return stopEdgeScroll();
      const next = scrollStepFor(state.y);
      if (!next || !next.step) return stopEdgeScroll();
      next.list.scrollTop += next.step;
      const d = pointerDrag.current;
      if (d?.active) updateDropAt(hitTestDrop(d.x, d.y));
      state.frame = requestAnimationFrame(tick);
    };
    edgeScroll.current = { y, at: now, frame: requestAnimationFrame(tick) };
  };

  const dragScroll = (e: React.DragEvent) => updateEdgeScroll(e.clientY, false);

  const moveTo = (pages: number[], before: number) => {
    if (!pages.length) return;
    // FPDF_MovePages places the moved pages starting at an index of the resulting document.
    const to = before - pages.filter((p) => p < before).length;
    const unchanged = pages.every((p, k) => p === to + k);
    if (!unchanged) {
      const { order, oldToNew } = reorderPages(count, pages, to);
      const list = scrollerOf(panelRef.current);
      if (list) {
        preserveScroll.current = {
          scrollTop: list.scrollTop,
          fromDoc: doc,
          landedDoc: null,
          fromPage: currentPage,
          targetPage: oldToNew[currentPage] ?? currentPage,
        };
      }
      setPendingMove({ fromDoc: doc, order, oldToNew });
      onPageOps([{ type: 'move', pages, to }]);
    }
  };

  // Pointer-based thumbnail reordering: unlike HTML5 draggable, the mouse wheel scrolls the panel
  // natively while a thumbnail is grabbed.
  const startThumbPointerDrag = (page: number, label: string, e: React.PointerEvent) => {
    if (e.button !== 0 || !canInsertFiles || !pagesEditable) return;
    pointerDrag.current?.cleanup();
    const pages = selected.includes(page) ? chosen : [page];
    const thumbEl = e.currentTarget as HTMLElement;
    const rect = thumbEl.getBoundingClientRect();
    const srcCanvas = thumbEl.querySelector('canvas');
    const canvasRect = srcCanvas?.getBoundingClientRect();
    const width = Math.round(canvasRect?.width ?? thumbW);
    const height = Math.round(canvasRect?.height ?? thumbW);
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;
    let prewarmFrame = 0;
    let prewarmTimer = 0;
    const onMove = (ev: PointerEvent) => {
      const d = pointerDrag.current;
      if (!d) return;
      d.x = ev.clientX;
      d.y = ev.clientY;
      if (!d.active) {
        if (Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) < 5) return;
        d.active = true;
        suppressClick.current = true;
        if (!selected.includes(page)) setSelected([page]);
        document.body.style.userSelect = 'none';
        setDragGhost({ label: d.label, pages: d.pages, width: d.width, height: d.height, offsetX: d.offsetX, offsetY: d.offsetY, srcCanvas: d.srcCanvas });
        if (onPrewarmDragOut && e.pointerType === 'mouse') {
          // Yield one frame so the drag ghost paints first and quick in-panel reorders stay smooth.
          prewarmFrame = requestAnimationFrame(() => {
            prewarmFrame = 0;
            prewarmTimer = window.setTimeout(() => {
              prewarmTimer = 0;
              if (pointerDrag.current === d && d.active) onPrewarmDragOut(d.pages);
            }, 0);
          });
        }
      }
      if (ghostRef.current) ghostRef.current.style.transform = `translate3d(${ev.clientX - d.offsetX}px, ${ev.clientY - d.offsetY}px, 0)`;
      const panelBox = panelRef.current?.getBoundingClientRect();
      const insidePanel = !!panelBox && ev.clientX >= panelBox.left && ev.clientX <= panelBox.right && ev.clientY >= panelBox.top && ev.clientY <= panelBox.bottom;
      if (insidePanel) {
        updateEdgeScroll(ev.clientY, true);
        updateDropAt(hitTestDrop(ev.clientX, ev.clientY));
      } else {
        stopEdgeScroll();
        updateDropAt(null);
      }
      // Touch and pen have no system file drag to hand over to.
      if (onDragOut && e.pointerType === 'mouse') {
        const outside = ev.clientX < 0 || ev.clientY < 0 || ev.clientX >= window.innerWidth || ev.clientY >= window.innerHeight;
        if (!insidePanel) {
          d.out ||= onDragOut(d.pages, () => {
            draggedOut.current = { pages: d.pages, doc };
            // The system drag swallows the button's release.
            finish(false);
          }) ?? null;
        }
        d.out?.move(outside ? 'outside' : insidePanel ? 'panel' : 'window');
      }
    };
    const finish = (commit: boolean, ev?: PointerEvent) => {
      const d = pointerDrag.current;
      if (!d) return;
      d.cleanup();
      if (!d.active) return;
      const target = commit && ev ? (hitTestDrop(ev.clientX, ev.clientY) ?? dropAtRef.current) : null;
      updateDropAt(null);
      if (target) moveTo(d.pages, target.at);
      // Clear click suppression after the synthetic click (if any) from pointerup has fired.
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 0);
    };
    const onUp = (ev: PointerEvent) => finish(true, ev);
    const onCancel = () => finish(false);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(false);
      }
    };
    const cleanup = () => {
      cancelAnimationFrame(prewarmFrame);
      window.clearTimeout(prewarmTimer);
      pointerDrag.current?.out?.end();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      document.body.style.userSelect = '';
      stopEdgeScroll();
      setDragGhost(null);
      pointerDrag.current = null;
    };
    pointerDrag.current = { pages, startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, offsetX, offsetY, width, height, srcCanvas, active: false, label, out: null, cleanup };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  const activePending = pendingMove?.fromDoc === doc ? pendingMove : null;
  const pageOrder = activePending ? activePending.order : doc.pages.map((_, i) => i);

  return (
    <div
      className="pages-panel"
      ref={panelRef}
      onScroll={() => {
        const d = pointerDrag.current;
        if (d?.active) updateDropAt(hitTestDrop(d.x, d.y));
      }}
      onDragOverCapture={dragScroll}
      onDropCapture={stopEdgeScroll}
      onDragEndCapture={stopEdgeScroll}
      onDragLeave={(e) => {
        // Out of the panel altogether (null: out of the window), not just from one thumbnail to the next.
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) stopEdgeScroll();
      }}
    >
      <div className={`pages-head${narrow ? ' narrow' : ''}`} ref={head}>
        {/* A document whose pages or scales cannot be changed has no buttons for it. */}
        {(!store || hasFacet(store, 'fileSteps')) && (
          <div className="sheet-actions">
            {narrow ? (
              <OverflowMenu
                label={msg('Pages')}
                items={[
                  { label: msg('Rotate anticlockwise'), title: msg('{count, plural, one {Rotate the page anticlockwise} other {Rotate # pages anticlockwise}}', { count: chosen.length }), disabled: busy, onClick: () => onPageOps([{ type: 'rotate', pages: chosen, quarterTurns: -1 }]) },
                  { label: msg('Rotate clockwise'), title: msg('{count, plural, one {Rotate the page clockwise} other {Rotate # pages clockwise}}', { count: chosen.length }), disabled: busy, onClick: () => onPageOps([{ type: 'rotate', pages: chosen, quarterTurns: 1 }]) },
                  { label: msg('Delete'), title: msg('{count, plural, one {Delete the page} other {Delete # pages}}', { count: chosen.length }), disabled: busy || chosen.length >= count, onClick: deletePages },
                  { label: msg('Page Label'), title: msg('{count, plural, one {Set the page label} other {Set the labels of # pages}}', { count: chosen.length }), disabled: busy, onClick: () => onPageLabels(selected.length > 1 ? chosen : [currentPage]), separated: true },
                  { label: msg('Insert PDF…'), title: msg('Insert the pages of another PDF after the selection'), disabled: busy, onClick: () => fileRef.current?.click() },
                  { label: msg('Bulk Scales'), title: msg('Review and set the scale of many pages at once'), disabled: busy, onClick: () => onBulkScales(selected.length > 1 ? chosen : []), separated: true },
                ]}
              />
            ) : (
              <>
                <button className="btn small" disabled={busy} title={msg('{count, plural, one {Rotate the page anticlockwise} other {Rotate # pages anticlockwise}}', { count: chosen.length })} onClick={() => onPageOps([{ type: 'rotate', pages: chosen, quarterTurns: -1 }])}>
                  ⟲
                </button>
                <button className="btn small" disabled={busy} title={msg('{count, plural, one {Rotate the page clockwise} other {Rotate # pages clockwise}}', { count: chosen.length })} onClick={() => onPageOps([{ type: 'rotate', pages: chosen, quarterTurns: 1 }])}>
                  ⟳
                </button>
                <button className="btn small" disabled={busy || chosen.length >= count} title={msg('{count, plural, one {Delete the page} other {Delete # pages}}', { count: chosen.length })} onClick={deletePages}>
                  {msg('Delete')}
                </button>
                <button className="btn small" disabled={busy} title={msg('{count, plural, one {Set the page label} other {Set the labels of # pages}}', { count: chosen.length })} onClick={() => onPageLabels(selected.length > 1 ? chosen : [currentPage])}>
                  {msg('Page Label')}
                </button>
                <button className="btn small" disabled={busy} title={msg('Insert the pages of another PDF after the selection')} onClick={() => fileRef.current?.click()}>
                  {msg('Insert PDF…')}
                </button>
              </>
            )}
            <input
              ref={fileRef}
              type="file"
              accept="application/pdf"
              hidden
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) onPageOps([{ type: 'insert', source: 0, at: chosen.at(-1)! + 1 }], [await file.arrayBuffer()]);
              }}
            />
          </div>
        )}
        {(!store || hasFacet(store, 'setup')) && (
          <div className="sheet-actions">
            <ScaleControl
              scale={chosen.length === 1 ? (scales[chosen[0]!] ?? null) : null}
              disabled={busy}
              onPreset={(s) => onSetScale(chosen, s)}
              onCustom={() => setScaleOpen(true)}
              onBulk={narrow ? undefined : () => onBulkScales(selected.length > 1 ? chosen : [])}
              compact={narrow}
            />
          </div>
        )}
      </div>
      <div
        className="thumbs"
        ref={thumbsRef}
        style={{ '--thumb-w': `${thumbW}px` } as CSSProperties}
        tabIndex={-1}
        onKeyDown={keys}
        onContextMenu={(e) => {
          // Between thumbnails: no page, so only what needs none is offered.
          if ((e.target as HTMLElement).closest('.thumb')) return;
          setSelected([]);
          onThumbMenu(e, [], () => {});
        }}
        onDragLeave={() => updateDropAt(null)}
        onDrop={(e) => {
          // Dropped below the last page.
          if (filesDragged(e)) return dropFiles(e, count);
          e.preventDefault();
          updateDropAt(null);
        }}
        onDragOver={(e) => (filesDragged(e) ? dragFilesOver(e, count, count - 1) : e.preventDefault())}
      >
        {pageOrder.map((srcPage, pos) => {
          const label = sheets[srcPage]?.number ? `${sheets[srcPage]!.number} · ${pos + 1}` : String(pos + 1);
          return (
            <Thumbnail
              store={store}
              markups={byPage.get(srcPage) ?? NO_MARKUPS}
              key={`${doc.id}:${srcPage}`}
              doc={doc}
              page={srcPage}
              slot={pos}
              thumbW={thumbW}
              renderW={renderW}
              label={label}
              sheet={sheets[srcPage]?.number ?? ''}
              scale={scales[srcPage]?.label}
              yScale={scales[srcPage] ? yScaleLabel(scales[srcPage]!) ?? undefined : undefined}
              editable={!busy}
              onRename={(v) => onSetLabel([srcPage], v)}
              active={srcPage === currentPage}
              selected={selected.includes(srcPage)}
              dragging={!!dragGhost?.pages.includes(srcPage)}
              dropBefore={dropAt?.thumb === pos && dropAt.at === pos}
              dropAfter={dropAt?.thumb === pos && dropAt.at === pos + 1}
              onClick={(e) => click(srcPage, e)}
              onPointerDown={(e) => startThumbPointerDrag(srcPage, label, e)}
              onContextMenu={(e) => menu(srcPage, e)}
              renameTick={rename?.page === srcPage ? rename.tick : 0}
              onDragOver={(e) => {
                if (filesDragged(e)) return dragFilesOver(e, dropIndexOver(e, pos), pos);
                e.preventDefault();
              }}
              onDrop={(e) => {
                if (filesDragged(e)) return dropFiles(e, dropIndexOver(e, pos));
                e.preventDefault();
                e.stopPropagation();
                updateDropAt(null);
              }}
            />
          );
        })}
      </div>
      {dragGhost && (
        <div
          ref={ghostRef}
          className="thumb thumb-drag-ghost"
          style={{ transform: `translate3d(${(pointerDrag.current?.x ?? 0) - dragGhost.offsetX}px, ${(pointerDrag.current?.y ?? 0) - dragGhost.offsetY}px, 0)` }}
        >
          <canvas ref={ghostCanvasRef} style={{ width: dragGhost.width, height: dragGhost.height }} />
          <span>
            {dragGhost.label}
            {dragGhost.pages.length > 1 ? ` (+${dragGhost.pages.length - 1})` : ''}
          </span>
        </div>
      )}
      <label className="thumb-zoom" ref={zoomRef}>
        <span aria-hidden="true">−</span>
        <input
          type="range"
          min={THUMB_MIN}
          max={THUMB_MAX}
          step={1}
          value={thumbW}
          aria-label={msg('Thumbnail size')}
          title={msg('Thumbnail size')}
          onChange={(e) => setThumbW(clampThumbWidth(Number(e.target.value)))}
        />
        <span aria-hidden="true">+</span>
      </label>
      {scaleOpen && (
        <SetScaleDialog
          scale={scales[chosen[0]!] ?? null}
          pageCount={count}
          currentPage={currentPage}
          selected={selected}
          onCalibrate={
            onCalibrate &&
            (() => {
              setScaleOpen(false);
              onCalibrate();
            })
          }
          onApply={(pages, scale) => {
            onSetScale(pages, scale);
            setScaleOpen(false);
          }}
          onCancel={() => setScaleOpen(false)}
        />
      )}
      {deleteOpen && (
        <DeletePagesDialog
          pageCount={count}
          selected={chosen}
          onDelete={(pages) => {
            setDeleteOpen(false);
            setSelected([]);
            onPageOps([{ type: 'delete', pages }]);
          }}
          onCancel={() => setDeleteOpen(false)}
        />
      )}
    </div>
  );
}
