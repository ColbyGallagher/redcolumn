import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clampFlyoutPosition, computeCollapsedGroups, type GroupMetric } from './ribbonCollapse.ts';

describe('computeCollapsedGroups', () => {
  const groups: GroupMetric[] = [
    { id: 'Transform', expandedWidth: 320, collapsedWidth: 72 },
    { id: 'Edit Geometry', expandedWidth: 240, collapsedWidth: 72 },
    { id: 'Convert', expandedWidth: 180, collapsedWidth: 72 },
    { id: 'Arrange', expandedWidth: 70, collapsedWidth: 72 }, // already compact
    { id: 'Align', expandedWidth: 140, collapsedWidth: 72 },
    { id: 'Remove', expandedWidth: 130, collapsedWidth: 72 },
  ];
  // Total expanded = 320 + 240 + 180 + 70 + 140 + 130 = 1080

  it('collapses nothing when all groups fit', () => {
    assert.deepEqual([...computeCollapsedGroups(groups, 1080)], []);
    assert.deepEqual([...computeCollapsedGroups(groups, 1440)], []);
  });

  it('collapses groups from right to left until they fit', () => {
    // Collapsing Remove saves 58px -> 1022
    assert.deepEqual([...computeCollapsedGroups(groups, 1030)], ['Remove']);
    // Collapsing Remove (58) + Align (68) saves 126px -> 954
    assert.deepEqual([...computeCollapsedGroups(groups, 960)], ['Remove', 'Align']);
  });

  it('skips groups that are already as narrow as their collapsed button', () => {
    // Need to save > 126px: Remove (58) + Align (68) = 126 -> still 954 > 900.
    // Arrange has expandedWidth 70 <= collapsedWidth 72, so it is skipped and Convert (108) collapses -> 846.
    const collapsed = computeCollapsedGroups(groups, 900);
    assert.equal(collapsed.has('Arrange'), false);
    assert.deepEqual([...collapsed], ['Remove', 'Align', 'Convert']);
  });

  it('collapses all eligible groups on very narrow viewports', () => {
    const collapsed = computeCollapsedGroups(groups, 400);
    assert.deepEqual([...collapsed], ['Remove', 'Align', 'Convert', 'Edit Geometry', 'Transform']);
  });

  it('respects collapsible: false so primary groups stay expanded while neighbours collapse', () => {
    const formatGroups: GroupMetric[] = [
      { id: 'Markup', expandedWidth: 330, collapsedWidth: 72 },
      { id: 'Units & Scale', expandedWidth: 330, collapsedWidth: 72 },
      { id: 'Properties', expandedWidth: 800, collapsedWidth: 72, collapsible: false },
    ];
    // Total = 1460; at 1400px Units & Scale collapses (saves 258 -> 1202), Properties stays expanded.
    assert.deepEqual([...computeCollapsedGroups(formatGroups, 1400)], ['Units & Scale']);
  });

  it('handles empty groups and non-positive widths safely', () => {
    assert.equal(computeCollapsedGroups([], 1000).size, 0);
    assert.equal(computeCollapsedGroups(groups, 0).size, 0);
    assert.equal(computeCollapsedGroups(groups, -50).size, 0);
  });
});

describe('clampFlyoutPosition', () => {
  it('places the flyout directly under the anchor when it fits', () => {
    assert.deepEqual(clampFlyoutPosition({ left: 200, bottom: 130 }, 240, 1440), { left: 200, top: 132 });
  });

  it('clamps to the right viewport edge when anchor is near the right side', () => {
    assert.deepEqual(clampFlyoutPosition({ left: 1300, bottom: 130 }, 240, 1440), { left: 1192, top: 132 });
  });

  it('clamps to the left margin when flyout is wider than viewport', () => {
    assert.deepEqual(clampFlyoutPosition({ left: 100, bottom: 130 }, 600, 500), { left: 8, top: 132 });
  });
});
