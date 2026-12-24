import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STYLES, type Markup } from '@nb/markup';
import { markupsFromJson, withCheckedPhotos } from './readMarkupJson.ts';
import { parseTradePack } from '../library/pack.ts';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const good = { id: 'p1', data: PNG, name: 'p1.png', width: 1, height: 1, author: 'T', addedAt: 5 };
const bad = { ...good, id: 'svg', data: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' };
const m = (over: Record<string, unknown> = {}): Markup => ({ id: 'c1', type: 'cloud', pageIndex: 0, points: [[1, 2], [3, 4]], style: { ...DEFAULT_STYLES.cloud }, status: 'none', author: 'T', createdAt: 1, modifiedAt: 1, ...over }) as Markup;

test('a markup read from JSON keeps its usable photos and drops the rest', () => {
  assert.deepEqual(withCheckedPhotos(m({ photos: [good, bad, 'x'] })).photos, [good]);
  // None usable: the key is gone, not empty.
  assert.equal('photos' in withCheckedPhotos(m({ photos: [bad] })), false);
  // No photos: untouched.
  assert.equal('photos' in withCheckedPhotos(m()), false);
});

test('recovered markups (JSON from a flattened PDF) are checked as they are read', () => {
  const got = markupsFromJson(JSON.stringify([m({ photos: [good, bad] }), m({ id: 'c2', photos: [bad] })]));
  assert.deepEqual(got.map((x) => x.id), ['c1', 'c2']);
  assert.deepEqual(got[0]!.photos, [good]);
  assert.equal('photos' in got[1]!, false);
  assert.throws(() => markupsFromJson('{}'), /list/);
});

test('markups in a tool pack are checked as they are read', () => {
  const pack = { format: 'redcolumn.trade-pack', version: 1, name: 'P', toolSets: [{ name: 'S', items: [{ type: 'cloud', label: 'T', markups: [m({ photos: [good, bad] })] }] }] };
  const tool = parseTradePack(JSON.stringify(pack)).toolSets[0]?.items[0];
  assert.deepEqual(tool?.markups?.[0]?.photos, [good]);
});
