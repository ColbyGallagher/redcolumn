import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDict, PDFDocument, PDFHexString, PDFName } from 'pdf-lib';
import { DEFAULT_STAMPS, type StampDef } from './stamp.ts';
import { artStamp, embeddedStampDef, parseStampPdf, textStamp } from './stampPdf.ts';
import { stampToPdf } from './stampPdfWrite.ts';
import { assertValidPdf } from '../test/qpdf.ts';

/** A 1 x 1 PNG. */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const PLAIN: StampDef = { id: 'plain', name: 'Approved', lines: ['APPROVED', 'By {User} on {Date}'], color: '#15803d', frame: 'none' };

/** Wording with a field in it, a field listed under it, and a list of boxes named in the wording. */
const CHECKED: StampDef = {
  id: 'checked',
  name: 'Checked',
  lines: ['CHECKED', 'Status: {Status}', 'Action {Action}'],
  color: '#1d4ed8',
  frame: 'rounded',
  fields: [
    { id: 'status', label: 'Status', kind: 'text', value: 'Open', choices: ['Open', 'Closed'], editable: true },
    { id: 'checker', label: 'Checked by', kind: 'text', value: '{User}' },
    { id: 'action', label: 'Action', kind: 'choice', value: 'Rejected', options: [{ label: 'Approved', color: '#15803d', sets: { status: 'Closed' } }, { label: 'Rejected', color: '#b91c1c' }] },
  ],
};

const SEAL: StampDef = {
  id: 'seal',
  name: 'Seal',
  lines: ['Received {Date}', 'Ref {Ref}'],
  color: '#000000',
  frame: 'none',
  art: {
    image: PNG,
    aspect: 2,
    texts: [
      { text: 'Received {Date}', x: 0.1, y: 0.2, w: 0.8, h: 0.25, size: 0.2, color: '#b91c1c', bold: true, italic: false, align: 'center' },
      { text: '{Ref}', x: 0.1, y: 0.6, w: 0.5, h: 0.2, size: 0.15, color: '#1d4ed8', bold: false, italic: true, align: 'left' },
    ],
  },
  fields: [{ id: 'ref', label: 'Ref', kind: 'text', value: '' }],
};

/** The PDF without the definition RedColumn put in it: what another program's copy would read as. */
async function withoutPieceInfo(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  doc.getPage(0).node.delete(PDFName.of('PieceInfo'));
  return doc.save();
}

const near = (a: number, b: number, label: string) => assert.ok(Math.abs(a - b) < 0.002, `${label}: ${a} is not ${b}`);

test('a stamp written to a PDF reads back exactly from the definition kept in it', async () => {
  for (const def of [PLAIN, CHECKED, SEAL]) {
    const bytes = await stampToPdf(def);
    assertValidPdf(bytes, `stamp ${def.name}`);
    assert.deepEqual(await embeddedStampDef(bytes), def);
  }
  // A built-in stamp is written as one of the person's own.
  const submittal = DEFAULT_STAMPS.find((s) => s.id === 'builtin-submittal-review')!;
  const { builtIn: _builtIn, ...expected } = submittal;
  assert.deepEqual(await embeddedStampDef(await stampToPdf(submittal)), expected);
});

test('a PDF without a definition, or with one packed, gives none', async () => {
  assert.equal(await embeddedStampDef(await withoutPieceInfo(await stampToPdf(PLAIN))), null);
  const doc = await PDFDocument.load(await stampToPdf(PLAIN));
  const piece = doc.getPage(0).node.lookup(PDFName.of('PieceInfo'), PDFDict).lookup(PDFName.of('RedColumn'), PDFDict);
  piece.set(PDFName.of('Private'), doc.context.register(doc.context.flateStream(JSON.stringify(PLAIN))));
  assert.equal(await embeddedStampDef(await doc.save()), null);
  assert.equal(await embeddedStampDef(new Uint8Array([1, 2, 3])), null);
});

