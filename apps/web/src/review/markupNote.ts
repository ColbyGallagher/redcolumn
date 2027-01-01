/** What hovering over a markup in a server document says of it. */
export interface MarkupNote {
  author: string;
  /** The person may not edit it. */
  denied: boolean;
}

/** Nothing is said of one's own markups, or of one that is not a record of the project. */
export function markupNote(m: { ownerUserId: string | undefined; userId: string; author: string; mayEdit: boolean }): MarkupNote | null {
  if (!m.ownerUserId || m.ownerUserId === m.userId || !m.author) return null;
  return { author: m.author, denied: !m.mayEdit };
}

/** Below and after the pointer, or on the other side of it where the window ends, so never under it. */
export function notePosition(pointer: { x: number; y: number }, size: { width: number; height: number }, win: { width: number; height: number }): { left: number; top: number } {
  const gapX = 14;
  const gapY = 18;
  const left = pointer.x + gapX + size.width <= win.width ? pointer.x + gapX : Math.max(0, pointer.x - gapX - size.width);
  const top = pointer.y + gapY + size.height <= win.height ? pointer.y + gapY : Math.max(0, pointer.y - gapY - size.height);
  return { left, top };
}
