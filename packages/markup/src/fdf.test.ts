import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { DEFAULT_STYLES, type Markup } from './model.ts';
import { exportWithAnnotations, pageMatrix, type Matrix } from './export.ts';
import { fdfFromPdf, markupsFromFdf } from './fdf.ts';

const mk = (m: Partial<Markup> & Pick<Markup, 'id' | 'type' | 'points'>): Markup => ({ pageIndex: 0, style: { ...DEFAULT_STYLES[m.type] }, status: 'none', author: 'Ann', createdAt: 1000, modifiedAt: 2000, ...m });

/** A two-page PDF, 400 × 300, and what the app saves into it for these markups. */
async function saved(markups: Markup[]): Promise<{ pdf: Uint8Array; matrices: Matrix[] }> {
  const blank = await PDFDocument.create();
  blank.addPage([400, 300]);
  blank.addPage([400, 300]);
  const bytes = await blank.save();
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const pdf = await exportWithAnnotations(copy, markups);
  const doc = await PDFDocument.load(pdf);
  return { pdf, matrices: doc.getPages().map(pageMatrix) };
}

test('markups go to FDF and come back, replies and pages included', async () => {
  const markups = [
    mk({ id: 'c1', type: 'cloud', points: [[10, 20], [110, 80]], comment: 'Check this', replies: [{ id: 'r1', author: 'Bo', text: 'Done', createdAt: 5000 }] }),
    mk({ id: 't1', type: 'text', pageIndex: 1, points: [[50, 50], [150, 90]], text: 'Hello (world)' }),
    mk({ id: 'l1', type: 'line', points: [[20, 200], [180, 240]] }),
  ];
  const { pdf, matrices } = await saved(markups);
  const fdf = await fdfFromPdf(pdf, 'plan.pdf');
  assert.equal(new TextDecoder().decode(fdf.subarray(0, 8)), '%FDF-1.2');
  assert.match(new TextDecoder('latin1').decode(fdf), /\/Page 1/);

  const back = await markupsFromFdf(fdf, (i) => matrices[i] ?? null);
  assert.equal(back.fileName, 'plan.pdf');
  assert.deepEqual(back.skipped, []);
  assert.deepEqual(
    back.markups.map((m) => [m.id, m.type, m.pageIndex]).sort(),
    [['c1', 'cloud', 0], ['l1', 'line', 0], ['t1', 'text', 1]],
  );
  const cloud = back.markups.find((m) => m.id === 'c1')!;
  assert.equal(cloud.comment, 'Check this');
  assert.deepEqual(cloud.replies?.map((r) => [r.id, r.text]), [['r1', 'Done']]);
  assert.equal(back.markups.find((m) => m.id === 't1')!.text, 'Hello (world)');
});

test('an FDF reply names its parent by /NM, as Bluebeam writes it', async () => {
  const fdf = `%FDF-1.2
1 0 obj<</Version 1.5/FDF<</F(plan.pdf)/Annots[2 0 R 3 0 R]>>>>
endobj
2 0 obj<</Type/Annot/Subtype/Square/Subj(Rectangle)/C[1 0 0]/T(Ann)/NM(PARENT)/Rect[10 100 110 200]/Contents(Check)/Page 0/F 4>>
endobj
3 0 obj<</Type/Annot/Subtype/Text/Name/Note/T(Bo)/NM(CHILD)/IRT(PARENT)/Rect[10 100 28 118]/Contents(Agreed)/M(D:20260101120000Z)/Page 0/F 28>>
endobj
trailer
<</Root 1 0 R>>
%%EOF
`;
  const matrix: Matrix = [1, 0, 0, -1, 0, 300];
  const { markups, skipped } = await markupsFromFdf(new TextEncoder().encode(fdf), () => matrix);
  assert.deepEqual(skipped, []);
  assert.equal(markups.length, 1);
  assert.equal(markups[0]!.type, 'rect');
  assert.deepEqual(markups[0]!.replies?.map((r) => [r.author, r.text]), [['Bo', 'Agreed']]);
  // Rect is user space (y up); the markup is page space (y down).
  const [a, b] = markups[0]!.points as [number, number][];
  assert.ok(Math.abs(a![0] - 10) < 1 && Math.abs(a![1] - 100) < 1 && Math.abs(b![0] - 110) < 1 && Math.abs(b![1] - 200) < 1);
});

