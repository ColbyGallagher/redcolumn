/**
 * The pan that brings a rectangle into view with the least movement: none when it is already
 * fully visible, otherwise just enough to show it (centred along an axis where it cannot fit).
 * Screen position of a world coordinate is `world * zoom + pan`.
 */
export function revealPan(
  pan: { x: number; y: number },
  zoom: number,
  size: { w: number; h: number },
  world: { minX: number; minY: number; maxX: number; maxY: number },
  margin = 24,
): { x: number; y: number } {
  const axis = (p: number, min: number, max: number, extent: number): number => {
    const lo = min * zoom + p;
    const hi = max * zoom + p;
    if (hi - lo + 2 * margin > extent) return extent / 2 - ((min + max) / 2) * zoom;
    if (lo < margin) return p + (margin - lo);
    if (hi > extent - margin) return p - (hi - (extent - margin));
    return p;
  };
  return { x: axis(pan.x, world.minX, world.maxX, size.w), y: axis(pan.y, world.minY, world.maxY, size.h) };
}
