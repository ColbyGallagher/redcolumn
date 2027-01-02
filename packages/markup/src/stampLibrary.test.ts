import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STAMPS, type StampDef } from './stamp.ts';
import { MAX_STAMP_IMAGE_BYTES } from './stampImage.ts';
import { MAX_LIBRARY_STAMPS, parseStampLibrary, sanitizeStampDef, serializeStampLibrary } from './stampLibrary.ts';

/** A 1 x 1 PNG. */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const TEXT: StampDef = { id: 'a', name: 'Checked', lines: ['CHECKED', 'By {User} on {Date}'], color: '#1d4ed8', frame: 'rounded' };
const PICTURE: StampDef = {
  id: 'b',
  name: 'Seal',
  lines: ['Received {Date}'],
  color: '#000000',
  frame: 'none',
  art: { image: PNG, aspect: 2, texts: [{ text: 'Received {Date}', x: 0.1, y: 0.6, w: 0.8, h: 0.2, size: 0.15, color: '#b91c1c', bold: true, italic: false, align: 'center' }] },
};
const FIELDS: StampDef = {
  id: 'c',
  name: 'Review',
  lines: ['REVIEW', 'Status: {Status}'],
  color: '#1d4ed8',
  frame: 'box',
  fields: [
    { id: 'action', label: 'Action', kind: 'choice', value: 'Rejected', options: [{ label: 'Approved', color: '#15803d', sets: { status: 'Closed' } }, { label: 'Rejected', color: '#b91c1c' }] },
    { id: 'status', label: 'Status', kind: 'text', value: 'Open', choices: ['Open', 'Closed'], editable: true },
  ],
};

const library = (stamps: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ format: 'redcolumn-stamps', version: 1, stamps, ...extra });

test('stamps written to a library file read back the same', () => {
  const text = serializeStampLibrary([TEXT, PICTURE, FIELDS]);
  assert.deepEqual(JSON.parse(text).format, 'redcolumn-stamps');
  assert.deepEqual(parseStampLibrary(text), { stamps: [TEXT, PICTURE, FIELDS], failed: [] });
});

test('a built-in stamp is written without being built in', () => {
  const submittal = DEFAULT_STAMPS.find((s) => s.id === 'builtin-submittal-review')!;
  const { stamps } = parseStampLibrary(serializeStampLibrary([submittal]));
  const { builtIn: _builtIn, ...expected } = submittal;
  assert.deepEqual(stamps, [expected]);
  assert.equal(stamps[0]!.builtIn, undefined);
});

test('a file that is not a stamp library, or is from a later version, is refused', () => {
  assert.throws(() => parseStampLibrary('not json'), /not a stamp library/);
  assert.throws(() => parseStampLibrary(JSON.stringify({ format: 'shortcuts', version: 1, stamps: [] })), /not a stamp library/);
  assert.throws(() => parseStampLibrary(library([], { version: 2 })), /newer version/);
  assert.throws(() => parseStampLibrary(library([], { version: '1' })), /not a stamp library/);
  assert.throws(() => parseStampLibrary(library(Array.from({ length: MAX_LIBRARY_STAMPS + 1 }, () => TEXT))), /at most/);
});

test('a stamp with a bad colour, frame or too many lines is left out and named', () => {
  const r = parseStampLibrary(
    library([
      { ...TEXT, name: 'Bad colour', color: 'red' },
      { ...TEXT, name: 'Bad frame', frame: 'star' },
      { ...TEXT, name: 'Long', lines: Array.from({ length: 51 }, () => 'x') },
      { ...TEXT, name: 'Not text', lines: [1] },
      { name: 'No colour' },
      42,
      TEXT,
    ]),
  );
  assert.deepEqual(r.stamps, [TEXT]);
  assert.deepEqual(r.failed, ['Bad colour', 'Bad frame', 'Long', 'Not text', 'No colour', 'Stamp 6']);
});

test('a picture that is not a PNG or JPEG data URL, or is too large, is refused', () => {
  const withImage = (image: string) => ({ ...PICTURE, art: { ...PICTURE.art!, image } });
  assert.equal(sanitizeStampDef(withImage('javascript:alert(1)')), null);
  assert.equal(sanitizeStampDef(withImage('data:image/svg+xml;base64,PHN2Zz4=')), null);
  assert.equal(sanitizeStampDef(withImage('https://example.com/seal.png')), null);
  assert.equal(sanitizeStampDef(withImage(`data:image/png;base64,${'A'.repeat(MAX_STAMP_IMAGE_BYTES)}`)), null);
  // The same picture within the limit is kept.
  assert.deepEqual(sanitizeStampDef(withImage(PNG)), PICTURE);
});

test('anything that is not part of a stamp is dropped, and so are boxes setting fields it does not have', () => {
  const raw = {
    ...FIELDS,
    builtIn: true,
    onload: 'alert(1)',
    fields: [
      { ...FIELDS.fields![0]!, script: 'x', options: [{ label: 'Approved', color: '#15803D', sets: { status: 'Closed', missing: 'x', action: 'Rejected' } }, { label: 'Rejected', sets: { missing: 'x' } }] },
      FIELDS.fields![1]!,
    ],
  };
  const s = sanitizeStampDef(raw)!;
  assert.deepEqual(s, {
    ...FIELDS,
    fields: [
      // The colour is kept, in lower case; `sets` keeps only the other field the stamp has.
      { id: 'action', label: 'Action', kind: 'choice', value: 'Rejected', options: [{ label: 'Approved', color: '#15803d', sets: { status: 'Closed' } }, { label: 'Rejected' }] },
      FIELDS.fields![1]!,
    ],
  });
});

test('a stamp whose fields have the same id, or an unknown kind, is refused', () => {
  assert.equal(sanitizeStampDef({ ...FIELDS, fields: [FIELDS.fields![1]!, FIELDS.fields![1]!] }), null);
  assert.equal(sanitizeStampDef({ ...FIELDS, fields: [{ id: 'x', label: 'X', kind: 'script' }] }), null);
  assert.equal(sanitizeStampDef({ ...FIELDS, fields: [{ id: 'x', label: 'X', kind: 'choice' }] }), null);
});

test('a stamp keeps its numbering through a library file; unusable numbering is refused', () => {
  const numbered: StampDef = { ...TEXT, lines: ['{Number}'], sequence: { start: 0, increment: 5, prefix: 'SI-', suffix: '/A', digits: 4 } };
  assert.deepEqual(parseStampLibrary(serializeStampLibrary([numbered])).stamps, [numbered]);
  for (const sequence of [{ start: -1, increment: 1 }, { start: 1, increment: 0 }, { start: 1.5, increment: 1 }, { start: 1, increment: 1, prefix: 'x'.repeat(41) }, { start: 1, increment: 1, digits: 99 }, 'SI-']) {
    assert.equal(sanitizeStampDef({ ...TEXT, sequence }), null);
  }
});
