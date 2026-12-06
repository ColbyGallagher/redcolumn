import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import { cropImage } from './imageCrop.ts';
import { DEFAULT_STYLES, rotationCentre, type Markup } from './model.ts';
import { scaleSnapshot, snapshotScale } from './snapshotScale.ts';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** A Snapshot taken of a 200 x 100 area, pasted at (100, 100). */
const snapshot = (extra: Partial<Markup> = {}): Markup => ({
  id: 'snap',
  type: 'image',
  pageIndex: 0,
  points: [[100, 100], [300, 200]],
  style: { ...DEFAULT_STYLES.image },
  image: PNG,
  snapshotSize: { width: 200, height: 100 },
  subject: 'Snapshot',
  status: 'none',
  author: 'Tester',
  createdAt: 1,
  modifiedAt: 1,
  ...extra,
});

const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} is not ${b}`);

test('a pasted Snapshot is at 100%', () => {
  assert.equal(snapshotScale(snapshot()), 1);
});

test('halving a Snapshot keeps its middle, and it then reads 50%', () => {
  const change = scaleSnapshot(snapshot(), 0.5)!;
  // 100 x 50 about the middle (200, 150).
  assert.deepEqual(change.points, [[150, 125], [250, 175]]);
  assert.equal(snapshotScale(snapshot(change)), 0.5);
});

test('a Snapshot can be made larger than it was taken', () => {
  const change = scaleSnapshot(snapshot(), 2)!;
  assert.deepEqual(change.points, [[0, 50], [400, 250]]);
  assert.equal(snapshotScale(snapshot(change)), 2);
});

test('a stretched Snapshot reads its scale across, and scaling it gives its proportions back', () => {
  const stretched = snapshot({ points: [[100, 100], [500, 200]] });
  assert.equal(snapshotScale(stretched), 2);
  // 200 x 100 again, about the middle (300, 150).
  assert.deepEqual(scaleSnapshot(stretched, 1)!.points, [[200, 100], [400, 200]]);
});

test('a cropped Snapshot is measured by its whole picture, and keeps its crop when scaled', () => {
  const cropped = snapshot(cropImage(snapshot(), [150, 120], [250, 180])!);
  // The box is the kept 100 x 60, but the whole picture is still 200 x 100.
  assert.equal(snapshotScale(cropped), 1);
  const change = scaleSnapshot(cropped, 0.5)!;
  // The kept part halves to 50 x 30 about its middle (200, 150).
  assert.deepEqual(change.points, [[175, 135], [225, 165]]);
  const scaled = snapshot({ ...cropped, ...change });
  assert.deepEqual(scaled.crop, cropped.crop);
  close(snapshotScale(scaled)!, 0.5, 'scale after');
});

test('a rotated Snapshot turns about the same point after scaling', () => {
  const turned = snapshot({ rotation: 30 });
  const scaled = snapshot({ ...turned, ...scaleSnapshot(turned, 0.25)! });
  assert.deepEqual(rotationCentre(scaled), rotationCentre(turned));
  assert.equal(scaled.rotation, 30);
  assert.equal(snapshotScale(scaled), 0.25);
});

test('only Snapshots have a scale', () => {
  const { snapshotSize: _size, ...picture } = snapshot();
  assert.equal(snapshotScale(picture), null, 'a pasted picture from another app');
  assert.equal(scaleSnapshot(picture, 0.5), null);
  assert.equal(snapshotScale(snapshot({ image: undefined })), null, 'no picture');
  assert.equal(snapshotScale(snapshot({ snapshotSize: { width: 0, height: 100 } })), null, 'no size');
});

test('a scale outside 1% to 1000% changes nothing', () => {
  assert.equal(scaleSnapshot(snapshot(), 0), null);
  assert.equal(scaleSnapshot(snapshot(), -1), null);
  assert.equal(scaleSnapshot(snapshot(), 10.5), null);
  assert.equal(scaleSnapshot(snapshot(), Number.NaN), null);
  assert.ok(scaleSnapshot(snapshot(), 0.01));
  assert.ok(scaleSnapshot(snapshot(), 10));
});

test('a saved Snapshot keeps the size it was taken at', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  const scaled = snapshot(scaleSnapshot(snapshot(), 0.5)!);
  const out = await PDFDocument.load(await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [scaled]));
  const annot = out.context.lookup(out.getPage(0).node.Annots()!.get(0), PDFDict);
  const data = JSON.parse((annot.lookup(PDFName.of('NBData')) as PDFHexString | PDFString).decodeText()) as Markup;
  assert.deepEqual(data.snapshotSize, { width: 200, height: 100 });
  assert.equal(snapshotScale(data), 0.5);
});
