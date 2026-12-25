import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_FORM_NODES,
  MAX_FORM_TEXT,
  SOM_MAX_LENGTH,
  XfaForm,
  allText,
  laidOut,
  occurOf,
  offValue,
  onValue,
  readData,
  readTemplate,
  sameName,
  splitSom,
  valueText,
  xchild,
  type FormNode,
} from './xfaForm.ts';
import { XML_MAX_ATTRS, XML_MAX_DEPTH, XML_MAX_LENGTH, XML_MAX_NAME, XML_MAX_NODES, XmlError, parseXml, xfaLength } from './xfaXml.ts';

const tpl = (body: string) => `<template><subform name="f">${body}</subform></template>`;
const data = (body: string) => `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><f>${body}</f></xfa:data></xfa:datasets>`;
const form = (body: string, d = '') => new XfaForm(readTemplate(tpl(body))!, readData(d ? data(d) : ''));
const text = (name: string, extra = '') => `<field name="${name}"${extra}><ui><textEdit/></ui></field>`;
const num = (name: string, inner = '<decimal/>') => `<field name="${name}"><value>${inner}</value></field>`;
const values = (nodes: FormNode[]) => nodes.map((n) => n.value);
const nodeCount = (f: XfaForm) => [...f.walk()].length;

/** Runs fn and fails if it took far longer than one pass should (generous, for slow CI machines). */
function quickly<T>(fn: () => T): T {
  const start = performance.now();
  const out = fn();
  const ms = performance.now() - start;
  assert.ok(ms < 20_000, `took ${Math.round(ms)} ms`);
  return out;
}

// --- XML ------------------------------------------------------------------------------------

test('parseXml: elements, attributes and text, with namespace prefixes dropped', () => {
  const root = parseXml(`<?xml version="1.0"?><x:a xmlns:x="urn:x" x:id="1" b='two > one' >hi<c/>there</x:a>`);
  const a = root.children[0]!;
  assert.equal(a.name, 'a');
  assert.equal(a.attrs.id, '1');
  assert.equal(a.attrs.b, 'two > one');
  assert.equal(a.text, 'hithere');
  assert.deepEqual(a.content, ['hi', a.children[0], 'there']);
  assert.equal(a.children[0]!.name, 'c');
});

test('parseXml: entities, CDATA, comments and DOCTYPE', () => {
  const a = parseXml(`<!DOCTYPE a><a t="&quot;&apos;">&lt;&amp;&gt;&#65;&#x42;<!-- <b/> --><![CDATA[<c>&amp;]]></a>`).children[0]!;
  assert.equal(a.attrs.t, `"'`);
  assert.equal(a.text, '<&>AB<c>&amp;');
  assert.equal(a.children.length, 0);
  assert.equal(parseXml('<a>&#x110000;&#99999999999999999999;&nbsp;</a>').children[0]!.text, '��&nbsp;');
});

test('parseXml: malformed and unclosed markup is read as far as it goes', () => {
  assert.equal(parseXml('<a><b>x').children[0]!.children[0]!.text, 'x');
  assert.equal(parseXml('</z></z><a/>').children[0]!.name, 'a');
  // Not a tag: the '<' is dropped and the rest is text.
  assert.equal(parseXml('<a>1 < 2</a>').children[0]!.text, '1  2');
  const unquoted = parseXml('<a><b c=1>x</a>').children[0]!;
  assert.equal(unquoted.children.length, 0);
  assert.equal(unquoted.text, 'b c=1>x');
  for (const bad of ['<a b="x', '<!-- never closed <a/>', '<![CDATA[ <a/>', '<? <a/>']) assert.doesNotThrow(() => parseXml(bad), bad);
  assert.equal(parseXml('<!-- never closed <a/>').children[0]!.name, 'a');
});

test('parseXml: a DTD defines no entities', () => {
  const root = parseXml('<!DOCTYPE l [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><l>&b;</l>');
  assert.equal(root.children.at(-1)!.text, '&b;');
});

