import type { PickLineType } from './MarkupTools';

/** Where Pick Line was started: from the Markup tab (simple markups) or the Measure and Takeoff tabs (measurements). */
export type PickOrigin = 'markup' | 'measure';

/** Which kind of markup a ribbon tab's tools start. */
export function pickOriginOfTab(tab: string): PickOrigin {
  return tab === 'measure' || tab === 'takeoff' ? 'measure' : 'markup';
}

/** The "Create as" type for a Pick Line start: line and polyline become length and polylength on a measuring tab, and back on the Markup tab. Other types are kept. */
export function pickAsForOrigin(origin: PickOrigin, current: PickLineType): PickLineType {
  if (origin === 'measure') return current === 'line' ? 'length' : current === 'polyline' ? 'polylength' : current;
  return current === 'length' ? 'line' : current === 'polylength' ? 'polyline' : current;
}
