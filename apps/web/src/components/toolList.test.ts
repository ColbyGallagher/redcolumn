import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { distinctTools } from './toolList.ts';

test('a tool in both toolbars is listed once, at its first place', () => {
  const markup = [{ tool: 'select' }, { tool: 'pickLine' }, { tool: 'line' }];
  const measure = [{ tool: 'calibrate' }, { tool: 'pickLine' }, { tool: 'area' }];
  assert.deepEqual(distinctTools([...markup, ...measure]).map((e) => e.tool), ['select', 'pickLine', 'line', 'calibrate', 'area']);
});

test('the real markup and measure toolbars share Pick Line, and the Tool Library and Profiles list ALL_TOOLS', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const toolbar = read('./ToolBar.tsx');
  const at = (marker: string) => toolbar.indexOf(marker);
  const markup = toolbar.slice(at('export const MARKUP_GROUPS'), at('export const MEASURE_GROUPS'));
  const measure = toolbar.slice(at('export const MEASURE_GROUPS'), at('export const MARKUP_TOOLS'));
  assert.match(markup, /tool: 'pickLine'/);
  assert.match(measure, /tool: 'pickLine'/);
  assert.match(toolbar, /export const ALL_TOOLS: ToolEntry\[\] = distinctTools\(/);
  for (const file of ['./ToolChest.tsx', './ProfilesDialog.tsx']) {
    const src = read(file);
    assert.match(src, /\bALL_TOOLS\b/, file);
    assert.doesNotMatch(src, /\.\.\.MARKUP_TOOLS,\s*\.\.\.MEASURE_TOOLS/, `${file} must not list both toolbars`);
  }
});