test('parseXml: refuses input past its limits, cleanly', () => {
  const refuses = (xml: string, why: RegExp) => assert.throws(() => quickly(() => parseXml(xml)), (e) => e instanceof XmlError && why.test(e.message));
  refuses(' '.repeat(XML_MAX_LENGTH + 1), /too long/);
  refuses('<a>'.repeat(100_000), /nested too deeply/);
  refuses('<a/>'.repeat(XML_MAX_NODES + 1), /too many elements/);
  refuses('x<!---->'.repeat(XML_MAX_NODES + 1), /too many elements/);
  refuses(`<a${' b=""'.repeat(XML_MAX_ATTRS + 1)}/>`, /too many attributes/);
  refuses(`<${'a'.repeat(XML_MAX_NAME + 1)}/>`, /name in the XML is too long/);
});

test('parseXml: input exactly at its limits is read', () => {
  assert.equal(quickly(() => parseXml(' '.repeat(XML_MAX_LENGTH))).text.length, XML_MAX_LENGTH);
  assert.equal(quickly(() => parseXml('<a/>'.repeat(XML_MAX_NODES))).children.length, XML_MAX_NODES);
  assert.equal(quickly(() => parseXml(`<a${' b=""'.repeat(XML_MAX_ATTRS)}/>`)).children[0]!.attrs.b, '');
  assert.equal(parseXml(`<${'a'.repeat(XML_MAX_NAME)}/>`).children[0]!.name.length, XML_MAX_NAME);
});

test('parseXml: the depth limit itself is allowed, and the form code can walk it', () => {
  const nest = (n: number) => '<subform name="s">'.repeat(n) + '</subform>'.repeat(n);
  // <template> and the root subform are two of the levels.
  const t = readTemplate(tpl(nest(XML_MAX_DEPTH - 2)))!;
  assert.equal(nodeCount(new XfaForm(t, null)), XML_MAX_DEPTH - 1);
  assert.throws(() => readTemplate(tpl(nest(XML_MAX_DEPTH - 1))), XmlError);
});

test('parseXml: long unclosed, whitespace and entity input takes one pass', () => {
  const n = 100_000;
  for (const xml of [
    `<a${' '.repeat(n * 10)}x`,
    '<!--'.repeat(n),
    '<![CDATA['.repeat(n),
    '<?'.repeat(n),
    '<!DOCTYPE'.repeat(n),
    '<a b="'.repeat(n),
    `<a b='${'<a c="'.repeat(n)}`,
    `<a${' b="<a"'.repeat(n)} !`,
    '&#'.repeat(n * 5),
    `&#${'1'.repeat(n * 10)}`,
  ])
    quickly(() => parseXml(xml));
});

test('xfaLength: units, and anything else is the fallback', () => {
  assert.equal(xfaLength('1in'), 72);
  assert.equal(xfaLength('25.4mm'), 72);
  assert.equal(xfaLength('2.54cm'), 72);
  assert.equal(xfaLength(' 12 pt '), 12);
  assert.equal(xfaLength('10'), 10);
  assert.equal(xfaLength('500mp'), 0.5);
  assert.equal(xfaLength('-.5in'), -36);
  for (const bad of [undefined, '', 'wide', '1.2.3in', '.', '-', 'Infinity', 'NaN', '1e999', '9'.repeat(400)]) assert.equal(xfaLength(bad, 7), 7, String(bad));
  quickly(() => assert.equal(xfaLength(`1${' '.repeat(1_000_000)}x`, 7), 7));
});

// --- Template and data ------------------------------------------------------------------------

test('readTemplate and readData find the root subform, page set and data root', () => {
  const t = readTemplate(tpl('<pageSet><pageArea name="P"/></pageSet>'))!;
  assert.equal(t.root.attrs.name, 'f');
  assert.equal(xchild(t.pageSet, 'pageArea')!.attrs.name, 'P');
  assert.equal(readTemplate('<template/>'), null);
  assert.equal(readData(''), null);
  assert.equal(readData('<datasets><data/></datasets>'), null);
  assert.equal(readData('<datasets><data><dataDescription/><f/></data></datasets>')!.name, 'f');
});

test('occur: min, max and initial, with defaults and huge values capped', () => {
  const at = (s: string) => occurOf(parseXml(`<subform>${s}</subform>`).children[0]!);
  assert.deepEqual(at(''), { min: 1, max: 1, initial: 1 });
  assert.deepEqual(at('<occur min="0" max="-1"/>'), { min: 0, max: -1, initial: 0 });
  assert.deepEqual(at('<occur min="1" max="5" initial="3"/>'), { min: 1, max: 5, initial: 3 });
  assert.deepEqual(at('<occur min="2" max="4" initial="9"/>'), { min: 2, max: 4, initial: 4 });
  const huge = '9'.repeat(30);
  assert.deepEqual(at(`<occur min="${huge}" max="${huge}" initial="${huge}"/>`), { min: MAX_FORM_NODES, max: MAX_FORM_NODES, initial: MAX_FORM_NODES });
});

