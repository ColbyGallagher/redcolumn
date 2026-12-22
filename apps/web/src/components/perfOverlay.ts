/**
 * Whether the development build shows its tile-timing overlay over the drawing. It hides the bottom
 * of the page (and ends up in screen recordings), so it is off unless asked for: `?perf=1` in the
 * address, or `rc.perf` set to `1` in local storage to keep it on.
 */
export function perfOverlayWanted(search: string, stored: string | null): boolean {
  const flag = new URLSearchParams(search).get('perf');
  if (flag !== null) return flag === '1' || flag === 'true' || flag === '';
  return stored === '1';
}

/** perfOverlayWanted for this page. */
export function perfOverlayOn(): boolean {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem('rc.perf');
  } catch {}
  return perfOverlayWanted(typeof location === 'undefined' ? '' : location.search, stored);
}
