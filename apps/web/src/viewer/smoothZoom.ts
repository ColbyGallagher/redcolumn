/** Easing for the mouse wheel's smooth zoom (Preferences › Navigation). */

/** Time constant: about 63% of the way there after this long, 95% after three times as long. */
export const ZOOM_EASE_MS = 60;

/**
 * The zoom `dt` ms on, on the way from `zoom` to `target`. It eases in ratios, not differences, so
 * zooming in and out feel the same, and the result does not depend on the frame rate.
 */
export function easeZoom(zoom: number, target: number, dt: number): number {
  const left = Math.log(target / zoom) * Math.exp(-dt / ZOOM_EASE_MS);
  // Within a tenth of a percent nothing on screen moves enough to see: land on the target.
  return Math.abs(left) < 0.001 ? target : target * Math.exp(-left);
}
