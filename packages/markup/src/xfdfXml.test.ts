import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Matrix } from './export.ts';
import { invertMatrix, markupsFromXfdf } from './xfdf.ts';

const matrix: Matrix = [1, 0, 0, -1, 0, 300];
const read = (xml: string) => markupsFromXfdf(xml, () => invertMatrix(matrix));
const wrap = (annots: string, head = '') => `${head}<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>${annots}</annots></xfdf>`;

test('the reader handles everything the XFDF files of other tools contain', () => {
  const xml = wrap(
    `<!-- a comment <square page="9"/> -->
<?pi with <odd> data?>
<square page="0" rect="10,200,110,280" name='sq' title="A &amp; B" date="D:20240102030405Z"><contents><![CDATA[Revise <this> & that]]> now</contents></square>
<x:Circle page="0" rect="0,0,50,50" NAME="ci"/>
<text page="0" rect="0,0,20,20" inreplyto="sq" name="rp" title="Y"><contents>Caf&#233; &#x263A; &lt;ok&gt; &quot;q&quot; &apos;a&apos;</contents></text>`,
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xfdf>\n`,
  );
  const [sq, ci] = read(xml);
  assert.equal(sq!.type, 'rect');
  assert.equal(sq!.comment, 'Revise <this> & that now');
  assert.equal(sq!.author, 'A & B');
  assert.equal(sq!.replies?.[0]?.text, 'Café ☺ <ok> "q" \'a\'');
  assert.equal(ci!.type, 'ellipse');
  assert.equal(read(xml).length, 2, 'the comment and the processing instruction hide nothing and add nothing');
});

test('an XFDF that is not well formed is refused rather than half read', () => {
  assert.throws(() => read('<xfdf><annots></xfdf>'));
  assert.throws(() => read('<xfdf><annots x=1/></xfdf>'));
  assert.throws(() => read(''));
  assert.throws(() => read('<html></html>'), /not an XFDF/);
});

const hostile: [string, string][] = [
  ['unclosed processing instructions', '<?'.repeat(50000)],
  ['unclosed comments', '<!--'.repeat(50000)],
  ['unclosed CDATA', '<![CDATA['.repeat(20000) + 'a'],
  ['unclosed DOCTYPEs', '<!DOCTYPE'.repeat(20000)],
  ['a tag that never ends', '<a ' + '-'.repeat(100000)],
  ['unclosed attribute values', '<a b="'.repeat(20000)],
  ['100000 levels of nesting', '<xfdf><annots>' + '<a>'.repeat(100000) + '</a>'.repeat(100000) + '</annots></xfdf>'],
  ['a 20 MB text node', '<xfdf><annots><text page="0" rect="0,0,1,1"><contents>' + 'a'.repeat(20 * 1024 * 1024) + '</contents></text></annots></xfdf>'],
];
for (const [name, xml] of hostile) {
  test(`hostile input (${name}) is read in one pass or refused with an error`, () => {
    const started = Date.now();
    try {
      read(xml);
    } catch (e) {
      assert.ok(e instanceof Error && e.message.length > 0);
    }
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  });
}

test('nesting past the limit is refused with a clear error', () => {
  assert.throws(() => read('<xfdf><annots>' + '<a>'.repeat(300) + '</a>'.repeat(300) + '</annots></xfdf>'), /nested too deeply/);
});
