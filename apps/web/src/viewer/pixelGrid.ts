import type { Affine } from './affine';

/**
 * Keeping rendered pages on the screen's pixel grid. A page image drawn at its own size, at a whole
 * device pixel, is copied pixel for pixel; drawn half a pixel off, or a pixel larger, every pixel is
 * blended with its neighbours and thin lines turn grey (issue 538).
 */

/** Device pixels the canvas backing store should have. */
export interface DeviceSize {
  width: number;
  height: number;
}

/**
 * The canvas backing size, in device pixels, for a canvas `css` CSS px across at `dpr`.
 *
 * `device` is what the browser reports it actually covers (ResizeObserver's device-pixel-content-box).
 * That is exact, where rounding the CSS size times `dpr` can be a pixel off at 125 % or 150 % display
 * scaling, and a pixel off makes the browser stretch the whole canvas to fit. It is used only when it
 * agrees with the CSS size to within a pixel or so, as some browsers (and emulated scaling) report
 * something else.
 */
export function backingSize(css: { width: number; height: number }, dpr: number, device?: DeviceSize | null): DeviceSize {
  const width = Math.round(css.width * dpr);
  const height = Math.round(css.height * dpr);
  if (device && Math.abs(device.width - css.width * dpr) <= 1.5 && Math.abs(device.height - css.height * dpr) <= 1.5) {
    return { width: device.width, height: device.height };
  }
  return { width, height };
}

/**
 * The CSS px to add to a page's offset so that its origin, `origin` CSS px from the canvas corner,
 * lands on a whole device pixel. Never more than half a device pixel.
 */
export function snapOffset(origin: number, dpr: number): number {
  return (Math.round(origin * dpr) - origin * dpr) / dpr;
}

/**
 * Whether a page placed by `m` keeps its edges along the screen axes: unturned or a quarter turn. A page
 * stitched at an angle does not, and its tiles need overlapping to hide the seams between them.
 */
export function axisAligned(m: Affine, eps = 1e-9): boolean {
  return (Math.abs(m[1]) < eps && Math.abs(m[2]) < eps) || (Math.abs(m[0]) < eps && Math.abs(m[3]) < eps);
}
