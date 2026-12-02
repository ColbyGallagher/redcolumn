/**
 * Microsoft Office-style responsive ribbon group collapse.
 *
 * When a tab's groups exceed the available ribbon width, groups collapse from right to left into
 * single dropdown buttons until everything fits without horizontal scrolling. A group that is
 * already as narrow as its collapsed button is left expanded (collapsing it would save no space).
 */

export interface GroupMetric {
  id: string;
  /** Natural width (px) of the group when fully expanded. */
  expandedWidth: number;
  /** Width (px) of the group when collapsed into a single dropdown button. */
  collapsedWidth: number;
  /** Set false to keep a primary group (such as Markup Format › Properties) expanded while neighbours collapse. */
  collapsible?: boolean;
}

/** Fallback width (px) of a collapsed group button before it has been measured. */
export const DEFAULT_COLLAPSED_GROUP_WIDTH = 72;

/** Minimum width reduction (px) required before collapsing a group is worthwhile. */
const MIN_SAVING_PX = 4;

/**
 * Returns the set of group ids that should collapse so all groups fit within `availableWidth`.
 */
export function computeCollapsedGroups(groups: readonly GroupMetric[], availableWidth: number): Set<string> {
  const collapsed = new Set<string>();
  if (!groups.length || !Number.isFinite(availableWidth) || availableWidth <= 0) return collapsed;

  let total = 0;
  for (const g of groups) total += Math.max(0, g.expandedWidth);
  if (total <= availableWidth) return collapsed;

  for (let i = groups.length - 1; i >= 0 && total > availableWidth; i--) {
    const g = groups[i]!;
    if (g.collapsible === false) continue;
    const saving = g.expandedWidth - g.collapsedWidth;
    if (saving < MIN_SAVING_PX) continue;
    collapsed.add(g.id);
    total -= saving;
  }

  return collapsed;
}

/**
 * Positions a collapsed group's flyout below its button while keeping it inside the viewport.
 */
export function clampFlyoutPosition(
  anchor: { left: number; bottom: number },
  flyoutWidth: number,
  viewportWidth: number,
  margin = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewportWidth - flyoutWidth - margin);
  const left = Math.max(margin, Math.min(anchor.left, maxLeft));
  return { left: Math.round(left), top: Math.round(anchor.bottom + 2) };
}
