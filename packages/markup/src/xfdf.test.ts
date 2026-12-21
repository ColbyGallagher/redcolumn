import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STYLES, type Markup } from './model.ts';
import type { Matrix } from './export.ts';
import { invertMatrix, markupsFromXfdf, markupsToXfdf } from './xfdf.ts';

// A 400 × 300 page: page space is y down from the top, user space y up.
const matrix: Matrix = [1, 0, 0, -1, 0, 300];
const mk = (m: Partial<Markup> & Pick<Markup, 'id' | 'type' | 'points'>): Markup => ({ pageIndex: 0, style: { ...DEFAULT_STYLES[m.type] }, status: 'none', author: 'Ann', createdAt: 1000, modifiedAt: 2000, ...m });

test('markups go to XFDF and come back exactly, replies included', () => {
  const markups = [
    mk({ id: 'c1', type: 'cloud', points: [[10, 20], [110, 80]], comment: 'Check <this> & that', replies: [{ id: 'r1', author: 'Bo', text: 'Done', createdAt: 5000 }] }),
    mk({ id: 't1', type: 'text', points: [[50, 50], [150, 90]], text: 'Hello "world"' }),
  ];
  const xml = markupsToXfdf(markups, () => matrix, 'plan.pdf');
  assert.match(xml, /<polygon [^>]*style="cloudy"/);
  assert.match(xml, /<freetext [^>]*rect="/);
  assert.match(xml, /inreplyto="c1"/);
  assert.match(xml, /<f href="plan.pdf"\/>/);
  const back = markupsFromXfdf(xml, () => invertMatrix(matrix));
  assert.deepEqual(back, markups);
});

test('a reply to a reply comes back under that reply', () => {
  const markups = [
    mk({
      id: 'c1',
      type: 'cloud',
      points: [[10, 20], [110, 80]],
      comment: 'Check',
      replies: [
        { id: 'r2', author: 'Cy', text: 'Thanks', createdAt: 6000, parentId: 'r1' },
        { id: 'r1', author: 'Bo', text: 'Done', createdAt: 5000 },
      ],
    }),
  ];
  const xml = markupsToXfdf(markups, () => matrix);
  assert.match(xml, /name="r1"[^>]*inreplyto="c1"/);
  assert.match(xml, /name="r2"[^>]*inreplyto="r1"/);
  const [back] = markupsFromXfdf(xml, () => invertMatrix(matrix));
  assert.deepEqual(
    back!.replies?.map((r) => [r.id, r.parentId ?? '', r.text]),
    [
      ['r1', '', 'Done'],
      ['r2', 'r1', 'Thanks'],
    ],
  );
});

test("other tools' XFDF annotations become markups in page space", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve"><annots>
<square page="0" rect="10,200,110,280" color="#FF0000" width="2" name="sq" title="Acrobat User" date="D:20240102030405Z"><contents>Revise</contents></square>
<line page="0" rect="0,0,0,0" start="20,290" end="220,290" color="#0000FF" name="ln" title="X"/>
<text page="0" rect="0,0,20,20" inreplyto="sq" name="rp" title="Y"><contents>Agreed</contents></text>
</annots></xfdf>`;
  const [sq, ln] = markupsFromXfdf(xml, () => invertMatrix(matrix));
  assert.equal(sq!.type, 'rect');
  assert.equal(sq!.comment, 'Revise');
  assert.equal(sq!.author, 'Acrobat User');
  // User y 200..280 is page y 20..100, less half the border.
  assert.deepEqual(sq!.points, [[11, 21], [109, 99]]);
  assert.equal(sq!.replies?.[0]?.text, 'Agreed');
  assert.equal(sq!.replies?.[0]?.parentId, undefined);
  assert.equal(sq!.modifiedAt, Date.UTC(2024, 0, 2, 3, 4, 5));
  assert.equal(ln!.type, 'line');
  assert.deepEqual(ln!.points, [[20, 10], [220, 10]]);
});

test("another tool's XFDF stamp by icon becomes a stamp with that wording, turned as it was", () => {
  const xml = `<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
    <stamp page="0" rect="10,200,160,240" color="#008000" opacity="0.5" title="Cy" subject="Approved" name="S1" icon="NotApproved"><contents>Resubmit</contents></stamp>
    <stamp page="0" rect="200,50,240,200" color="#FF0000" title="Cy" name="S2" icon="Draft" rotation="90"/>
  </annots></xfdf>`;
  const [a, b] = markupsFromXfdf(xml, () => invertMatrix(matrix));
  assert.equal(a!.type, 'stamp');
  assert.equal(a!.id, 'S1');
  assert.deepEqual(a!.stamp, { lines: ['NOT APPROVED'], frame: 'rounded' });
  assert.deepEqual(a!.points, [[10, 60], [160, 100]]);
  assert.equal(a!.style.stroke, '#008000');
  assert.equal(a!.style.opacity, 0.5);
  assert.equal(a!.comment, 'Resubmit');
  assert.equal(a!.rotation, undefined);
  // 90° counterclockwise in XFDF is 270° clockwise here. The 40 × 150 rect is the turned box: the
  // stamp itself is 150 × 40 about the same centre, (220, 175) in page space.
  assert.deepEqual(b!.stamp, { lines: ['DRAFT'], frame: 'rounded' });
  assert.equal(b!.rotation, 270);
  assert.deepEqual(b!.points, [[145, 155], [295, 195]]);
});

test("another tool's XFDF file attachment brings its file from the data element", () => {
  const xml = `<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
    <fileattachment page="0" rect="10,10,17,27" title="Cy" name="F1" icon="Paperclip" file="notes.txt" mimetype="text/plain"><data MODE="raw" encoding="hex" length="5">68656C6C6F</data></fileattachment>
    <fileattachment page="0" rect="30,10,37,27" title="Cy" name="F2" file="empty.txt"/>
  </annots></xfdf>`;
  const [a, b] = markupsFromXfdf(xml, () => invertMatrix(matrix));
  assert.equal(a!.type, 'attachment');
  assert.deepEqual(a!.attachment && { ...a!.attachment, data: Buffer.from(a!.attachment.data, 'base64').toString() }, { name: 'notes.txt', mime: 'text/plain', size: 5, data: 'hello' });
  assert.equal(b!.type, 'attachment');
  assert.equal(b!.attachment, undefined, 'no data element, no file');
});

const xfdfOf = (body: string) => `<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>${body}</annots></xfdf>`;
const attachmentOf = (data: string) => markupsFromXfdf(xfdfOf(`<fileattachment page="0" rect="10,10,17,27" name="F" file="a.bin">${data}</fileattachment>`), () => invertMatrix(matrix))[0]!;

test('unnamed XFDF stamps each keep their own id instead of overwriting one another', () => {
  const [a, b] = markupsFromXfdf(
    xfdfOf(`<stamp page="0" rect="10,200,160,240" icon="Draft"/><stamp page="0" rect="10,100,160,140" icon="Approved"/>`),
    () => invertMatrix(matrix),
  );
  // The annots are children 0 and 1 of the page's list.
  assert.equal(a!.id, 'pdf-0-0');
  assert.equal(b!.id, 'pdf-0-1');
  assert.notEqual(a!.id, b!.id);
});

test('a stamp icon loses its SB/SH prefix, and a missing or blank icon falls back to the subject, then STAMP', () => {
  const [a, b, c, d] = markupsFromXfdf(
    xfdfOf(`<stamp page="0" rect="0,0,10,10" icon="SBApproved"/><stamp page="0" rect="0,0,10,10" icon="SHForComment"/><stamp page="0" rect="0,0,10,10" icon="" subject="Reviewed"/><stamp page="0" rect="0,0,10,10"/>`),
    () => invertMatrix(matrix),
  );
  assert.deepEqual(a!.stamp?.lines, ['APPROVED']);
  assert.deepEqual(b!.stamp?.lines, ['FOR COMMENT']);
  assert.deepEqual(c!.stamp?.lines, ['REVIEWED']);
  assert.deepEqual(d!.stamp?.lines, ['STAMP']);
});

test('a stamp opacity that is not a number, or is out of range, becomes 1 or is clamped to 0..1', () => {
  const [a, b, c, d] = markupsFromXfdf(
    xfdfOf(
      ['abc', '-0.5', '5', 'Infinity'].map((o) => `<stamp page="0" rect="0,0,10,10" icon="Draft" opacity="${o}"/>`).join(''),
    ),
    () => invertMatrix(matrix),
  );
  assert.equal(a!.style.opacity, 1, 'not a number');
  assert.equal(b!.style.opacity, 0, 'below range');
  assert.equal(c!.style.opacity, 1, 'above range');
  assert.equal(d!.style.opacity, 1, 'not finite');
});

test('a stamp rotation that is not a finite number is no turn', () => {
  const [a, b] = markupsFromXfdf(
    xfdfOf(`<stamp page="0" rect="0,0,40,10" icon="Draft" rotation="abc"/><stamp page="0" rect="0,0,40,10" icon="Draft" rotation="Infinity"/>`),
    () => invertMatrix(matrix),
  );
  assert.equal(a!.rotation, undefined);
  assert.equal(b!.rotation, undefined);
  assert.deepEqual(a!.points, [[0, 290], [40, 300]]);
});

test('a compressed attachment data element is skipped', () => {
  assert.equal(attachmentOf(`<data encoding="hex" filter="FlateDecode">789C</data>`).attachment, undefined);
});

test('attachment hex that is malformed gives no file', () => {
  assert.equal(attachmentOf(`<data encoding="hex">6865C</data>`).attachment, undefined, 'odd length');
  assert.equal(attachmentOf(`<data encoding="hex">68zz</data>`).attachment, undefined, 'not hex');
  assert.equal(attachmentOf(`<data>6865 6C6C 6F</data>`).attachment?.size, 5, 'whitespace between hex digits is fine');
});

test('attachment data in an encoding other than hex or raw gives no file', () => {
  assert.equal(attachmentOf(`<data encoding="base64">aGVsbG8=</data>`).attachment, undefined);
  assert.equal(attachmentOf(`<data encoding="ascii85">BOu!rDZ</data>`).attachment, undefined);
  const raw = attachmentOf(`<data encoding="raw">hello</data>`).attachment!;
  assert.equal(Buffer.from(raw.data, 'base64').toString(), 'hello');
  assert.equal(attachmentOf(`<data encoding="ascii">hi</data>`).attachment?.size, 2);
});

test('attachment data over the size cap gives no file; data at the cap is kept', () => {
  const cap = 24 * 1024 * 1024;
  assert.equal(attachmentOf(`<data encoding="hex">${'00'.repeat(cap + 1)}</data>`).attachment, undefined);
  assert.equal(attachmentOf(`<data encoding="raw">${'a'.repeat(cap + 1)}</data>`).attachment, undefined);
  assert.equal(attachmentOf(`<data encoding="raw">${'a'.repeat(cap)}</data>`).attachment?.size, cap);
});

test('replies to markups already in the document attach to them, though the XFDF has only the replies', () => {
  // A consultant's XFDF: a reply to our cloud c1, a reply to that reply, and a reply to an imported
  // markup known here by its /NM (REVUNM) rather than its id.
  const xml = `<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<text page="0" rect="0,0,20,20" inreplyto="c1" name="rA" title="Consultant" date="D:20260102030405Z"><contents>Moved the door</contents></text>
<text page="0" rect="0,0,20,20" inreplyto="rA" name="rB" title="Consultant" date="D:20260102040000Z"><contents>See sheet A2</contents></text>
<text page="0" rect="0,0,20,20" inreplyto="REVUNM" name="rC" title="Consultant" date="D:20260103000000Z"><contents>Agreed</contents></text>
<text page="0" rect="0,0,20,20" inreplyto="nowhere" name="rD" title="Consultant"><contents>Lost</contents></text>
</annots></xfdf>`;
  const ours = mk({ id: 'c1', type: 'cloud', points: [[10, 20], [110, 80]], replies: [{ id: 'r0', author: 'Ann', text: 'Please check', createdAt: 500 }] });
  const imported = mk({ id: 'pdf-0-3', type: 'rect', points: [[10, 20], [110, 80]], pdfAnnot: { index: 3, digest: '', id: 'pdf-0-3', nm: 'REVUNM' } });
  const back = markupsFromXfdf(xml, () => invertMatrix(matrix), [ours, imported]);
  const cloud = back.find((m) => m.id === 'c1');
  assert.ok(cloud, 'the cloud comes back with the replies added');
  assert.deepEqual(
    cloud.replies?.map((r) => [r.id, r.parentId ?? '', r.text, r.author, r.createdAt]),
    [
      ['r0', '', 'Please check', 'Ann', 500],
      ['rA', '', 'Moved the door', 'Consultant', Date.UTC(2026, 0, 2, 3, 4, 5)],
      ['rB', 'rA', 'See sheet A2', 'Consultant', Date.UTC(2026, 0, 2, 4, 0, 0)],
    ],
  );
  assert.deepEqual(back.find((m) => m.id === 'pdf-0-3')?.replies?.map((r) => r.id), ['rC']);
  // A reply whose markup is nowhere is not made into anything.
  assert.equal(back.length, 2);
});

test('importing the same replies twice does not add them twice', () => {
  const xml = `<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<text page="0" rect="0,0,20,20" inreplyto="c1" name="rA" title="Consultant"><contents>Moved the door</contents></text>
</annots></xfdf>`;
  const ours = mk({ id: 'c1', type: 'cloud', points: [[10, 20], [110, 80]] });
  const [once] = markupsFromXfdf(xml, () => invertMatrix(matrix), [ours]);
  assert.deepEqual(once?.replies?.map((r) => r.id), ['rA']);
  assert.deepEqual(markupsFromXfdf(xml, () => invertMatrix(matrix), [once!]), []);
});

test('a markup and a reply to its local-only reply come back as one markup holding both replies', () => {
  const xml = `<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<square page="0" rect="10,200,110,280" color="#FF0000" name="c1" title="Ann"/>
<text page="0" rect="0,0,20,20" inreplyto="c1" name="rA" title="Consultant"><contents>Moved the door</contents></text>
<text page="0" rect="0,0,20,20" inreplyto="r0" name="rB" title="Consultant"><contents>Agreed</contents></text>
</annots></xfdf>`;
  const ours = mk({ id: 'c1', type: 'rect', points: [[10, 20], [110, 80]], replies: [{ id: 'r0', author: 'Ann', text: 'Please check', createdAt: 500 }] });
  const back = markupsFromXfdf(xml, () => invertMatrix(matrix), [ours]);
  assert.equal(back.filter((m) => m.id === 'c1').length, 1, 'each markup id is returned once');
  assert.deepEqual(back.find((m) => m.id === 'c1')?.replies?.map((r) => [r.id, r.parentId ?? '']), [['rA', ''], ['r0', ''], ['rB', 'r0']], "the file's reply, then the document's own reply with the one that answers it");
});