const ROW = `<subform name="Row"><occur min="1" max="3"/>${text('Item')}${num('Amount')}</subform>`;

test('a repeating subform gets one instance per data group, between min and max', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => `<Row><Item>i${i}</Item><Amount>${i}.5</Amount></Row>`).join('');
  const f = form(ROW, rows(2));
  assert.deepEqual(
    f.root.children.map((r) => values(r.children)),
    [
      ['i0', 0.5],
      ['i1', 1.5],
    ],
  );
  assert.equal(form(ROW).root.children.length, 1);
  assert.deepEqual(values(form(ROW).root.children[0]!.children), [null, null]);
  assert.equal(form(ROW, rows(9)).root.children.length, 3);
});

test('same-named fields take successive data values; a flat value is found anywhere', () => {
  assert.deepEqual(values(form(text('a') + text('a') + text('a'), '<a>1</a><a>2</a>').root.children), ['1', '2', null]);
  assert.deepEqual(values(form(text('a'), '<g><h><a> deep </a></h></g>').root.children), ['deep']);
});

test('bind: none, global and dataRef', () => {
  const d = '<g><a>x</a><a>y</a></g><t>T</t>';
  assert.deepEqual(values(form(text('t').replace('<ui>', '<bind match="none"/><ui>'), d).root.children), [null]);
  const global = `<field name="t"><bind match="global"/></field>`;
  assert.deepEqual(values(form(global + global, d).root.children), ['T', 'T']);
  const ref = (r: string) => `<field name="n"><bind match="dataRef" ref="${r}"/></field>`;
  assert.deepEqual(values(form(['$.g.a[1]', '$record.g.a', '$data.f.g.a[*]', '$.g.none'].map(ref).join(''), d).root.children), ['y', 'x', 'x', null]);
  const each = '<subform name="r"><occur max="-1"/><bind match="dataRef" ref="$.g.a[*]"/></subform>';
  assert.equal(form(each, d).root.children.length, 2);
});

test('check boxes and exclusion groups use their on and off values', () => {
  const box = (name: string, on: string, off = '') => `<field name="${name}"><items><text>${on}</text>${off}</items></field>`;
  const f = form(`<exclGroup name="g">${box('y', 'Y')}${box('n', 'N')}</exclGroup>${box('c', '1', '<text>0</text>')}`, '<g>N</g>');
  const [group, check] = f.root.children as [FormNode, FormNode];
  assert.equal(group.value, 'N');
  assert.deepEqual(values(group.children), [null, 'N']);
  assert.equal(onValue(check), '1');
  assert.equal(offValue(check), '0');
  f.setValue(group.children[0]!, 'Y');
  assert.equal(group.value, 'Y');
  assert.deepEqual(values(group.children), ['Y', null]);
});

test('choice lists give each node its own items', () => {
  const list = `<field name="c"><items><text>One</text><text>Two</text></items><items save="1"><text>1</text><text>2</text></items></field>`;
  const [a, b] = form(list + list).root.children as [FormNode, FormNode];
  assert.deepEqual(a.items, { display: ['One', 'Two'], save: ['1', '2'] });
  a.items.display.push('Three');
  assert.deepEqual(b.items.display, ['One', 'Two']);
});

test('numeric fields, valueText and allText', () => {
  const f = form(num('d', '<decimal fracDigits="2"/>') + num('i', '<integer/>') + num('bad') + num('wide', '<decimal fracDigits="5000"/>'), '<d>1.239</d><i>7.9</i><bad>x</bad><wide>1.5</wide>');
  assert.deepEqual(values(f.root.children), [1.24, 7, null, 1.5]);
  f.setValue(f.root.children[0]!, '9'.repeat(2_000));
  assert.equal(f.root.children[0]!.value, null);
  assert.equal(valueText(null), '');
  assert.equal(valueText(0.1 + 0.2), '0.3');
  assert.equal(valueText(12), '12');
  const textOf = (xml: string) => allText(parseXml(xml).children[0]);
  // Runs stay in document order; only paragraphs and line breaks end a line.
  assert.equal(textOf('<p>a <span>b</span> c</p>'), 'a b c');
  assert.equal(textOf('<p><s>one</s> <s>two</s></p>'), 'one two');
  assert.equal(textOf('<body>\n  <p>one</p>\n  <p>two<br/>three</p>\n</body>'), 'one\ntwo\nthree\n');
});

