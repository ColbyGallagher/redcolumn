import { msg } from '@nb/i18n';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MarkupTools } from '../markup/MarkupTools';
import { notePosition, type MarkupNote } from '../review/markupNote';
import type { TileViewer } from '../viewer/TileViewer';

const DELAY_MS = 350;

interface Shown extends MarkupNote {
  x: number;
  y: number;
}

/**
 * Who made the markup under a resting pointer, and that it may not be edited. Only while selecting
 * or panning with no button held, and it takes no pointer events.
 */
export function MarkupHoverNote({ canvas, viewer, tools, noteFor }: {
  canvas: HTMLCanvasElement;
  viewer: TileViewer;
  tools: MarkupTools;
  noteFor: (markupId: string) => MarkupNote | null;
}) {
  const [shown, setShown] = useState<Shown | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const ask = useRef(noteFor);
  ask.current = noteFor;

  useEffect(() => {
    const win = canvas.ownerDocument.defaultView!;
    let timer = 0;
    let at: { x: number; y: number } | null = null;
    const hide = () => {
      win.clearTimeout(timer);
      at = null;
      setShown(null);
    };
    const show = () => {
      const { tool } = tools.getState();
      if (!at || (tool !== 'select' && tool !== 'pan')) return;
      const page = viewer.pageNearClient(at.x, at.y);
      const markup = tools.markupAt(viewer.clientToPage(at.x, at.y, page), page);
      const note = markup && ask.current(markup.id);
      if (note) setShown({ ...note, ...at });
    };
    const move = (e: PointerEvent) => {
      if (e.buttons || e.pointerType === 'touch') return hide();
      // A hand is never quite still.
      if (at && Math.hypot(e.clientX - at.x, e.clientY - at.y) < 3) return;
      hide();
      at = { x: e.clientX, y: e.clientY };
      timer = win.setTimeout(show, DELAY_MS);
    };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerdown', hide);
    canvas.addEventListener('pointerleave', hide);
    canvas.addEventListener('wheel', hide, { passive: true });
    win.addEventListener('keydown', hide);
    return () => {
      win.clearTimeout(timer);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerdown', hide);
      canvas.removeEventListener('pointerleave', hide);
      canvas.removeEventListener('wheel', hide);
      win.removeEventListener('keydown', hide);
    };
  }, [canvas, viewer, tools]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !shown) return;
    const win = el.ownerDocument.defaultView!;
    const { left, top } = notePosition(shown, { width: el.offsetWidth, height: el.offsetHeight }, { width: win.innerWidth, height: win.innerHeight });
    // A place in the window, so physical in either writing direction.
    el.style.transform = `translate(${left}px, ${top}px)`;
  }, [shown]);

  if (!shown) return null;
  return createPortal(
    <div ref={box} className="markup-note" role="tooltip">
      <div>{shown.author}</div>
      {shown.denied && <div className="markup-note-denied">{msg('You don’t have permission to edit this markup.')}</div>}
    </div>,
    canvas.ownerDocument.body,
  );
}