test('a text stamp reads back as Revu stamps do: its lines with Revu fields, colour and title', async () => {
  const bytes = await withoutPieceInfo(await stampToPdf(PLAIN));
  const p = await parseStampPdf(bytes, 'fallback');
  assert.equal(p.name, 'Approved');
  // No frame and no fields: nothing but text.
  assert.equal(p.hasArtwork, false);
  assert.deepEqual(p.fields, []);
  // The page is one inch high, its width the stamp's own.
  assert.equal(p.height, 72);
  assert.deepEqual(textStamp(p, 'x'), { id: 'x', name: 'Approved', lines: ['APPROVED', 'By {User} on {Date}'], color: '#15803d', frame: 'none' });
  // {User} and {Date} are written as Revu's &[User] and &[Date].
  const doc = await PDFDocument.load(bytes);
  const annots = doc.getPage(0).node.Annots()!.asArray().map((r) => doc.context.lookup(r, PDFDict));
  assert.deepEqual(
    annots.map((a) => a.lookup(PDFName.of('Contents'), PDFHexString).decodeText()),
    ['APPROVED', 'By &[User] on &[Date]'],
  );
});

test('a stamp with fields reads back with form fields: a text field, a list you can type in, and a list of boxes', async () => {
  const p = await parseStampPdf(await withoutPieceInfo(await stampToPdf(CHECKED)));
  // Its frame is drawn on the page.
  assert.equal(p.hasArtwork, true);
  const s = textStamp(p, 'x');
  // The listed field comes back named in the wording, as "Label: {Label}".
  assert.deepEqual(s.lines, ['CHECKED', 'Status: {Status}', 'Action {Action}', 'Checked by: {Checked by}']);
  // The headline's colour: the stamp's own, or that of the box it starts with ticked (Rejected).
  assert.equal(s.color, '#b91c1c');
  assert.deepEqual(s.fields, [
    { id: 'status', label: 'Status', kind: 'text', value: 'Open', choices: ['Open', 'Closed'], editable: true },
    // Revu stamps have no tick boxes: a list of boxes is a list to pick from.
    { id: 'action', label: 'Action', kind: 'text', value: 'Rejected', choices: ['Approved', 'Rejected'] },
    { id: 'checker', label: 'Checked by', kind: 'text', value: '{User}' },
  ]);
});

test('a list of boxes not named in the wording is drawn as boxes, with its labels as text', async () => {
  const def: StampDef = { ...CHECKED, lines: ['CHECKED'], fields: [CHECKED.fields![2]!] };
  const p = await parseStampPdf(await withoutPieceInfo(await stampToPdf(def)));
  assert.equal(p.hasArtwork, true);
  assert.deepEqual(textStamp(p, 'x').lines, ['CHECKED', 'Approved', 'Rejected']);
  assert.deepEqual(p.fields, []);
});

test('a picture stamp reads back with its picture and its texts where they were', async () => {
  const p = await parseStampPdf(await withoutPieceInfo(await stampToPdf(SEAL)));
  assert.equal(p.hasArtwork, true);
  // Aspect 2, one inch high.
  assert.deepEqual([p.width, p.height], [144, 72]);
  const s = artStamp(p, PNG, 'x');
  const [received, ref] = s.art!.texts;
  assert.equal(received!.text, 'Received {Date}');
  assert.equal(ref!.text, '{Ref}');
  for (const [got, want] of [
    [received!, SEAL.art!.texts[0]!],
    [ref!, SEAL.art!.texts[1]!],
  ] as const) {
    near(got.y, want.y, 'y');
    near(got.h, want.h, 'h');
    near(got.size, want.size, 'size');
    assert.equal(got.color, want.color);
    assert.equal(got.bold, want.bold);
  }
  // The text across its whole box; the field from the left of its box.
  near(received!.x, 0.1, 'x');
  near(received!.w, 0.8, 'w');
  assert.equal(received!.align, 'center');
  near(ref!.x, 0.1, 'x');
  assert.deepEqual(s.fields, [{ id: 'ref', label: 'Ref', kind: 'text', value: '' }]);
});

test('a stamp that fails the checks is not written', async () => {
  await assert.rejects(stampToPdf({ ...PLAIN, color: 'red' }), /cannot be written/);
});