test('presence: hidden and inactive are not laid out; read-only access', () => {
  const f = form(['visible', 'invisible', 'hidden', 'inactive'].map((p) => text(p, ` presence="${p}"`)).join('') + text('r', ' access="readOnly"'));
  assert.deepEqual(f.root.children.map(laidOut), [true, true, false, false, true]);
  assert.equal(f.root.children[4]!.readOnly, true);
});

test('SOM: names, indices, scope, nameless subforms and instances', () => {
  assert.deepEqual(splitSom('$..Total[2]'), [
    { name: '$', index: null, deep: false },
    { name: 'Total', index: 2, deep: true },
  ]);
  const f = form(`<subform>${ROW}</subform>${num('Total')}`, '<Row><Amount>1</Amount></Row><Row><Amount>2</Amount></Row>');
  assert.equal(sameName(f.root, 'Row').length, 2);
  const total = f.root.children[1]!;
  assert.deepEqual(values(f.resolve(total, 'Row[*].Amount')), [1, 2]);
  assert.deepEqual(values(f.resolve(total, '$form..Amount[*]')), [1, 2]);
  const second = sameName(f.root, 'Row')[1]!.children[1]!;
  assert.deepEqual(values(f.resolve(second, 'Amount')), [2]);
  assert.equal(f.somExpression(second), 'xfa[0].form[0].f[0].Row[1].Amount[0]');
});

test('addInstance and removeInstance keep to occur, in template order', () => {
  const f = form(`${text('before')}<subform name="Row"><occur min="0" max="2"/></subform>${text('after')}`);
  const row = f.template.root.children[1]!;
  assert.ok(f.addInstance(f.root, row));
  assert.deepEqual(
    f.root.children.map((c) => c.name),
    ['before', 'Row', 'after'],
  );
  assert.ok(f.addInstance(f.root, row, 0));
  assert.equal(f.addInstance(f.root, row), null);
  assert.equal(f.removeInstance(f.root, row, 5), false);
  assert.equal(f.removeInstance(f.root, row, 0), true);
  assert.equal(f.instancesOf(f.root, row).length, 1);
  // Refused by occur, not by a limit.
  assert.equal(f.truncated, false);
});

test('removeInstance and addInstance take only whole-number indices', () => {
  const f = form(`<subform name="Row"><occur min="0" max="-1"/></subform>${text('footer')}`);
  const row = f.template.root.children[0]!;
  f.addInstance(f.root, row);
  const before = [...f.root.children];
  for (const index of [NaN, 0.5, 1.5, -1, -0.5, Infinity]) assert.equal(f.removeInstance(f.root, row, index), false, String(index));
  assert.deepEqual(f.root.children, before);
  // Not a place: added at the end of the run, as with no index. A negative one is the start.
  for (const at of [NaN, 0.5, -0.5]) {
    const added = f.addInstance(f.root, row, at)!;
    assert.equal(f.instancesOf(f.root, row).at(-1), added, String(at));
    assert.equal(f.root.children.at(-1)!.name, 'footer');
  }
  const first = f.addInstance(f.root, row, -3)!;
  assert.equal(f.root.children[0], first);
});

test('parseXml: namespace declarations are not attributes', () => {
  const a = parseXml('<a name="kept" xmlns="urn:a" xmlns:name="urn:n" xmlns:id="urn:i"/>').children[0]!;
  assert.deepEqual(a.attrs, { name: 'kept' });
});

