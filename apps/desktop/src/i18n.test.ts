import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadStrings, saveStrings, setStrings, t } from './i18n.ts';
import { makeTempDir, removeTempDir } from './safe.ts';

test('the page’s translations replace the English; anything missing stays English', () => {
  assert.equal(t('Open'), 'Open');
  assert.equal(setStrings({ Open: 'Öffnen' }), true);
  assert.equal(t('Open'), 'Öffnen');
  assert.equal(t('Save'), 'Save');
});

test('anything that is not a short string table is refused and leaves the last one', () => {
  setStrings({ Open: 'Öffnen' });
  for (const bad of [null, 'Open', ['Open'], { Open: 1 }, { Open: 'x'.repeat(3000) }, Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`k${i}`, 'v']))]) {
    assert.equal(setStrings(bad), false);
  }
  assert.equal(t('Open'), 'Öffnen');
});

test('an empty translation or an object that is not a plain table leaves the text as it was', () => {
  setStrings({ Open: 'Öffnen' });
  assert.equal(setStrings(new Map([['Open', 'x']])), false);
  assert.equal(t('Open'), 'Öffnen');
  setStrings({ Open: '' });
  assert.equal(t('Open'), 'Open');
});

test('the last table is kept for a start with no window, and a damaged file leaves English', async () => {
  const dir = makeTempDir('rc-strings-');
  try {
    const file = path.join(dir, 'ui-strings.json');
    setStrings({});
    await loadStrings(file);
    assert.equal(t('Quit'), 'Quit');
    await saveStrings(file, { Quit: 'Beenden' });
    await saveStrings(file, { Quit: 7 });
    setStrings({});
    await loadStrings(file);
    assert.equal(t('Quit'), 'Beenden');
    setStrings({});
    await writeFile(file, 'not json');
    await loadStrings(file);
    assert.equal(t('Quit'), 'Quit');
  } finally {
    removeTempDir(dir);
  }
});
