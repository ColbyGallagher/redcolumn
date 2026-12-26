import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildFontList,
  buildFontPickerLayout,
  FONT_GROUP_ROW_HEIGHT,
  FONT_OPTION_ROW_HEIGHT,
  scrollOffsetForOption,
  visibleFontRows,
} from './fontList.ts';

const labels = (l: ReturnType<typeof buildFontList>) => l.map((e) => `${e.group}:${e.label}`);

test('lists the standard fonts, then recent, then installed', () => {
  const list = buildFontList({ recent: ['Segoe UI'], installed: ['Arial', 'Arial Narrow', 'Calibri', 'Segoe UI'] });
  assert.deepEqual(labels(list), ['standard:Helvetica / Arial', 'standard:Arial Narrow', 'standard:Times New Roman', 'standard:Courier New', 'recent:Segoe UI', 'installed:Arial', 'installed:Calibri']);
});

test('shows a font once, in its earliest group, ignoring case', () => {
  const list = buildFontList({ recent: ['calibri'], installed: ['Calibri', 'Cambria'], current: 'CALIBRI' });
  const calibri = list.filter((e) => e.label.toLowerCase() === 'calibri');
  assert.equal(calibri.length, 1);
  assert.equal(calibri[0]!.group, 'recent');
});

test("keeps the document's own font in view even when it is not installed", () => {
  const list = buildFontList({ installed: ['Arial'], current: 'Gill Sans MT', missing: (f) => f === 'Gill Sans MT' });
  const own = list.find((e) => e.value === 'Gill Sans MT');
  assert.equal(own?.group, 'recent');
  assert.equal(own?.missing, true);
});

test('does not repeat a keyword as a named font', () => {
  assert.deepEqual(buildFontList({ recent: ['sans', 'serif'], installed: ['mono'] }).filter((e) => e.group !== 'standard'), []);
});

test('filters every group by part of the name, any case', () => {
  const list = buildFontList({ recent: ['Segoe Script'], installed: ['Segoe UI', 'Calibri'], filter: ' SEGOE ' });
  assert.deepEqual(labels(list), ['recent:Segoe Script', 'installed:Segoe UI']);
  assert.deepEqual(labels(buildFontList({ filter: 'courier' })), ['standard:Courier New']);
  assert.deepEqual(buildFontList({ installed: ['Arial'], filter: 'zzz' }), []);
});

test('gives each row its own face', () => {
  const row = buildFontList({ installed: ['Segoe UI'] }).find((e) => e.value === 'Segoe UI')!;
  assert.ok(row.css.startsWith('"Segoe UI"'));
});

test('starred fonts appear first and are not repeated in later groups', () => {
  const list = buildFontList({ starred: ['Calibri', 'mono'], recent: ['Calibri'], installed: ['Arial', 'Calibri'] });
  assert.deepEqual(labels(list), [
    'starred:Calibri',
    'starred:Courier New',
    'standard:Helvetica / Arial',
    'standard:Arial Narrow',
    'standard:Times New Roman',
    'installed:Arial',
  ]);
  assert.equal(list[0]!.starred, true);
  assert.equal(list[1]!.starred, true);
  assert.equal(list[2]!.starred, undefined);
  assert.deepEqual(labels(buildFontList({ starred: ['Calibri', 'mono'], filter: 'cal' })), ['starred:Calibri']);
});

test('buildFontPickerLayout positions group headers and options with exact offsets', () => {
  const entries = buildFontList({ installed: ['Arial', 'Calibri'] });
  const layout = buildFontPickerLayout(entries);
  assert.equal(layout.rows.length, 8);
  assert.deepEqual(layout.optionRowIndex, [1, 2, 3, 4, 6, 7]);
  assert.equal(layout.rows[0]!.kind, 'group');
  assert.equal(layout.rows[0]!.top, 0);
  assert.equal(layout.rows[1]!.top, FONT_GROUP_ROW_HEIGHT);
  const secondGroupTop = FONT_GROUP_ROW_HEIGHT + 4 * FONT_OPTION_ROW_HEIGHT;
  assert.equal(layout.rows[5]!.kind, 'group');
  assert.equal(layout.rows[5]!.top, secondGroupTop);
  assert.equal(layout.totalHeight, 2 * FONT_GROUP_ROW_HEIGHT + 6 * FONT_OPTION_ROW_HEIGHT);
});

test('visibleFontRows returns only the visible slice and preserves total scroll height', () => {
  const installed = Array.from({ length: 1000 }, (_, i) => `Font ${String(i).padStart(4, '0')}`);
  const entries = buildFontList({ installed });
  const layout = buildFontPickerLayout(entries);
  assert.equal(layout.totalHeight, 2 * FONT_GROUP_ROW_HEIGHT + 1004 * FONT_OPTION_ROW_HEIGHT);

  const atTop = visibleFontRows(layout, 0, 280, 4);
  assert.equal(atTop.start, 0);
  assert.equal(atTop.end, 15);
  assert.equal(atTop.topPad, 0);
  const renderedHeightTop = layout.rows.slice(atTop.start, atTop.end).reduce((sum, r) => sum + r.height, 0);
  assert.equal(atTop.topPad + renderedHeightTop + atTop.bottomPad, layout.totalHeight);

  const inMiddle = visibleFontRows(layout, 14_000, 280, 4);
  assert.ok(inMiddle.start > 400);
  assert.ok(inMiddle.end - inMiddle.start < 25);
  const renderedHeightMid = layout.rows.slice(inMiddle.start, inMiddle.end).reduce((sum, r) => sum + r.height, 0);
  assert.equal(inMiddle.topPad + renderedHeightMid + inMiddle.bottomPad, layout.totalHeight);

  // Empty list produces an empty window.
  assert.deepEqual(visibleFontRows(buildFontPickerLayout([]), 0, 280, 4), { start: 0, end: 0, topPad: 0, bottomPad: 0 });
});

test('scrollOffsetForOption brings off-screen options into view and reveals group headers when scrolling up', () => {
  const installed = Array.from({ length: 1000 }, (_, i) => `Font ${String(i).padStart(4, '0')}`);
  const entries = buildFontList({ installed });
  const layout = buildFontPickerLayout(entries);

  // Jumping to the last option (End key) from the top.
  assert.equal(scrollOffsetForOption(layout, entries.length - 1, 0, 280), layout.totalHeight - 280);
  // Jumping back to the first option (Home key) reveals the first group header at 0.
  assert.equal(scrollOffsetForOption(layout, 0, 500, 280), 0);
  // Already visible option does not scroll.
  assert.equal(scrollOffsetForOption(layout, 1, 0, 280), 0);
  // Scrolling up to the first option of the Installed group reveals the Installed group header.
  const installedGroupTop = FONT_GROUP_ROW_HEIGHT + 4 * FONT_OPTION_ROW_HEIGHT;
  assert.equal(scrollOffsetForOption(layout, 4, 300, 280), installedGroupTop);
});
