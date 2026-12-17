/**
 * A page view can live in a window other than the app's own: a second window for the same document
 * (a portal), whose elements belong to that window's document. These helpers find that window and
 * read it without `instanceof`, which fails across windows (each has its own HTMLElement).
 */

interface HostedNode<W> {
  ownerDocument?: { defaultView?: W | null } | null;
}

/** The window an element is shown in; `fallback` (the app's window) for a detached element. */
export function hostWindowOf<W>(node: HostedNode<W> | null | undefined, fallback: W): W {
  return node?.ownerDocument?.defaultView ?? fallback;
}

/** A window's device pixels per CSS pixel; 1 when it reports none or nonsense. */
export function pixelRatioOf(win: { devicePixelRatio?: number } | null | undefined): number {
  const dpr = win?.devicePixelRatio;
  return typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}
