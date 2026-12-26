import type { PointerPlace } from '@nb/sync';
import { useEffect } from 'react';
import { CURSOR_IDLE_MS, PointerSender, RemoteCursors, type DrawnCursor } from './cursors';
import type { ReviewDocument } from './ReviewDocument';
import { settings } from '../settings/settings';
import type { TileViewer } from '../viewer/TileViewer';

/*
 * Live cursors on one viewer: tells the others where this pointer is on the drawing, and draws
 * theirs on a layer of its own over the canvas, so that a move renders neither React nor the PDF.
 */

const SVG = 'http://www.w3.org/2000/svg';

function cursorElement(document: Document, cursor: DrawnCursor): HTMLElement {
  const el = document.createElement('div');
  el.className = 'live-cursor';
  el.style.setProperty('--cursor-colour', cursor.colour);
  const arrow = document.createElementNS(SVG, 'svg');
  arrow.setAttribute('viewBox', '0 0 16 20');
  const path = document.createElementNS(SVG, 'path');
  // The tip is the point shown, at the arrow's own origin.
  path.setAttribute('d', 'M1 1v15l4.2-3.6 2.7 6.1 3-1.3-2.7-6H14z');
  arrow.append(path);
  const name = document.createElement('span');
  name.className = 'live-cursor-name';
  el.append(arrow, name);
  return el;
}

/** Returns what takes it all down again. */
export function attachLiveCursors(viewer: TileViewer, canvas: HTMLCanvasElement, doc: ReviewDocument): () => void {
  const document = canvas.ownerDocument;
  const window = document.defaultView!;
  const layer = document.createElement('div');
  layer.className = 'live-cursors';
  // Moves are not for a screen reader: who is here is in the status bar's list.
  layer.setAttribute('aria-hidden', 'true');
  canvas.after(layer);

  const remote = new RemoteCursors();
  const sender = new PointerSender((at: PointerPlace | null) => doc.sendPointer(at));
  const elements = new Map<string, HTMLElement>();
  let frame = 0;
  let timer = 0;
  /** Where this pointer is in the window, while it is over the canvas. */
  let own: { x: number; y: number } | null = null;
  let movedAt = -Infinity;
  /** The connections that were here last time, to tell who has joined. */
  let here = new Set<string>();

  const report = () => {
    const allowed =
      settings.get().showMyCursor &&
      doc.sync.connection === 'connected' &&
      doc.pointersSupported &&
      document.visibilityState === 'visible' &&
      doc.others.some((u) => u.userId !== doc.info.userId);
    // Nothing to send: the canvas is not measured, as this runs on every move and view change.
    if (!allowed || !own) {
      sender.leave();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const over = own.x >= rect.left && own.x <= rect.right && own.y >= rect.top && own.y <= rect.bottom;
    const pageIndex = over ? viewer.pageAtClient(own!.x, own!.y) : null;
    const size = pageIndex === null ? null : viewer.pageSize(pageIndex);
    if (pageIndex !== null && size) {
      const [x, y] = viewer.clientToPage(own!.x, own!.y, pageIndex);
      // Beside a page there is nothing to point at.
      if (x >= 0 && y >= 0 && x <= size.width && y <= size.height) {
        const round = (n: number) => Math.round(n * 100) / 100;
        sender.move({ pageIndex, x: round(x), y: round(y), revisionId: doc.info.revisionId });
        return;
      }
    }
    sender.leave();
  };

  const draw = () => {
    window.cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    frame = 0;
    const { cursors, next } = settings.get().showOtherCursors
      ? remote.frame(performance.now(), window.matchMedia('(prefers-reduced-motion: reduce)').matches, (page) => viewer.isPlaced(page))
      : { cursors: [], next: null };
    // Everything is measured before anything is written, and nothing when there is nothing to show.
    let places: { x: number; y: number }[] = [];
    if (cursors.length) {
      const rect = canvas.getBoundingClientRect();
      places = cursors.map((c) => {
        const [x, y] = viewer.pageToClient([c.x, c.y], c.pageIndex);
        return { x: x - rect.left, y: y - rect.top };
      });
      const box = { left: canvas.offsetLeft, top: canvas.offsetTop, width: canvas.clientWidth, height: canvas.clientHeight };
      layer.style.cssText = `inset-inline-start:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px`;
    }
    const kept = new Set<string>();
    cursors.forEach((cursor, i) => {
      const place = places[i]!;
      kept.add(cursor.connectionId);
      let el = elements.get(cursor.connectionId);
      if (!el) {
        el = cursorElement(document, cursor);
        elements.set(cursor.connectionId, el);
        layer.append(el);
      }
      const name = el.lastElementChild!;
      if (name.textContent !== cursor.name) name.textContent = cursor.name;
      el.style.transform = `translate(${place.x}px, ${place.y}px)`;
      el.style.opacity = String(cursor.opacity);
    });
    for (const [id, el] of elements) {
      if (kept.has(id)) continue;
      el.remove();
      elements.delete(id);
    }
    if (next === 'frame') frame = window.requestAnimationFrame(draw);
    else if (next) timer = window.setTimeout(draw, next.wait);
  };

  /** Several moves in one frame are drawn once. */
  const redraw = () => {
    if (!frame && (settings.get().showOtherCursors || elements.size)) frame = window.requestAnimationFrame(draw);
  };

  const onStatus = () => {
    if (doc.sync.connection !== 'connected') {
      remote.clear();
      sender.reset();
    }
    remote.setPeople(doc.others, doc.info.userId);
    const joined = doc.others.some((u) => u.userId !== doc.info.userId && !here.has(u.connectionId));
    here = new Set(doc.others.map((u) => u.connectionId));
    // The server keeps no pointer, so one that rests is said again for them.
    if (joined && performance.now() - movedAt < CURSOR_IDLE_MS) sender.repeat();
    report();
    redraw();
  };
  const onMove = (e: PointerEvent) => {
    // A finger on the glass is scrolling the drawing more often than pointing at it.
    own = e.pointerType === 'touch' ? null : { x: e.clientX, y: e.clientY };
    movedAt = performance.now();
    report();
  };
  const onLeave = () => {
    own = null;
    report();
  };

  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerdown', onMove);
  canvas.addEventListener('pointerleave', onLeave);
  canvas.addEventListener('pointercancel', onLeave);
  document.addEventListener('visibilitychange', report);
  const stop = [
    doc.onPointers((moves) => {
      remote.apply(moves, doc.info.revisionId, performance.now());
      redraw();
    }),
    doc.subscribeStatus(onStatus),
    // The drawing moved under a pointer that did not: both kinds of cursor are placed again.
    viewer.onViewFollow(() => {
      // Read first: the other way round, what `draw` wrote would be laid out to be read.
      report();
      draw();
    }),
    settings.subscribe(() => {
      report();
      redraw();
    }),
  ];
  onStatus();

  return () => {
    for (const unsubscribe of stop) unsubscribe();
    canvas.removeEventListener('pointermove', onMove);
    canvas.removeEventListener('pointerdown', onMove);
    canvas.removeEventListener('pointerleave', onLeave);
    canvas.removeEventListener('pointercancel', onLeave);
    document.removeEventListener('visibilitychange', report);
    window.cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    sender.leave();
    layer.remove();
  };
}

/** Live cursors for a pane, while it shows a document on a server. */
export function useLiveCursors(viewer: TileViewer | undefined, doc: ReviewDocument | undefined): void {
  useEffect(() => {
    if (!viewer || !doc) return;
    return attachLiveCursors(viewer, viewer.element, doc);
  }, [viewer, doc]);
}
