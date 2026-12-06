/** Resolution assumed for pictures that do not record one (a screen's CSS pixel). */
export const DEFAULT_DPI = 96;

/** The resolution to use for a picture: the recorded one unless it is missing or implausibly low. */
export function usableDpi(dpi: [number, number] | null): [number, number] {
  return dpi && dpi[0] >= 10 && dpi[1] >= 10 ? dpi : [DEFAULT_DPI, DEFAULT_DPI];
}

/** Page size in points for a picture of `w` × `h` pixels at its recorded (or assumed) resolution. */
export function imagePageSize(w: number, h: number, dpi: [number, number] | null): { width: number; height: number } {
  const [dx, dy] = usableDpi(dpi);
  return { width: (w / dx) * 72, height: (h / dy) * 72 };
}
