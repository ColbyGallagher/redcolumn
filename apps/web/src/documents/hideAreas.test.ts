import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFArray, PDFDocument, PDFName, PDFRawStream, rgb } from 'pdf-lib';
import { decodePdfStream } from '@nb/markup/inflate';
import { hideAreas } from './hideAreas.ts';

/** A page's content, its streams joined in order, and the number of streams. */
async function content(bytes: ArrayBuffer, pageIndex = 0) {
  const doc = await PDFDocument.load(bytes);
  const array = doc.context.lookup(doc.getPage(pageIndex).node.get(PDFName.of('Contents')), PDFArray);
  const parts = await Promise.all(array.asArray().map(async (ref) => Buffer.from(await decodePdfStream(doc.context.lookup(ref) as PDFRawStream)).toString('latin1')));
  return { text: parts.join('\n'), streams: parts.length };
}

async function twoPages() {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 2; i++) doc.addPage([200, 200]).drawRectangle({ x: 10, y: 10, width: 180, height: 20, color: rgb(0, 0, 0) });
  return (await doc.save()).slice().buffer;
}

const square: [number, number][] = [[50, 50], [90, 50], [90, 90], [50, 90]];
const triangle: [number, number][] = [[100, 100], [150, 100], [150, 150]];

test('wraps only the named page in an even-odd clip for each area', async () => {
  const before = await twoPages();
  const after = await hideAreas(before.slice(0), [{ pageIndex: 0, areas: [square, triangle] }]);
  const { text } = await content(after);
  const operators = text.split(/\s+/);
  assert.equal(operators.filter((o) => o === 'W*').length, 2);
  // The outline is drawn as given, and the page's own drawing comes after the clip.
  assert.match(text, /100 100 m\s+150 100 l\s+150 150 l\s+h\s+W\*\s+n/);
  assert.ok(text.indexOf('W*') < text.indexOf('180 0 l'));
  assert.equal(operators.filter((o) => o === 'q').length, operators.filter((o) => o === 'Q').length);
  const untouched = await content(await hideAreas(before.slice(0), []), 1);
  assert.ok(!(await content(after, 1)).text.includes('W*'));
  assert.equal((await content(after, 1)).text, untouched.text);
});

test('pages that share one content array are not both changed', async () => {
  const doc = await PDFDocument.load(await twoPages());
  const [a, b] = doc.getPages();
  const key = PDFName.of('Contents');
  const own = doc.context.lookup(a!.node.get(key));
  const shared = doc.context.register(own instanceof PDFArray ? own : doc.context.obj([a!.node.get(key)!]));
  a!.node.set(key, shared);
  b!.node.set(key, shared);
  const after = await hideAreas((await doc.save()).slice().buffer, [{ pageIndex: 0, areas: [square] }]);
  assert.ok((await content(after, 0)).text.includes('W*'));
  assert.ok(!(await content(after, 1)).text.includes('W*'));
});
