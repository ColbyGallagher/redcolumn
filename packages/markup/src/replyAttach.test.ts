import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { importAnnotations } from './import.ts';
import { DEFAULT_STYLES, type Markup } from './model.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { attachReplies, existingMarkupFor } from './replyAttach.ts';

const mk = (m: Partial<Markup> & Pick<Markup, 'id' | 'type' | 'points'>): Markup => ({ pageIndex: 0, style: { ...DEFAULT_STYLES[m.type] }, status: 'none', author: 'Ann', createdAt: 1000, modifiedAt: 2000, ...m });

test('a markup read from a PDF remembers the /NM its annotation has, when it is not its id', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 300]);
  const square = doc.context.obj({ Type: 'Annot', Subtype: 'Square', NM: PDFString.of('REVUNM'), Rect: [10, 100, 110, 200], C: [1, 0, 0], F: 4 });
  page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(square)]));
  const bytes = await doc.save({ useObjectStreams: false });
  const extras = await readPdfExtras(bytes);
  const { markups } = importAnnotations(
    0,
    [{ index: 0, subtype: 'Square', rect: { x: 10, y: 100, w: 100, h: 100 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: '', intent: '', cloudy: false, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null }],
    () => null,
    extras,
  );
  assert.equal(markups.length, 1);
  assert.notEqual(markups[0]!.id, 'REVUNM');
  assert.equal(markups[0]!.pdfAnnot?.nm, 'REVUNM');
});

test("a BAX markup finds the document's markup by its /NM, whichever way that markup came in", () => {
  // Made here (its id is the /NM it is saved with), imported from a PDF (/NM kept beside its id), from an earlier BAX.
  const made = mk({ id: 'c1', type: 'cloud', points: [[0, 0], [10, 10]] });
  const fromPdf = mk({ id: 'pdf-0-2', type: 'rect', points: [[0, 0], [10, 10]], pdfAnnot: { index: 2, digest: '', id: 'pdf-0-2', nm: 'REVUNM' } });
  const fromBax = mk({ id: 'bax-OTHER', type: 'line', points: [[0, 0], [10, 10]] });
  const all = [made, fromPdf, fromBax];
  // Read back from the injected PDF, a markup without our data gets an id by its position.
  assert.equal(existingMarkupFor(all, { id: 'pdf-0-7', pageIndex: 0, nm: 'c1' }), made);
  assert.equal(existingMarkupFor(all, { id: 'pdf-0-8', pageIndex: 0, nm: 'REVUNM' }), fromPdf);
  assert.equal(existingMarkupFor(all, { id: 'pdf-0-9', pageIndex: 0, nm: 'OTHER' }), fromBax);
  // The PDF's own annotation by position comes first.
  assert.equal(existingMarkupFor(all, { id: 'pdf-0-9', pageIndex: 0, nm: 'OTHER', ownIndex: 2 }), fromPdf);
  assert.equal(existingMarkupFor(all, { id: 'pdf-0-9', pageIndex: 0, nm: 'NEW' }), undefined);
});

test('a reply that comes before the reply it answers still finds it', () => {
  const cloud = mk({ id: 'c1', type: 'cloud', points: [[0, 0], [10, 10]] });
  const { updated, unattached } = attachReplies(
    [cloud],
    [
      { to: 'r1', reply: { id: 'r2', author: 'B', text: 'second', createdAt: 2 } },
      { to: 'c1', reply: { id: 'r1', author: 'A', text: 'first', createdAt: 1 } },
      { to: 'gone', reply: { id: 'r3', author: 'C', text: 'lost', createdAt: 3 } },
    ],
  );
  assert.deepEqual(
    updated[0]?.replies?.map((r) => [r.id, r.parentId ?? '']),
    [
      ['r1', ''],
      ['r2', 'r1'],
    ],
  );
  assert.deepEqual(unattached.map((r) => r.reply.id), ['r3']);
  // The document's markup itself is not changed: a copy comes back.
  assert.equal(cloud.replies, undefined);
});

test('replies that answer themselves or each other stay unattached and the search ends', () => {
  const cloud = mk({ id: 'c1', type: 'cloud', points: [[0, 0], [10, 10]] });
  const { updated, unattached } = attachReplies(
    [cloud],
    [
      { to: 'self', reply: { id: 'self', author: 'A', text: 's', createdAt: 1 } },
      { to: 'y', reply: { id: 'x', author: 'A', text: 'x', createdAt: 2 } },
      { to: 'x', reply: { id: 'y', author: 'A', text: 'y', createdAt: 3 } },
    ],
  );
  assert.deepEqual(updated, []);
  assert.deepEqual(unattached.map((r) => r.reply.id).sort(), ['self', 'x', 'y']);
});

test('a reply goes to the markup on its own page when several pages share an /NM', () => {
  const p0 = mk({ id: 'a', type: 'rect', points: [[0, 0], [10, 10]], pageIndex: 0, pdfAnnot: { index: 0, digest: '', id: 'a', nm: 'SAME' } });
  const p1 = mk({ id: 'b', type: 'rect', points: [[0, 0], [10, 10]], pageIndex: 1, pdfAnnot: { index: 0, digest: '', id: 'b', nm: 'SAME' } });
  const onPage1 = attachReplies([p0, p1], [{ to: 'SAME', pageIndex: 1, reply: { id: 'r1', author: 'A', text: 't', createdAt: 1 } }]);
  assert.deepEqual(onPage1.updated.map((m) => m.id), ['b']);
  // With no page given, or none matching there, the first match answers as before.
  const noPage = attachReplies([p0, p1], [{ to: 'SAME', reply: { id: 'r2', author: 'A', text: 't', createdAt: 1 } }]);
  assert.deepEqual(noPage.updated.map((m) => m.id), ['a']);
  const elsewhere = attachReplies([p0, p1], [{ to: 'SAME', pageIndex: 5, reply: { id: 'r3', author: 'A', text: 't', createdAt: 1 } }]);
  assert.deepEqual(elsewhere.updated.map((m) => m.id), ['a']);
});

test('a reply naming the /NM of a markup imported from a BAX file finds it by its bax- id', () => {
  const fromBax = mk({ id: 'bax-OTHER', type: 'line', points: [[0, 0], [10, 10]] });
  const { updated, unattached } = attachReplies([fromBax], [{ to: 'OTHER', reply: { id: 'r1', author: 'A', text: 't', createdAt: 1 } }]);
  assert.deepEqual(updated.map((m) => m.id), ['bax-OTHER']);
  assert.deepEqual(unattached, []);
});