test('SOM indices stay right as instances are added and removed, also through nameless subforms', () => {
  const f = form(`<subform><subform name="Row"><occur min="0" max="-1"/></subform></subform><subform name="Row"/>`);
  const holder = f.root.children[0]!;
  const row = f.template.root.children[0]!.children[0]!;
  const last = f.root.children[1]!;
  const check = () => {
    const rows = sameName(f.root, 'Row');
    assert.deepEqual(rows.map((r) => f.indexOf(r)), rows.map((_, i) => i));
    assert.equal(f.indexOf(holder), 0);
  };
  check();
  assert.equal(f.indexOf(last), 0);
  // Added under the nameless subform: the index of its parent's other Row moves.
  const added = f.addInstance(holder, row)!;
  check();
  assert.equal(f.indexOf(last), 1);
  f.addInstance(holder, row, 0);
  check();
  assert.equal(f.indexOf(added), 1);
  assert.ok(f.removeInstance(holder, row, 0));
  check();
  assert.equal(f.indexOf(added), 0);
  assert.equal(f.indexOf(last), 1);
  assert.ok(f.removeInstance(holder, row, 0));
  assert.equal(f.indexOf(added), -1);
  assert.equal(f.indexOf(last), 0);
});

test('SOM indices of many siblings do not search the list for each', () => {
  const n = MAX_FORM_NODES - 1;
  const f = form(`<subform name="Row"><occur min="${n}"/></subform>`);
  quickly(() => f.root.children.forEach((r, i) => assert.equal(f.indexOf(r), i)));
});

// --- Hostile forms ----------------------------------------------------------------------------

const repeat = (n: string, inner: string) => `<subform name="s"><occur min="${n}" max="-1"/>${inner}</subform>`;

test('a huge or nested occur stops at the node limit', () => {
  assert.equal(nodeCount(quickly(() => form(repeat('1000000000', '')))), MAX_FORM_NODES);
  const nested = repeat('1000', repeat('1000', repeat('1000', text('a'))));
  assert.equal(nodeCount(quickly(() => form(nested))), MAX_FORM_NODES);
  const f = form(repeat('1000000000', ''));
  assert.equal(f.truncated, true);
  // ok, not equal: printing a node of so large a form on failure runs out of memory.
  assert.ok(f.addInstance(f.root, f.template.root.children[0]!) === null, 'no more nodes');
});

test('exactly the node limit is a whole form; one node more is not', () => {
  // The root is one of the nodes.
  const atLimit = form(repeat(String(MAX_FORM_NODES - 1), ''));
  assert.equal(nodeCount(atLimit), MAX_FORM_NODES);
  assert.equal(atLimit.truncated, false);
  assert.ok(atLimit.addInstance(atLimit.root, atLimit.template.root.children[0]!) === null, 'no more nodes');
  assert.equal(atLimit.truncated, true);
  const over = form(repeat(String(MAX_FORM_NODES), ''));
  assert.equal(nodeCount(over), MAX_FORM_NODES);
  assert.equal(over.truncated, true);
});

test('adding one instance at a time stops at the work limit', () => {
  const f = form('<subform name="Row"><occur min="0" max="-1"/></subform>');
  const row = f.template.root.children[0]!;
  let added = 0;
  quickly(() => {
    while (added < 10_000 && f.addInstance(f.root, row)) added++;
  });
  // 10 steps to build, then k for the call that finds k rows: 10 + k(k+1)/2 <= 10,000,000 up to k = 4471.
  assert.equal(added, 4472);
  assert.equal(f.truncated, true);
});

test('choice lists past the work limit are left empty and reported', () => {
  const list = `<field name="c"><items>${'<text>i</text>'.repeat(20_000)}</items></field>`;
  const f = quickly(() => form(`<subform name="s"><occur min="1000"/>${list}</subform>`));
  assert.equal(f.truncated, true);
  assert.ok(f.root.children.length < 1000);
});

test('fields take successive values without rereading the ones already taken', () => {
  const n = 2_000;
  const has = Set.prototype.has;
  let asked = 0;
  Set.prototype.has = function (this: Set<unknown>, v: unknown) {
    asked++;
    return has.call(this, v);
  };
  try {
    assert.equal(form(text('a').repeat(n), '<a>1</a>'.repeat(n)).root.children.at(-1)!.value, '1');
  } finally {
    Set.prototype.has = has;
  }
  // A few per field; without skipping the taken ones it is about n * n / 2.
  assert.ok(asked < 10 * n, `${asked} lookups`);
});

test('repeats do not multiply the cost of a large template element', () => {
  const many = (s: string) => s.repeat(20_000);
  for (const inner of [
    // Children that make no node, or are looked through for <bind>, <value> and <occur>.
    many('<x/>') + text('a'),
    many('<subform><occur min="0" max="0"/></subform>'),
    `<field name="c"><items>${many('<text>item</text>')}</items></field>`,
    `<field name="d"><value><text>${' '.repeat(1_000_000)}x</text></value></field>`,
    `<field name="n"><value><decimal/><text>${'1'.repeat(1_000_000)}</text></value></field>`,
  ])
    assert.ok(nodeCount(quickly(() => form(repeat('100000', inner)))) <= MAX_FORM_NODES);
});

