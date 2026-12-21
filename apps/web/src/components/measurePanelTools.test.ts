import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PANEL_MEASURE_TOOLS, panelToolIcon } from './measurePanelTools.ts';

// The ribbon draws a measure tool's icon from its entry in ToolBar's MEASURE_GROUPS. The Measurements
// panel must take the very same icon, so the two cannot drift apart.
test('the panel takes each tool icon from the ribbon table, unchanged', () => {
  const icons = new Map<string, unknown>(PANEL_MEASURE_TOOLS.map((t, i) => [t, { glyph: `ribbon-${i}` }]));
  for (const t of PANEL_MEASURE_TOOLS) assert.equal(panelToolIcon(t, icons), icons.get(t));
});

test('a tool the ribbon has no icon for is an error, not a blank button', () => {
  assert.throws(() => panelToolIcon('length', new Map()), /length/);
});

test('every tool in the panel is a measure tool in the ribbon table', () => {
  const source = readFileSync(new URL('./ToolBar.tsx', import.meta.url), 'utf8');
  const table = source.slice(source.indexOf('export const MEASURE_GROUPS'), source.indexOf('export const MARKUP_TOOLS'));
  const ribbon = new Set([...table.matchAll(/tool: '(\w+)'/g)].map((m) => m[1]));
  for (const t of PANEL_MEASURE_TOOLS) assert.ok(ribbon.has(t), `${t} is not in MEASURE_GROUPS`);
});

test('the panel draws no icons of its own for these tools', () => {
  const source = readFileSync(new URL('./MeasurementsPanel.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /function (Length|Area|Perimeter|Diameter|Angle|Radius|Volume|Count|Fill)Icon\b/);
});
