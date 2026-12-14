import { useEffect, useReducer, useSyncExternalStore } from 'react';
import { highlights } from '../../chat/highlights';
import type { TileViewer } from '../../viewer/TileViewer';

/**
 * The chat's highlights over the drawing on screen (chat/highlights.ts): drawn in screen space
 * above the viewer, following it as it pans and zooms, and clipped to it.
 */
export function ChatHighlights({ viewer, documentId }: { viewer: TileViewer | null; documentId: string | null }) {
  const list = useSyncExternalStore(highlights.subscribe, highlights.get);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const shown = viewer && documentId ? list.filter((h) => h.documentId === documentId) : [];
  const any = shown.length > 0;
  useEffect(() => {
    if (!viewer || !any) return;
    const offView = viewer.onViewChange(redraw);
    const offZoom = viewer.onZoom(redraw);
    window.addEventListener('resize', redraw);
    return () => {
      offView();
      offZoom();
      window.removeEventListener('resize', redraw);
    };
  }, [viewer, any]);
  if (!viewer || !any) return null;
  const clip = viewer.clientRect();
  return (
    <div className="chat-hl-layer" aria-hidden="true" style={{ left: clip.left, top: clip.top, width: clip.width, height: clip.height }}>
      {shown.flatMap((h) =>
        h.regions.map((r, i) => {
          // Four corners, so a turned view still gets the box around them.
          const corners = [
            [r.x, r.y],
            [r.x + r.w, r.y],
            [r.x + r.w, r.y + r.h],
            [r.x, r.y + r.h],
          ].map((p) => viewer.pageToClient(p as [number, number], h.pageIndex));
          const xs = corners.map((c) => c[0] - clip.left);
          const ys = corners.map((c) => c[1] - clip.top);
          const left = Math.min(...xs);
          const top = Math.min(...ys);
          const pad = h.kind === 'point' ? 6 : 3;
          return (
            <div
              key={`${h.id}-${i}`}
              className={`chat-hl ${h.kind}`}
              data-testid="chat-highlight"
              style={{ left: left - pad, top: top - pad, width: Math.max(...xs) - left + pad * 2, height: Math.max(...ys) - top + pad * 2, animationDuration: `${h.ms}ms` }}
            >
              {i === 0 && h.label && <span className="chat-hl-label">{h.label}</span>}
            </div>
          );
        }),
      )}
    </div>
  );
}