test('annotations with no markup equivalent are named, and pages the document lacks are reported', async () => {
  const fdf = `%FDF-1.2
1 0 obj<</FDF<</Annots[2 0 R 3 0 R]>>>>
endobj
2 0 obj<</Type/Annot/Subtype/Stamp/Subj(Approved)/Rect[10 10 100 40]/Page 0>>
endobj
3 0 obj<</Type/Annot/Subtype/Square/Rect[10 10 100 40]/Page 4>>
endobj
trailer
<</Root 1 0 R>>
%%EOF
`;
  const { markups, skipped } = await markupsFromFdf(new TextEncoder().encode(fdf), (i) => (i === 0 ? [1, 0, 0, -1, 0, 300] : null));
  assert.equal(markups.length, 0);
  assert.equal(skipped.length, 2);
  assert.match(skipped[0]!, /Stamp "Approved"/);
  assert.match(skipped[1]!, /page 5/);
});

test('a file that is not an FDF is refused', async () => {
  await assert.rejects(() => markupsFromFdf(new TextEncoder().encode('%PDF-1.7\n'), () => null), /not an FDF/);
  await assert.rejects(() => markupsFromFdf(new TextEncoder().encode('%FDF-1.2\n1 0 obj<<>>endobj\ntrailer\n<</Root 1 0 R>>\n'), () => null), /no \/FDF/);
});

test('Bluebeam Spaces go to FDF with the markups and come back on their page', async () => {
  const markups = [
    mk({ id: 's1', type: 'space', pageIndex: 1, subject: 'Room 101', points: [[10, 10], [110, 10], [110, 60], [10, 60]], comment: 'East wing' }),
    mk({ id: 'l1', type: 'line', points: [[20, 200], [180, 240]] }),
  ];
  const { pdf, matrices } = await saved(markups);
  const back = await markupsFromFdf(await fdfFromPdf(pdf, 'plan.pdf'), (i) => matrices[i] ?? null);
  assert.deepEqual(back.skipped, []);
  const space = back.markups.find((m) => m.type === 'space');
  assert.ok(space, 'the Space is read from the FDF');
  assert.equal(space.pageIndex, 1);
  assert.equal(space.subject, 'Room 101');
  assert.equal(space.comment, 'East wing');
  assert.deepEqual(space.points.map(([x, y]) => [Math.round(x), Math.round(y)]), markups[0]!.points);
  assert.deepEqual(back.markups.map((m) => m.type).sort(), ['line', 'space']);
});

// ---- Spaces: untrusted and unusual input ------------------------------------------------------------

/** A saved PDF with one Space on page 2 (index 1), as the FDF text and the Space dictionary inside it. */
async function spaceFdf(subject = 'Room 101'): Promise<{ text: string; space: string; matrices: Matrix[]; pdf: Uint8Array }> {
  const { pdf, matrices } = await saved([mk({ id: 's1', type: 'space', pageIndex: 1, subject, points: [[10, 10], [110, 10], [110, 60], [10, 60]] })]);
  const text = new TextDecoder('latin1').decode(await fdfFromPdf(pdf));
  const space = /\/Spaces \[ (<<[\s\S]*>>) \]\n>> \]/.exec(text)?.[1];
  assert.ok(space, 'the exported FDF holds the Space');
  return { text, space, matrices, pdf };
}

/** An FDF whose /FDF dictionary has an empty /Annots and the given raw /NBSpaces value. */
const fdfWithSpaces = (nbSpaces: string): Uint8Array => new TextEncoder().encode(`%FDF-1.2\n1 0 obj\n<</FDF<</Annots [] /NBSpaces ${nbSpaces}>>>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF\n`);

