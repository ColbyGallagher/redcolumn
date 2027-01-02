/** The outline of a text box or callout that is not a rectangle (Revu: Circle, Triangle, Hexagon). */
import { contentBox, type BoxShape, type Markup, type Point, type Rect } from './model.ts';
import type { CalloutSide } from './callout';

export const BOX_SHAPES: readonly BoxShape[] = ['ellipse', 'triangle', 'hexagon'];

/** The value as a shape; undefined (a rectangle) for anything else, as a hand-edited file may hold. */
export const asBoxShape = (v: unknown): BoxShape | undefined => BOX_SHAPES.find((s) => s === v);

/** Whether a markup of this type can take a shape. */
export const takesBoxShape = (type: Markup['type']): boolean => type === 'text' || type === 'callout';

export function boxShapeOf(m: Pick<Markup, 'type'> & { style?: Markup['style'] }): BoxShape | undefined {
  return takesBoxShape(m.type) ? asBoxShape(m.style?.boxShape) : undefined;
}

/** A hexagon's pointed left and right ends each take this share of the width. */
const HEXAGON_POINT = 0.25;

/** A triangle (apex top middle) or hexagon (pointed left and right) filling `b`, clockwise on the page. */
export function shapeVertices(shape: 'triangle' | 'hexagon', b: Rect): Point[] {
  const [right, bottom, cx, cy] = [b.x + b.w, b.y + b.h, b.x + b.w / 2, b.y + b.h / 2];
  if (shape === 'triangle') return [[cx, b.y], [right, bottom], [b.x, bottom]];
  const q = b.w * HEXAGON_POINT;
  return [[b.x, cy], [b.x + q, b.y], [right - q, b.y], [right, cy], [right - q, bottom], [b.x + q, bottom]];
}

/** The rectangle inside each shape that its text is laid out in, as shares of the box: left, top, width, height. */
const INNER: Record<BoxShape, [number, number, number, number]> = {
  // The largest rectangle in an ellipse.
  ellipse: [(1 - Math.SQRT1_2) / 2, (1 - Math.SQRT1_2) / 2, Math.SQRT1_2, Math.SQRT1_2],
  // The largest rectangle standing on a triangle's base.
  triangle: [0.25, 0.5, 0.5, 0.5],
  // A tenth of the height in from top and bottom, where the slanted sides are a fifth of the width in.
  hexagon: [0.2, 0.1, 0.6, 0.8],
};

/** Where a text box's or callout's text goes: its box, or the rectangle inside its shape. */
export function textArea(m: Parameters<typeof contentBox>[0] & { style?: Markup['style'] }): Rect {
  const b = contentBox(m);
  const shape = boxShapeOf(m);
  if (!shape) return b;
  const [x, y, w, h] = INNER[shape];
  return { x: b.x + b.w * x, y: b.y + b.h * y, w: b.w * w, h: b.h * h };
}

/** The size of the box whose text area is `w` × `h`. */
export function boxForTextArea(m: Pick<Markup, 'type' | 'style'>, w: number, h: number): { w: number; h: number } {
  const shape = boxShapeOf(m);
  return shape ? { w: w / INNER[shape][2], h: h / INNER[shape][3] } : { w, h };
}

/**
 * Where a leader running straight at `side` of `box` meets the shape's outline: `at` is the point
 * where it would meet the box; it keeps its height (left, right) or its place across (top, bottom).
 */
export function outlinePoint(shape: BoxShape | undefined, box: Rect, side: CalloutSide, at: Point): Point {
  if (!shape || box.w <= 0 || box.h <= 0) return at;
  const [rx, ry] = [box.w / 2, box.h / 2];
  const [cx, cy] = [box.x + rx, box.y + ry];
  const [x, y] = at;
  if (side === 'left' || side === 'right') {
    // Half the shape's width at this height.
    const dy = Math.min(Math.abs(y - cy), ry);
    const half =
      shape === 'ellipse' ? rx * Math.sqrt(1 - (dy / ry) ** 2)
        : shape === 'triangle' ? rx * Math.max(0, Math.min(1, (y - box.y) / box.h))
          : rx - box.w * HEXAGON_POINT * (dy / ry);
    return [side === 'left' ? cx - half : cx + half, y];
  }
  const dx = Math.min(Math.abs(x - cx), rx);
  if (shape === 'triangle') return [x, side === 'top' ? box.y + box.h * (dx / rx) : box.y + box.h];
  // Half the shape's height this far across.
  const half = shape === 'ellipse' ? ry * Math.sqrt(1 - (dx / rx) ** 2) : ry * Math.min(1, (rx - dx) / (box.w * HEXAGON_POINT));
  return [x, side === 'top' ? cy - half : cy + half];
}