test('large data does not make binding quadratic', () => {
  const n = 20_000;
  const rows = '<Row><Amount>1</Amount></Row>'.repeat(n);
  const f = quickly(() => form(`<subform name="Row"><occur max="-1"/>${num('Amount')}</subform>`, rows));
  assert.equal(f.root.children.length, n);
  assert.equal(f.truncated, false);
  // Many fields, each missing from its group and searched for through all the data.
  quickly(() => form(Array.from({ length: n }, (_, i) => text(`m${i % 7}`)).join(''), rows));
  // Many single subforms taking same-named groups one after another.
  quickly(() => form('<subform name="Row"/>'.repeat(n), rows));
});

test('data references that each name everything stop at the work limit', () => {
  const rows = (n: number) => '<Row><Amount>1</Amount></Row>'.repeat(n);
  const refs = (n: number, last: string) => `<field name="n"><bind match="dataRef" ref="$.Row[*].${last}"/></field>`.repeat(n);
  // Each passes over all 20,000 rows: 20,018 steps a field that finds a value, 40,015 one that does not.
  for (const [last, fields, value] of [
    ['Amount', 500, '1'],
    ['none', 250, null],
  ] as const) {
    const f = quickly(() => form(refs(20_000, last), rows(20_000)));
    assert.equal(f.root.children.length, fields);
    assert.equal(f.root.children[0]!.value, value);
    assert.equal(f.truncated, true);
  }
  // About a million steps: every field is built and bound.
  const f = quickly(() => form(refs(1_000, 'Amount'), rows(1_000)));
  assert.deepEqual(values(f.root.children), Array(1_000).fill('1'));
  assert.equal(f.truncated, false);
});

test('length caps: exactly the limit is read, one past it is not', () => {
  assert.equal(xfaLength(`${'0'.repeat(63)}1`, 7), 1);
  assert.equal(xfaLength(`${'0'.repeat(64)}1`, 7), 7);
  const f = form(num('n'));
  f.setValue(f.root.children[0]!, `${'0'.repeat(999)}1`);
  assert.equal(f.root.children[0]!.value, 1);
  f.setValue(f.root.children[0]!, `${'0'.repeat(1_000)}1`);
  assert.equal(f.root.children[0]!.value, null);
  // Spaces pad the reference: trimmed, it would still name the value.
  const ref = (length: number) => form(`<field name="n"><bind match="dataRef" ref="${'$.a'.padEnd(length)}"/></field>`, '<a>1</a>');
  assert.equal(ref(SOM_MAX_LENGTH).root.children[0]!.value, '1');
  assert.equal(ref(SOM_MAX_LENGTH).truncated, false);
  assert.equal(ref(SOM_MAX_LENGTH + 1).root.children[0]!.value, null);
  assert.equal(ref(SOM_MAX_LENGTH + 1).truncated, true);
});

test('over-long and self-multiplying SOM expressions are bounded', () => {
  assert.deepEqual(splitSom('a.'.repeat(SOM_MAX_LENGTH)), []);
  quickly(() => splitSom(`a[${' '.repeat(SOM_MAX_LENGTH - 10)}x`));
  const f = form(repeat('1000', ''));
  assert.equal(quickly(() => f.resolve(f.root, `$${'.s[*].parent'.repeat(100)}.s[*]`)).length, 1000);
});

test('nested data cannot multiply the text a form keeps', () => {
  // One field per level, each bound to an element whose text includes everything below it: 100 x 1 MB.
  const depth = 100;
  const nested = `${'<a>y'.repeat(depth)}${'x'.repeat(1_000_000)}${'</a>'.repeat(depth)}`;
  const fields = Array.from({ length: depth }, (_, i) => `<field name="n"><bind match="dataRef" ref="$${'.a'.repeat(i + 1)}"/></field>`).join('');
  const f = quickly(() => form(fields, nested));
  const kept = f.root.children.reduce((s, c) => s + String(c.value ?? '').length, 0);
  assert.ok(kept <= MAX_FORM_TEXT, `kept ${kept} characters`);
  assert.equal(f.truncated, true);
});