test('the FDF carries each page\'s Spaces under /NBSpaces, and no /NBSpaces when there are none', async () => {
  const { text } = await spaceFdf();
  assert.match(text, /\/NBSpaces \[ <<\n\/Page 1\n\/Spaces \[ <<\n\/Type \/Space\n/);
  assert.equal(text.match(/\/NBSpaces/g)?.length, 1);

  const none = await saved([mk({ id: 'l1', type: 'line', points: [[20, 200], [180, 240]] })]);
  assert.doesNotMatch(new TextDecoder('latin1').decode(await fdfFromPdf(none.pdf)), /NBSpaces/);

  const doc = await PDFDocument.load(none.pdf);
  doc.getPage(0).node.set(PDFName.of('BSISpaces'), doc.context.obj([]));
  assert.doesNotMatch(new TextDecoder('latin1').decode(await fdfFromPdf(await doc.save())), /NBSpaces/);
});

test('exporting Spaces does not pull the page tree in through a /P back-reference', async () => {
  const { pdf } = await spaceFdf();
  const doc = await PDFDocument.load(pdf);
  const page = doc.getPage(1);
  const spaces = page.node.lookup(PDFName.of('BSISpaces'), PDFArray);
  for (const s of spaces.asArray()) doc.context.lookup(s, PDFDict).set(PDFName.of('P'), page.ref);
  const text = new TextDecoder('latin1').decode(await fdfFromPdf(await doc.save()));
  assert.match(text, /\/NBSpaces/);
  assert.doesNotMatch(text, /\/Type \/Pages?\b/);
  assert.doesNotMatch(text, /\/P \d+ \d+ R/);
});

test('a wrong-typed /BSISpaces does not stop the export', async () => {
  const { pdf } = await saved([mk({ id: 'l1', type: 'line', points: [[20, 200], [180, 240]] })]);
  const doc = await PDFDocument.load(pdf);
  doc.getPage(0).node.set(PDFName.of('BSISpaces'), PDFNumber.of(42));
  const text = new TextDecoder('latin1').decode(await fdfFromPdf(await doc.save()));
  assert.doesNotMatch(text, /NBSpaces/);
  assert.match(text, /\/Subtype \/Line/);
});

test('a wrong-typed /NBSpaces is ignored, not fatal, and the annotations still import', async () => {
  const { pdf, matrices } = await saved([mk({ id: 'l1', type: 'line', points: [[20, 200], [180, 240]] })]);
  const fdf = new TextDecoder('latin1').decode(await fdfFromPdf(pdf));
  assert.doesNotMatch(fdf, /NBSpaces/);
  for (const bad of ['(bad)', '42', '<</Page 0>>', '/Name']) {
    const text = fdf.replace('/Annots [', `/NBSpaces ${bad}\n/Annots [`);
    assert.match(text, /NBSpaces/);
    const back = await markupsFromFdf(new TextEncoder().encode(text), (i) => matrices[i] ?? null);
    assert.deepEqual(back.markups.map((m) => m.type), ['line'], bad);
    assert.deepEqual(back.skipped, [], bad);
  }
});

test('a non-dictionary element in /BSISpaces does not stop the export', async () => {
  const { pdf } = await saved([mk({ id: 'l1', type: 'line', points: [[20, 200], [180, 240]] })]);
  for (const bad of [PDFNumber.of(42), PDFName.of('X')]) {
    const doc = await PDFDocument.load(pdf);
    doc.getPage(0).node.set(PDFName.of('BSISpaces'), doc.context.obj([bad]));
    const text = new TextDecoder('latin1').decode(await fdfFromPdf(await doc.save()));
    assert.match(text, /\/Subtype \/Line/);
  }
});

test('a Space on a page the document does not have is reported, not imported', async () => {
  const { text, matrices } = await spaceFdf();
  const back = await markupsFromFdf(new TextEncoder().encode(text), (i) => (i === 0 ? matrices[0]! : null));
  assert.deepEqual(back.markups, []);
  assert.deepEqual(back.skipped, ['page 2: the document has no such page (1 Space)']);
});

test('the skipped note counts annotations and Spaces separately, singular and plural', async () => {
  const { text } = await spaceFdf();
  const annot = '<</Subtype /Square /Page 1 /Rect [0 0 10 10]>>';
  const some = (n: number) => Array.from({ length: n }, () => annot).join(' ');
  const make = (annots: number) => new TextEncoder().encode(text.replace('/Annots [ ]', `/Annots [ ${some(annots)} ]`));
  const note = async (annots: number) => (await markupsFromFdf(make(annots), (i) => (i === 0 ? ([1, 0, 0, 1, 0, 0] as Matrix) : null))).skipped;
  assert.deepEqual(await note(0), ['page 2: the document has no such page (1 Space)']);
  assert.deepEqual(await note(1), ['page 2: the document has no such page (1 annotation, 1 Space)']);
  assert.deepEqual(await note(2), ['page 2: the document has no such page (2 annotations, 1 Space)']);
  const twoSpaces = text.replace(/(\/Spaces \[ )(<<[\s\S]*>>)( \]\n>> \])/, '$1$2 $2$3');
  const plural = (annots: number) => markupsFromFdf(new TextEncoder().encode(twoSpaces.replace('/Annots [ ]', `/Annots [ ${some(annots)} ]`)), (i) => (i === 0 ? ([1, 0, 0, 1, 0, 0] as Matrix) : null));
  assert.deepEqual((await plural(0)).skipped, ['page 2: the document has no such page (2 Spaces)']);
  assert.deepEqual((await plural(1)).skipped, ['page 2: the document has no such page (1 annotation, 2 Spaces)']);
  const onlyAnnots = new TextEncoder().encode(`%FDF-1.2\n1 0 obj\n<</FDF<</Annots [ ${some(1)} ]>>>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF\n`);
  assert.deepEqual((await markupsFromFdf(onlyAnnots, () => null)).skipped, ['page 2: the document has no such page (1 annotation)']);
});

test('Spaces with a bad /Page, a bad entry or a bad /Spaces are dropped without touching the rest', async () => {
  const { space, matrices } = await spaceFdf();
  const asked: number[] = [];
  const matrixFor = (i: number) => {
    asked.push(i);
    return matrices[i] ?? null;
  };
  const entries = [
    `<</Page -1 /Spaces [${space}]>>`,
    `<</Page 0.5 /Spaces [${space}]>>`,
    `<</Page 4000000 /Spaces []>>`,
    `<</Page 1 /Spaces (not an array)>>`,
    `<</Page 1 /Spaces [42 (x) [] ]>>`,
    `<</Spaces [${space}]>>`,
    `42`,
    `(text)`,
    `<</Page 1 /Spaces [${space}]>>`,
  ];
  const back = await markupsFromFdf(fdfWithSpaces(`[ ${entries.join(' ')} ]`), matrixFor);
  assert.deepEqual(back.skipped, []);
  assert.deepEqual(back.markups.map((m) => [m.type, m.pageIndex]), [['space', 1]]);
  assert.ok(Math.max(...asked) < 100, 'no page past the real ones is visited');
});

test('a Space on a page that does not exist, however far away, is reported without walking the pages in between', async () => {
  const { space, matrices } = await spaceFdf();
  for (const far of [20000, 20001, 1000000000]) {
    let calls = 0;
    const matrixFor = (i: number) => {
      calls++;
      return matrices[i] ?? null;
    };
    const back = await markupsFromFdf(fdfWithSpaces(`[ <</Page ${far} /Spaces [${space}]>> <</Page 1 /Spaces [${space}]>> ]`), matrixFor);
    assert.deepEqual(back.markups.map((m) => [m.type, m.pageIndex]), [['space', 1]], String(far));
    assert.deepEqual(back.skipped, [`page ${far + 1}: the document has no such page (1 Space)`], String(far));
    assert.ok(calls < 20, `${calls} matrixFor calls for /Page ${far}`);
  }
});

test('Spaces past the real pages are reported in page order, and real pages still import', async () => {
  const { space, matrices } = await spaceFdf();
  const back = await markupsFromFdf(fdfWithSpaces(`[ <</Page 90 /Spaces [${space} ${space}]>> <</Page 1 /Spaces [${space}]>> <</Page 30 /Spaces [${space}]>> ]`), (i) => matrices[i] ?? null);
  assert.equal(back.markups.length, 1);
  assert.deepEqual(back.skipped, ['page 31: the document has no such page (1 Space)', 'page 91: the document has no such page (2 Spaces)']);
});

test('Spaces on many distinct pages cannot overflow the stack', async () => {
  const { space } = await spaceFdf();
  const entries = Array.from({ length: 5000 }, (_, i) => `<</Page ${i} /Spaces [${space}]>>`).join(' ');
  const back = await markupsFromFdf(fdfWithSpaces(`[ ${entries} ]`), () => null);
  assert.equal(back.skipped.length, 5000);
});

test('two /NBSpaces entries for one page both come back', async () => {
  const { space, matrices } = await spaceFdf('Room 101');
  const { space: second } = await spaceFdf('Room 102');
  assert.notEqual(space, second);
  const back = await markupsFromFdf(fdfWithSpaces(`[ <</Page 1 /Spaces [${space}]>> <</Page 1 /Spaces [${second}]>> ]`), (i) => matrices[i] ?? null);
  assert.deepEqual(back.markups.filter((m) => m.type === 'space' && m.pageIndex === 1).map((m) => m.subject).sort(), ['Room 101', 'Room 102']);
});

test("replies to the document's markups attach to them, not in as notes of their own", async () => {
  // A Revu reply (with its pop-up) to our cloud c1, a reply to that reply, and one to a markup
  // imported here from Revu, which this document knows by its /NM (REVUNM).
  const fdf = `%FDF-1.2
1 0 obj<</FDF<</Annots[2 0 R 3 0 R 4 0 R 5 0 R]>>>>
endobj
2 0 obj<</Type/Annot/Subtype/Text/Name/Comment/T(Consultant)/NM(RA)/IRT(c1)/Rect[10 100 28 118]/Contents(Moved the door)/CreationDate(D:20260102030405Z)/Popup 3 0 R/Page 0/F 28>>
endobj
3 0 obj<</Type/Annot/Subtype/Popup/Parent 2 0 R/Rect[30 100 200 160]/Page 0>>
endobj
4 0 obj<</Type/Annot/Subtype/Text/Name/Comment/T(Consultant)/NM(RB)/IRT(RA)/Rect[10 100 28 118]/Contents(See sheet A2)/CreationDate(D:20260102040000Z)/Page 0/F 28>>
endobj
5 0 obj<</Type/Annot/Subtype/Text/Name/Comment/T(Consultant)/NM(RC)/IRT(REVUNM)/Rect[10 100 28 118]/Contents(Agreed)/CreationDate(D:20260103000000Z)/Page 0/F 28>>
endobj
trailer
<</Root 1 0 R>>
%%EOF
`;
  const ours = mk({ id: 'c1', type: 'cloud', points: [[10, 20], [110, 80]] });
  const imported = mk({ id: 'pdf-0-3', type: 'rect', points: [[10, 20], [110, 80]], pdfAnnot: { index: 3, digest: '', id: 'pdf-0-3', nm: 'REVUNM' } });
  const { markups, skipped } = await markupsFromFdf(new TextEncoder().encode(fdf), () => [1, 0, 0, -1, 0, 300], { existing: [ours, imported] });
  assert.deepEqual(skipped, []);
  // No reply becomes a note of its own.
  assert.deepEqual(markups.map((m) => m.id).sort(), ['c1', 'pdf-0-3']);
  assert.deepEqual(
    markups.find((m) => m.id === 'c1')?.replies?.map((r) => [r.id, r.parentId ?? '', r.author, r.text, r.createdAt]),
    [
      ['RA', '', 'Consultant', 'Moved the door', Date.UTC(2026, 0, 2, 3, 4, 5)],
      ['RB', 'RA', 'Consultant', 'See sheet A2', Date.UTC(2026, 0, 2, 4, 0, 0)],
    ],
  );
  assert.deepEqual(markups.find((m) => m.id === 'pdf-0-3')?.replies?.map((r) => r.text), ['Agreed']);
});

test("another tool's markup goes by its /NM, which replies name it by", async () => {
  const fdf = `%FDF-1.2
1 0 obj<</FDF<</Annots[2 0 R]>>>>
endobj
2 0 obj<</Type/Annot/Subtype/Square/C[1 0 0]/T(Ann)/NM(REVUNM)/Rect[10 100 110 200]/Page 0/F 4>>
endobj
trailer
<</Root 1 0 R>>
%%EOF
`;
  const { markups } = await markupsFromFdf(new TextEncoder().encode(fdf), () => [1, 0, 0, -1, 0, 300]);
  assert.equal(markups.length, 1);
  assert.equal(markups[0]!.id, 'REVUNM');
});

/** An FDF whose replies `R1..Rn` form one chain on the document's markup c1: R1 answers c1, Rk answers R(k-1). */
function replyChainFdf(n: number): string {
  const refs = Array.from({ length: n }, (_, i) => `${i + 2} 0 R`).join(' ');
  const objs = Array.from({ length: n }, (_, i) => `${i + 2} 0 obj<</Type/Annot/Subtype/Text/Name/Comment/T(Consultant)/NM(R${i + 1})/IRT(${i === 0 ? 'c1' : `R${i}`})/Rect[10 100 28 118]/Contents(Reply ${i + 1})/Page 0/F 28>>\nendobj`).join('\n');
  return `%FDF-1.2\n1 0 obj<</FDF<</Annots[${refs}]>>>>\nendobj\n${objs}\ntrailer\n<</Root 1 0 R>>\n%%EOF\n`;
}

test('a chain of replies deeper than 32 all attach to the document markup', async () => {
  const ours = mk({ id: 'c1', type: 'cloud', points: [[10, 20], [110, 80]] });
  const { markups, skipped } = await markupsFromFdf(new TextEncoder().encode(replyChainFdf(40)), () => [1, 0, 0, -1, 0, 300], { existing: [ours] });
  assert.deepEqual(skipped, []);
  assert.deepEqual(markups.map((m) => m.id), ['c1'], 'no reply is left over as a note of its own');
  assert.equal(markups[0]!.replies?.length, 40);
});

test('replies that answer themselves or each other are read without hanging, as notes of their own', async () => {
  const fdf = `%FDF-1.2
1 0 obj<</FDF<</Annots[2 0 R 3 0 R 4 0 R]>>>>
endobj
2 0 obj<</Type/Annot/Subtype/Text/Name/Comment/NM(S)/IRT 2 0 R/Rect[10 100 28 118]/Contents(Self)/Page 0/F 28>>
endobj
3 0 obj<</Type/Annot/Subtype/Text/Name/Comment/NM(X)/IRT 4 0 R/Rect[10 100 28 118]/Contents(X)/Page 0/F 28>>
endobj
4 0 obj<</Type/Annot/Subtype/Text/Name/Comment/NM(Y)/IRT 3 0 R/Rect[10 100 28 118]/Contents(Y)/Page 0/F 28>>
endobj
trailer
<</Root 1 0 R>>
%%EOF
`;
  const { markups } = await markupsFromFdf(new TextEncoder().encode(fdf), () => [1, 0, 0, -1, 0, 300], { existing: [] });
  assert.equal(markups.length, 3);
});

test('reading the same FDF replies again adds nothing', async () => {
  const bytes = new TextEncoder().encode(replyChainFdf(3));
  const ours = mk({ id: 'c1', type: 'cloud', points: [[10, 20], [110, 80]] });
  const first = await markupsFromFdf(bytes, () => [1, 0, 0, -1, 0, 300], { existing: [ours] });
  assert.equal(first.markups[0]!.replies?.length, 3);
  const again = await markupsFromFdf(bytes, () => [1, 0, 0, -1, 0, 300], { existing: first.markups });
  assert.deepEqual(again.markups, []);
  assert.deepEqual(again.skipped, []);
});
