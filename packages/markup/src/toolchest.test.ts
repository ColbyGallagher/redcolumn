import assert from 'node:assert/strict';
import { deflateSync, inflateSync } from 'node:zlib';
import { test } from 'node:test';
import { parseBtx as parse, parsePdfObject, turnedPath } from './toolchest.ts';
import type { MarkupStyle, MarkupType } from './model.ts';
import { customHatchId } from './hatches.ts';
import { hasVector } from './vectorPicture.ts';
import type { Dropped } from './diagnostics.ts';

const base: MarkupStyle = { stroke: '#e11d48', fill: null, width: 1, opacity: 1 };
const defaults = new Proxy({} as Record<MarkupType, MarkupStyle>, { get: (_, k) => (k === 'area' ? { ...base, fill: '#16a34a' } : base) });
const parseBtx = (xml: string) => parse(xml, defaults);

const hexZ = (s: string) => deflateSync(Buffer.from(s, 'latin1')).toString('hex').toUpperCase();

const item = (name: string, type: string, dict: string, raw = hexZ(dict)) =>
  `<ToolChestItem Version="1"><Name>${name}</Name><Type>${type}</Type><Raw>${raw}</Raw><Index>0</Index></ToolChestItem>`;

test('PDF dictionaries parse: names, numbers, strings, arrays, nested dicts', () => {
  const d = parsePdfObject('<</Type/Annot/Subtype/Square/C[1 0 0]/BS<</W 2.5/S/D/D[3 2]>>/Subj(Rect \(red\))/T<FEFF0041>/F 4>>') as Record<string, unknown>;
  assert.deepEqual(d.Subtype, { name: 'Square' });
  assert.deepEqual(d.C, [1, 0, 0]);
  assert.deepEqual(d.BS, { W: 2.5, S: { name: 'D' }, D: [3, 2] });
  assert.equal(d.Subj, 'Rect (red)');
  assert.equal(d.T, 'A');
});

test('a Revu tool set maps to our tools and styles', async () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<BluebeamRevuToolSet Version="1"><Title>QA &amp; Review</Title>
${item('Red cloud', 'Bluebeam.PDF.Annotations.AnnotationPolygonCloud', '<</Subtype/Polygon/IT/PolygonCloud/C[1 0 0]/IC[1 1 0]/CA 0.8/BS<</W 3>>/Subj(Cloud)>>')}
${item('Callout text', 'Bluebeam.PDF.Annotations.AnnotationFreeText', '<</Subtype/FreeText/C[0 0 1]/DA(0 0 1 rg /Helv 14 Tf)/DS(font: Times New Roman 14pt; color:#0000FF)>>')}
${item('Dim', 'Bluebeam.PDF.Annotations.AnnotationMeasureLength', '<</Subtype/Line/IT/LineDimension/C[0 0.5 0]/LE[/Butt/Butt]/BS<</W 1/S/D/D[6 3]>>>>')}
${item('Arrow', 'Bluebeam.PDF.Annotations.AnnotationArrow', '<</Subtype/Line/LE[/None/OpenArrow]/C[0 0 0]>>')}
${item('Area', 'Bluebeam.PDF.Annotations.AnnotationMeasureArea', '<</Subtype/Polygon/IT/PolygonDimension/C[0 1 0]/IC[0 1 0]/FillOpacity 0.3>>')}
${item('Approved', 'Bluebeam.PDF.Annotations.AnnotationStamp', '<</Subtype/Stamp>>')}
${item('Plain', 'Bluebeam.PDF.Annotations.AnnotationSquare', '<</Subtype/Square/C[0 0 0 1]>>', '<</Subtype/Square/C[0 0 0 1]>>')}
</BluebeamRevuToolSet>`;
  const set = await parseBtx(xml);
  assert.equal(set.title, 'QA & Review');
  const [cloud, text, dim, arrow, area, stamp, plain] = set.items;
  assert.equal(cloud!.type, 'cloud');
  assert.equal(cloud!.style.stroke, '#ff0000');
  assert.equal(cloud!.style.fill, '#ffff00');
  assert.equal(cloud!.style.opacity, 0.8);
  assert.equal(cloud!.style.width, 3);
  assert.equal(text!.type, 'text');
  assert.equal(text!.style.fontSize, 14);
  assert.equal(text!.style.textColor, '#0000ff');
  assert.equal(text!.style.fontFamily, 'serif');
  assert.equal(dim!.type, 'length');
  assert.equal(dim!.style.dash, 'dashed');
  assert.equal(dim!.style.startCap, 'tick');
  assert.equal(arrow!.type, 'arrow');
  assert.equal(arrow!.style.endCap, 'openArrow');
  assert.equal(area!.type, 'area');
  assert.equal(area!.style.fillOpacity, 0.3);
  assert.equal(stamp!.type, 'stamp');
  assert.deepEqual(stamp!.template?.[0]?.stamp, { lines: ['Approved'], frame: 'rounded' });
  assert.equal(plain!.type, 'rect');
  assert.equal(plain!.style.stroke, '#000000', 'CMYK black, uncompressed raw');
});

test('a tool subject unwraps CDATA, and a long unterminated CDATA run is fast', async () => {
  const dict = '<</Subtype/Line/LE[/None/OpenArrow]/C[0 0 0]>>';
  const subjectOf = async (text: string) => {
    const xml = `<BluebeamRevuToolSet Version="1"><Title>T</Title><ToolChestItem Version="1"><Name>n</Name><Type>Bluebeam.PDF.Annotations.AnnotationArrow</Type><Raw>${hexZ(dict)}</Raw><Subject>${text}</Subject></ToolChestItem></BluebeamRevuToolSet>`;
    return (await parseBtx(xml)).items[0]!.subject;
  };
  assert.equal(await subjectOf('<![CDATA[A & B]]> and <![CDATA[C]]>'), 'A & B and C');
  const started = Date.now();
  await subjectOf('<![CDATA['.repeat(200000) + 'a');
  assert.ok(Date.now() - started < 2000, 'an unterminated CDATA run must not take long');
});

test('files that are not tool sets are refused', async () => {
  await assert.rejects(parseBtx('<html></html>'), /not a \.btx tool set/);
});

test('Revu 2017+ tool sets: compressed title, generated names, Cloud+, callouts and numbered groups', async () => {
  const child = (type: string, dict: string, x: number, y: number) => `<Child><Type>${type}</Type><Raw>${hexZ(dict)}</Raw><X>${x}</X><Y>${y}</Y><Index>1</Index></Child>`;
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<BluebeamRevuToolSet Version="1"><Title>${hexZ('Architect Review').toLowerCase()}</Title>
<ToolChestItem Version="2"><Name>QRGOYETREOFCJYJO</Name><Type>Bluebeam.PDF.Annotations.AnnotationPolygon</Type><Raw>${hexZ('<</IT/PolygonCloud/ITEx/PolyText/Subj(Architect)/Subtype/Polygon/C[1 0 0]/BE<</S/C/I 2>>>>')}</Raw>${child('Bluebeam.PDF.Annotations.AnnotationFreeText', '<</IT/FreeTextCallout/Subj(Cloud+)/Subtype/FreeText/C[]>>', -100, 5)}<Mode>properties</Mode></ToolChestItem>
${item('VFFZOEUQBEIQILSU', 'Bluebeam.PDF.Annotations.AnnotationFreeText', '<</DA(1 0 0 rg /Helv 12 Tf)/IT/FreeTextCallout/DS(font: Helvetica 12pt; text-align:left; color:#FF0000)/Subj(Architect)/Subtype/FreeText/C[]/BS<</W 0>>>>')}
${item('AQQEDGQEWPZTPYWL', 'Bluebeam.PDF.Annotations.AnnotationFreeText', '<</DS(font: Helvetica 12pt; color:#FF0000)/Subj(Architect)/Subtype/FreeText/C[]/BS<</W 0>>>>')}
<ToolChestItem Version="1"><Name>INHFCFBPUYYOUOFL</Name><Type>Bluebeam.PDF.Annotations.AnnotationCircle</Type><Raw>${hexZ('<</IC[1 0 0]/RD[1 1 1 1]/Subj(Architect)/Subtype/Circle/Rect[0 0 38 38]/C[1 0 0]/BS<</W 2>>>>')}</Raw><X>1</X><Y>1</Y>${child('Bluebeam.PDF.Annotations.AnnotationFreeText', '<</DS(font: Helvetica 12pt; text-align:center; text-valign:middle; color:#000000)/Subj(Text Box)/Subtype/FreeText/Rect[0 0 36 34]/C[]/BS<</W 0>>>>', 0, -1)}<Mode>drawing</Mode><Sequence><Enabled>True</Enabled><Style>Number</Style><Start>1</Start><Increment>1</Increment></Sequence></ToolChestItem>
</BluebeamRevuToolSet>`;
  const set = await parseBtx(xml);
  assert.equal(set.title, 'Architect Review');
  const [cloudPlus, callout, text, bubble] = set.items;
  assert.deepEqual([cloudPlus!.name, cloudPlus!.type, cloudPlus!.tool, cloudPlus!.subject], ['Cloud+', 'cloud', 'cloudPlus', 'Architect']);
  assert.equal(cloudPlus!.template, undefined);
  assert.deepEqual([callout!.name, callout!.type, callout!.style.textColor, callout!.style.stroke], ['Callout', 'callout', '#ff0000', '#ff0000']);
  assert.deepEqual([text!.name, text!.type, text!.style.noBox], ['Text Box', 'text', true]);
  assert.equal(bubble!.type, 'ellipse');
  assert.deepEqual(bubble!.sequence, { start: 1, increment: 1 });
  // Revu's Drawing mode places a copy; Properties mode only matters for tools that have one to place.
  assert.equal(bubble!.mode, 'copy');
  assert.equal(cloudPlus!.mode, undefined);
  const [circle, number] = bubble!.template!;
  // The circle's line is inset by its /RD and half its width (2); the number's box is centred in it,
  // where Revu's <X>/<Y> put it.
  assert.deepEqual(circle!.points, [[2, 2], [36, 36]]);
  assert.deepEqual(number!.points, [[1, 2], [37, 36]]);
  assert.deepEqual([number!.type, number!.text, number!.style.textAlign, number!.style.verticalAlign, number!.style.noBox], ['text', '1', 'center', 'middle', true]);
  assert.ok(circle!.groupId && circle!.groupId === number!.groupId);
});

test('group shapes keep their lines, polygons and text (Revu Construction and Design Symbols)', async () => {
  const child = (type: string, dict: string, x: number, y: number) => `<Child><Type>Bluebeam.PDF.Annotations.${type}</Type><Raw>${hexZ(dict)}</Raw><X>${x}</X><Y>${y}</Y><Index>1</Index></Child>`;
  const tool = (type: string, dict: string, x: number, y: number, children: string) =>
    `<ToolChestItem Version="1"><Name>QRGOYETREOFCJYJO</Name><Type>Bluebeam.PDF.Annotations.${type}</Type><Raw>${hexZ(dict)}</Raw>${children}<X>${x}</X><Y>${y}</Y><Mode>drawing</Mode></ToolChestItem>`;
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<BluebeamRevuToolSet Version="1"><Title>Symbols</Title>
${tool('AnnotationSquare', '<</RD[1 1 1 1]/Subj(Rectangle)/Subtype/Square/Rect[0 0 56 110]/C[1 0 0]/BS<</W 2/S/S>>>>', 1, 1,
  child('AnnotationLine', '<</L[6.5 114.5 60.5 6.5]/Subj(Line)/Subtype/Line/Rect[0 0 67 121]/C[1 0 0]/BS<</W 2/S/S>>>>', 6.5, 6.5) +
    child('AnnotationLine', '<</L[6.5 6.5 60.5 114.5]/Subj(Line)/Subtype/Line/Rect[0 0 67 121]/C[1 0 0]/BS<</W 2/S/S>>>>', 6.5, 6.5))}
${tool('AnnotationFreeText', '<</DA(1 0 0 rg /Helv 15 Tf)/Subj(Text Box)/Subtype/FreeText/Rect[0 0 11 18]/Contents(4)>>', -10, -40,
  child('AnnotationPolygon', '<</Vertices[50 95 5 50 50 5 95 50]/Subj(Polygon)/Subtype/Polygon/Rect[0 0 100 100]/C[1 0 0]>>', 5, 5) +
    child('AnnotationFreeText', '<</DA(1 0 0 rg /Helv 15 Tf)/Subj(Text Box)/Subtype/FreeText/Rect[0 0 11 18]/Contents(2)>>', -69, -40))}
</BluebeamRevuToolSet>`;
  const dropped: Dropped[] = [];
  const set = await parse(xml, defaults, 'T', dropped);
  assert.deepEqual(dropped, []);
  const [blocking, section] = set.items;
  // A box with an X: the lines run corner to corner of the box's outer edge, its own line half its width inside.
  assert.deepEqual(blocking!.template!.map((m) => m.type), ['rect', 'line', 'line']);
  const [box, a, b] = blocking!.template!;
  assert.deepEqual(box!.points, [[7.5, 7.5], [59.5, 113.5]]);
  assert.deepEqual(a!.points, [[6.5, 6.5], [60.5, 114.5]]);
  assert.deepEqual(b!.points, [[6.5, 114.5], [60.5, 6.5]]);
  assert.equal(a!.style.width, 2);
  // A diamond with a number at its left and right points.
  assert.deepEqual(section!.template!.map((m) => [m.type, m.text]), [['text', '4'], ['polygon', undefined], ['text', '2']]);
  const [left, diamond, right] = section!.template!;
  assert.deepEqual(diamond!.points, [[50, 5], [5, 50], [50, 95], [95, 50]]);
  // Each 11 x 18 text box spans [15, 37]-[26, 55] and [74, 37]-[85, 55]. A group's parts are placed
  // as the same annotations read from a PDF are: a text box with no /BS has a 1 pt border, and its
  // box is the inside of that border's centre line, half a point in from its /Rect.
  assert.deepEqual(left!.points, [[15.5, 37.5], [25.5, 54.5]]);
  assert.deepEqual(right!.points, [[74.5, 37.5], [84.5, 54.5]]);
  assert.ok(new Set(section!.template!.map((m) => m.groupId)).size === 1);
});

test('group members we cannot draw are reported by kind', async () => {
  const dropped: Dropped[] = [];
  // A sound has no markup of ours, read from a tool set or from a PDF.
  const xml = `<BluebeamRevuToolSet><Title>T</Title><ToolChestItem><Name>Box</Name><Type>Bluebeam.PDF.Annotations.AnnotationSquare</Type><Raw>${hexZ('<</Subtype/Square/Rect[0 0 10 10]>>')}</Raw><Child><Type>Bluebeam.PDF.Annotations.AnnotationSound</Type><Raw>${hexZ('<</Subtype/Sound/Rect[0 0 10 10]>>')}</Raw><X>0</X><Y>0</Y></Child></ToolChestItem></BluebeamRevuToolSet>`;
  const set = await parse(xml, defaults, 'T', dropped);
  assert.equal(set.items[0]!.template, undefined);
  assert.deepEqual(dropped, [{ item: '1. Box', reason: 'group members not kept: unsupported' }]);
});

const hexBuf = (b: Buffer) => deflateSync(b).toString('hex').toUpperCase();

/** A PDF object with a stream, as Revu stores it inside a resource (then zlib-wrapped by the caller). */
function withStream(dict: string, bytes: Buffer) {
  return Buffer.concat([Buffer.from(`<<${dict}/Length ${bytes.length}>>\nstream\n`, 'latin1'), bytes, Buffer.from('\nendstream', 'latin1')]);
}

const resource = (id: string, body: Buffer) => `<Resources><ID>${hexZ(id)}</ID><Data>${hexBuf(body)}</Data></Resources>`;

/** PNG data URL → raw rows (filter byte + RGBA). */
function pngRows(dataUrl: string): { width: number; height: number; raw: Buffer } {
  const buf = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const idats: Buffer[] = [];
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('ascii', i + 4, i + 8);
    if (type === 'IDAT') idats.push(buf.subarray(i + 8, i + 8 + len));
    i += 12 + len;
    if (type === 'IEND') break;
  }
  return { width, height, raw: inflateSync(Buffer.concat(idats), { maxOutputLength: 64 * 1024 * 1024 }) };
}

test('stamps, images, snapshots and file attachments import with their contents', async () => {
  const red = withStream('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask/BBObjPtr_MASK/DecodeParms<</Predictor 15/Colors 3/Columns 1>>', Buffer.from([0, 255, 0, 0]));
  const mask = withStream('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/DecodeParms<</Predictor 15/Colors 1/Columns 1>>', Buffer.from([0, 128]));
  const green = withStream('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Buffer.from([0, 255, 0]));
  const shot = withStream('/Subtype/Form/Type/XObject/BBox[0 0 10 10]/Matrix[1 0 0 1 0 0]/Resources<</XObject<</Im/BBObjPtr_IMG>>>>', Buffer.from('q 10 0 0 10 0 0 cm /Im Do Q'));
  const approved = withStream('/Subtype/Form/Type/XObject/BBox[0 0 80 20]', Buffer.from('0.2 0.2 0.2 rg (APPROVED) Tj'));
  const spec = Buffer.from('<</Type/Filespec/F(notes.txt)/UF(notes.txt)/EF<</F/BBObjPtr_FILE>>>>');
  const file = withStream('', Buffer.from('hello'));
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<BluebeamRevuToolSet Version="1"><Title>My Tools</Title>
<ToolChestItem Version="1"><Name>CopyItem</Name><Type>Bluebeam.PDF.Annotations.AnnotationBRXStamp</Type><Raw>${hexZ('<</Subtype/Stamp/Name/Approved/Subj(Approved)/C[1 0 0]/Rect[0 0 80 20]/AP<</N/BBObjPtr_STAMP>>>>')}</Raw>${resource('STAMP', approved)}</ToolChestItem>
<ToolChestItem Version="1"><Name>CopyItem</Name><Type>Bluebeam.PDF.Annotations.AnnotationBBImage</Type><Raw>${hexZ('<</Subtype/Square/Subj(Image)/Image/BBObjPtr_PIX/Rect[0 0 40 20]/C[1 0 0]/BS<</W 0>>>>')}</Raw>${resource('PIX', red)}${resource('MASK', mask)}</ToolChestItem>
<ToolChestItem Version="1"><Name>CopyItem</Name><Type>Bluebeam.PDF.Annotations.AnnotationBRXStamp</Type><Raw>${hexZ('<</Subtype/Stamp/IT/StampSnapshot/Subj(Snapshot)/Rect[0 0 10 10]/C[0 0 1]/AP<</N/BBObjPtr_SHOT>>>>')}</Raw>${resource('SHOT', shot)}${resource('IMG', green)}</ToolChestItem>
<ToolChestItem Version="1"><Name>CopyItem</Name><Type>Bluebeam.PDF.Annotations.AnnotationFileAttachment</Type><Raw>${hexZ('<</Subtype/FileAttachment/Name/Paperclip/Subj(File Attachment)/Rect[0 0 7 17]/C[0 0 1]/FS/BBObjPtr_SPEC>>')}</Raw>${resource('SPEC', spec)}${resource('FILE', file)}</ToolChestItem>
${item('Widget', 'Bluebeam.PDF.Annotations.AnnotationSymbol', '<</Subtype/Stamp>>')}
</BluebeamRevuToolSet>`;
  const set = await parseBtx(xml);
  const [stamp, image, snapshot, attachment, symbol] = set.items;
  assert.equal(symbol!.type, null, 'symbols stay unsupported');
  assert.deepEqual(
    [stamp!.type, stamp!.name, stamp!.subject, stamp!.style.stroke, stamp!.style.width, stamp!.template?.[0]?.stamp],
    ['stamp', 'Approved', 'Approved', '#333333', 0, { lines: ['APPROVED'], frame: 'none' }],
  );
  assert.deepEqual(stamp!.template?.[0]?.points, [[0, 0], [80, 20]]);

  assert.equal(image!.type, 'image');
  assert.equal(image!.name, 'Image');
  assert.equal(image!.style.stroke, '#ff0000');
  assert.deepEqual(image!.template?.[0]?.points, [[0, 0], [40, 20]]);
  const pic = pngRows(image!.template?.[0]?.image ?? '');
  assert.deepEqual([pic.width, pic.height], [1, 1]);
  assert.deepEqual([...pic.raw.subarray(1, 5)], [255, 0, 0, 128]);

  assert.equal(snapshot!.type, 'image');
  assert.equal(snapshot!.name, 'Snapshot');
  assert.equal(snapshot!.subject, 'Snapshot');
  const shotPng = pngRows(snapshot!.template?.[0]?.image ?? '');
  assert.deepEqual([shotPng.width, shotPng.height], [40, 40]);
  // Centre pixel of the captured picture (the form paints the green image across the box).
  const mid = 20 * (1 + 40 * 4) + 1 + 20 * 4;
  assert.deepEqual([...shotPng.raw.subarray(mid, mid + 4)], [0, 255, 0, 255]);

  assert.equal(attachment!.type, 'attachment');
  assert.equal(attachment!.name, 'File Attachment');
  assert.equal(attachment!.style.stroke, '#0000ff');
  assert.deepEqual(attachment!.template?.[0]?.points, [[0, 0], [7, 17]]);
  const embedded = attachment!.template?.[0]?.attachment;
  assert.deepEqual(embedded && { name: embedded.name, mime: embedded.mime, size: embedded.size, text: Buffer.from(embedded.data, 'base64').toString() }, { name: 'notes.txt', mime: 'text/plain', size: 5, text: 'hello' });
  assert.equal(set.items.filter((i) => !i.type).length, 1);
});

test('a symbol tool drawn by its appearance places that drawing as a picture; one with none stays unsupported', async () => {
  const form = withStream('/Subtype/Form/Type/XObject/BBox[0 0 20 10]', Buffer.from('0 0 1 RG 1 w 0 0 m 20 10 l S'));
  const xml = `<BluebeamRevuToolSet Version="1"><Title>Symbols</Title>
<ToolChestItem Version="1"><Name>Valve</Name><Type>Bluebeam.PDF.Annotations.AnnotationSymbol</Type><Raw>${hexZ('<</Subtype/Stamp/Subj(Valve)/Rect[0 0 20 10]/AP<</N/BBObjPtr_SYM>>>>')}</Raw>${resource('SYM', form)}</ToolChestItem>
${item('Widget', 'Bluebeam.PDF.Annotations.AnnotationSymbol', '<</Subtype/Stamp>>')}
</BluebeamRevuToolSet>`;
  const dropped: Dropped[] = [];
  const [valve, bare] = (await parse(xml, defaults, 'Symbols', dropped)).items;
  assert.equal(valve!.type, 'image');
  assert.equal(valve!.name, 'Valve');
  const placed = valve!.template?.[0];
  assert.ok(placed && hasVector(placed), 'kept as its vector drawing');
  assert.deepEqual(placed.points, [[0, 0], [20, 10]]);
  assert.equal(bare!.type, null);
  assert.deepEqual(dropped.map((d) => d.item), ['2. Widget']);
});

/** A tool set's hatch tile, as Revu keeps it among the tool's resources: an 18 pt tile scaled by /Matrix. */
const patternResource = (id: string, content: string, matrix: string, size = 18) =>
  resource(id, withStream(`/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 ${size} ${size}]/XStep ${size}/YStep ${size}/Matrix[${matrix}]/Resources<<>>`, Buffer.from(content, 'latin1')));
/** Two lines across an 18 pt tile, a quarter from its top and bottom: the Horizontal hatch. */
const HORIZONTAL = '0 0 1 RG 1 w -1 13.5 m 19.00001 13.5 l -1 4.5 m 19.00001 4.5 l S';

test('a hatched tool and a hatched part of a group read their pattern from the tool set', async () => {
  const part = `<Child><Type>Bluebeam.PDF.Annotations.AnnotationCircle</Type><Raw>${hexZ('<</Subtype/Circle/Rect[30 0 50 20]/C[0 0 0]/Pattern/BBObjPtr_P/PatternName(Horizontal)/PatternColor[1 0 0]>>')}</Raw><X>30</X><Y>0</Y><Index>1</Index></Child>`;
  const dict = '<</Subtype/Square/Rect[0 0 20 20]/C[0 0 0]/IC[1 1 1]/FillOpacity 0.5/Pattern/BBObjPtr_P/PatternName(Horizontal)/PatternColor[0 0 1]>>';
  const xml = `<BluebeamRevuToolSet><Title>T</Title><ToolChestItem Version="1"><Name>Box</Name><Type>Bluebeam.PDF.Annotations.AnnotationSquare</Type><Raw>${hexZ(dict)}</Raw>${patternResource('P', HORIZONTAL, '2 0 0 2 0 0')}${part}<Index>0</Index></ToolChestItem></BluebeamRevuToolSet>`;
  const tool = (await parseBtx(xml)).items[0]!;
  // The 18 pt Horizontal tile under /Matrix scale 2 is 36 pt with 2 pt lines: the 18 pt, 1 pt
  // Horizontal hatch at 200 %. The colours are each part's /PatternColor.
  const hatch = (s: MarkupStyle) => [s.hatch, s.hatchScale, s.hatchColor, s.hatchSpec];
  assert.deepEqual(hatch(tool.style), ['horizontal', 200, '#0000ff', undefined]);
  assert.equal(tool.style.fillOpacity, 0.5);
  assert.deepEqual(hatch(tool.template![1]!.style), ['horizontal', 200, '#ff0000', undefined]);
});

test("a tool set hatch: Revu's own pattern without its stream, and a pattern that is not a Standard one", async () => {
  // Named but with no readable stream: the Standard tile it names, at 100 %.
  const named = item('Named', 'Bluebeam.PDF.Annotations.AnnotationSquare', '<</Subtype/Square/Rect[0 0 20 20]/C[0 0 0]/PatternName(Horizontal)/PatternColor[0 0 0]>>');
  // A 12 pt tile with one 2 pt line 3 pt up from its bottom: drawn as it is, as its own pattern.
  const stripe = `<ToolChestItem Version="1"><Name>Stripe</Name><Type>Bluebeam.PDF.Annotations.AnnotationSquare</Type><Raw>${hexZ('<</Subtype/Square/Rect[0 0 20 20]/C[0 0 0]/Pattern/BBObjPtr_S/PatternName(Stripe)/PatternColor[0 0 0]>>')}</Raw>${patternResource('S', '0 0 1 RG 2 w 0 3 m 12 3 l S', '1 0 0 1 0 0', 12)}<Index>1</Index></ToolChestItem>`;
  const [a, b] = (await parseBtx(`<BluebeamRevuToolSet><Title>T</Title>${named}${stripe}</BluebeamRevuToolSet>`)).items;
  assert.deepEqual([a!.style.hatch, a!.style.hatchScale, a!.style.hatchColor], ['horizontal', undefined, '#000000']);
  assert.equal(b!.style.hatch, customHatchId('Bluebeam', 'Stripe'));
  // Y up in the tile, y up in the unit cell: 3 of 12 is a quarter of the way up, across the cell.
  assert.deepEqual(b!.style.hatchSpec, { scaleX: 1, scaleY: 1, size: 12, lineWidth: 2, elements: [{ type: 'line', x1: 0, y1: 0.25, x2: 1, y2: 0.25 }] });
});

test('a group box keeps /RD as left, top, right, bottom; a sequence numbers only the text that holds a number', async () => {
  const child = (type: string, dict: string, x: number, y: number) => `<Child><Type>Bluebeam.PDF.Annotations.${type}</Type><Raw>${hexZ(dict)}</Raw><X>${x}</X><Y>${y}</Y><Index>1</Index></Child>`;
  const xml = `<BluebeamRevuToolSet Version="1"><Title>T</Title><ToolChestItem Version="1"><Name>QRGOYETREOFCJYJO</Name><Type>Bluebeam.PDF.Annotations.AnnotationSquare</Type><Raw>${hexZ('<</RD[0 6 0 1]/Subtype/Square/Rect[0 0 40 40]>>')}</Raw>${child('AnnotationFreeText', '<</Subtype/FreeText/Rect[0 0 20 10]/Contents(1)>>', 0, -30)}${child('AnnotationFreeText', '<</Subtype/FreeText/Rect[0 0 20 10]/Contents(A101)>>', 0, -5)}<X>0</X><Y>0</Y><Sequence><Enabled>True</Enabled><Start>7</Start><Increment>1</Increment></Sequence></ToolChestItem></BluebeamRevuToolSet>`;
  const [tool] = (await parseBtx(xml)).items;
  const [box, num, title] = tool!.template!;
  // Top inset 6, bottom 1, in page space (y down) where the box's top is y 0, and half the 1 pt line.
  assert.deepEqual(box!.points, [[0.5, 6.5], [39.5, 38.5]]);
  assert.deepEqual([num!.text, title!.text], ['7', 'A101']);
});

test("a tool keeps Revu's Label and Comment columns; a text tool's words show as its comment, a measurement reading does not", async () => {
  const xml = `<BluebeamRevuToolSet Version="1"><Title>T</Title>
${item('Note', 'Bluebeam.PDF.Annotations.AnnotationSquare', '<</Subtype/Square/Subj(Rectangle)/Label(Tile 1)/Contents(Check this)>>')}
${item('Words', 'Bluebeam.PDF.Annotations.AnnotationFreeText', '<</Subtype/FreeText/Subj(Text Box)/Contents(Sample)/DA(0 0 0 rg /Helv 12 Tf)>>')}
${item('Len', 'Bluebeam.PDF.Annotations.AnnotationLine', '<</Subtype/Line/IT/LineDimension/L[0 0 10 0]/Subj(Dimension)/Label()/Contents(50)>>')}
</BluebeamRevuToolSet>`;
  const set = await parseBtx(xml);
  assert.equal(set.items[0]!.markupLabel, 'Tile 1');
  assert.equal(set.items[0]!.comment, 'Check this');
  assert.equal(set.items[1]!.comment, 'Sample');
  assert.equal(set.items[2]!.comment, undefined);
  assert.equal(set.items[2]!.markupLabel, undefined);
});

test('a tool keeps its layer, blend and line style; a sketch to scale is a measurement, not an angle', async () => {
  const xml = `<BluebeamRevuToolSet><Title>T</Title>
${item('Duct', 'Bluebeam.PDF.Annotations.AnnotationPolyline', '<</Subtype/PolyLine/Vertices[0 0 10 10]/Rect[0 0 10 10]/OC(Supply air)/BM/Multiply/LineStyle[false[0 3 -3 0 -3]]/LineStyleName(Flexible duct)>>')}
${item('Box', 'Bluebeam.PDF.Annotations.AnnotationMeasureArea', '<</Subtype/Polygon/IT/RectangleSketchToScale/Vertices[0 0 10 0 10 10 0 10]/Rect[0 0 10 10]>>')}
${item('Turn', 'Bluebeam.PDF.Annotations.AnnotationMeasureAngle', '<</Subtype/PolyLine/IT/PolyLineAngle/Vertices[0 10 0 0 10 0]/Rect[0 0 10 10]>>')}
</BluebeamRevuToolSet>`;
  const [duct, box, turn] = (await parseBtx(xml)).items;
  assert.equal(duct!.layer, 'Supply air');
  assert.equal(duct!.style.blendMode, 'multiply');
  assert.deepEqual(duct!.style.lineStyle, { name: 'Flexible duct', spec: [false, [0, 3, -3, 0, -3]] });
  // "RectangleSketchToScale" ends in "angle" but is an area; PolyLineAngle is an angle.
  assert.equal(box!.type, 'area');
  assert.equal(turn!.type, 'angle');
  assert.equal(box!.layer, undefined);
});

test("a group's arcs, measurements and pictures are kept, each part with its own subject and layer", async () => {
  const child = (type: string, dict: string, x: number, y: number, extra = '') =>
    `<Child><Type>Bluebeam.PDF.Annotations.${type}</Type><Raw>${hexZ(dict)}</Raw><X>${x}</X><Y>${y}</Y><Index>1</Index>${extra}</Child>`;
  const green = withStream('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Buffer.from([0, 255, 0]));
  const measure = Buffer.from('<</Type/Measure/Subtype/RL/R(1 in = 1 ft)/X[<</Type/NumberFormat/U(ft)/C 0.1666667/D 100>>]/D[<</Type/NumberFormat/U(ft)/C 1/D 100>>]/A[<</Type/NumberFormat/U(sq ft)/C 1/D 100>>]>>');
  const xml = `<BluebeamRevuToolSet><Title>T</Title><ToolChestItem Version="1"><Name>QRGOYETREOFCJYJO</Name><Type>Bluebeam.PDF.Annotations.AnnotationSquare</Type><Raw>${hexZ('<</Subtype/Square/Rect[0 0 20 20]/Subj(Grille)/OC(Grilles)>>')}</Raw>${resource('M', measure)}${resource('PIX', green)}${
    child('AnnotationArc', '<</Subtype/Circle/Angle1 0/Angle2 90/Rect[0 0 20 20]/Subj(Swirl)/OC(Swirls)>>', 0, 0) +
    child('AnnotationMeasureArea', '<</Subtype/Polygon/IT/PolygonSketchToScale/Vertices[0 0 20 0 20 20]/Rect[0 0 20 20]/Measure/BBObjPtr_M/Subj(Duct)/OC(Grilles)>>', 0, 0) +
    child('AnnotationBBImage', '<</Subtype/Square/Image/BBObjPtr_PIX/Rect[0 0 10 10]/Subj(Picture)/BS<</W 0>>>>', -25, -5)
  }<X>0</X><Y>0</Y><Mode>drawing</Mode></ToolChestItem></BluebeamRevuToolSet>`;
  const dropped: Dropped[] = [];
  const [tool] = (await parse(xml, defaults, 'T', dropped)).items;
  assert.deepEqual(dropped, []);
  assert.equal(tool!.layer, 'Grilles');
  const parts = tool!.template!;
  assert.deepEqual(
    parts.map((m) => [m.type, m.subject, m.layer]),
    [
      ['rect', 'Grille', 'Grilles'],
      ['ellipticalArc', 'Swirl', 'Swirls'],
      // A sketch to scale with a scale (its /Measure, one of the tool's resources) is an area.
      ['area', 'Duct', 'Grilles'],
      ['image', 'Picture', undefined],
    ],
  );
  // The arc's quarter from 0° (right) to 90° (up), as on the page.
  assert.deepEqual(parts[1]!.arcAngles, [0, 90]);
  // The picture's 10 x 10 box sits 25 right of the group's left edge, its top 5 below the group's
  // top (the 20 high box and arc reach y 20; the picture's top is at 5 + 10 = 15).
  assert.deepEqual(parts[3]!.points, [[25, 5], [35, 15]]);
  assert.ok(parts[3]!.image?.startsWith('data:image/png'));
  assert.equal(new Set(parts.map((m) => m.groupId)).size, 1);
});

test('a text box or callout tool with words places them, in its own box, colours and turn', async () => {
  const xml = `<BluebeamRevuToolSet><Title>T</Title>
${item('Damper', 'Bluebeam.PDF.Annotations.AnnotationFreeText', '<</Subtype/FreeText/Rect[0 0 30 6]/Contents(MAD)/C[1 1 0]/BS<</W 0/S/S>>/DS(font: Helvetica 3pt; color:#000000)>>')}
${item('Drive', 'Bluebeam.PDF.Annotations.AnnotationFreeText', '<</Subtype/FreeText/Rect[0 0 6 30]/TempBBox[0 0 30 6]/Rotation 90/Contents(VSD)/BS<</W 0/S/S>>/DS(font: Helvetica 3pt)>>')}
${item('Blank', 'Bluebeam.PDF.Annotations.AnnotationFreeText', '<</Subtype/FreeText/Rect[0 0 30 6]/C[1 1 0]/BS<</W 0/S/S>>>>')}
</BluebeamRevuToolSet>`;
  const [damper, drive, blank] = (await parseBtx(xml)).items;
  // A text box's /C is its background, as in a PDF.
  assert.equal(damper!.style.fill, '#ffff00');
  assert.deepEqual(damper!.template?.map((m) => [m.type, m.text, m.points, m.style.fontSize]), [['text', 'MAD', [[0, 0], [30, 6]], 3]]);
  // Turned 90° clockwise: its 30 x 6 box (/TempBBox) about the middle of its 6 x 30 /Rect, (3, 15).
  assert.deepEqual(drive!.template?.map((m) => [m.text, m.points, m.rotation]), [['VSD', [[-12, 12], [18, 18]], 90]]);
  // With no words, the tool draws a new text box.
  assert.equal(blank!.template, undefined);
});

test("a single shape saved in Revu's Drawing mode places that shape; in Properties mode it draws a new one", async () => {
  const tool = (name: string, type: string, dict: string, mode: string) =>
    `<ToolChestItem Version="1"><Name>${name}</Name><Type>Bluebeam.PDF.Annotations.${type}</Type><Raw>${hexZ(dict)}</Raw><Index>0</Index><Mode>${mode}</Mode></ToolChestItem>`;
  const triangle = '<</Subtype/Polygon/Vertices[0 0 20 0 10 20]/Rect[0 0 20 20]/C[0 0 1]>>';
  const arrow = '<</Subtype/PolyLine/Vertices[0 10 30 10 30 0]/Rect[0 0 30 10]/C[1 0 0]>>';
  // Revu's Perimeter: an open polyline's length (/IT /PolyLineDimension), as a PDF reads it.
  const run = '<</Subtype/PolyLine/IT/PolyLineDimension/Vertices[0 0 40 0]/Rect[0 0 40 4]/C[0 0 0]>>';
  const set = (mode: string) =>
    parseBtx(`<BluebeamRevuToolSet><Title>T</Title>${tool('Triangle', 'AnnotationPolygon', triangle, mode)}${tool('Arrow', 'AnnotationPolyline', arrow, mode)}${tool('Run', 'AnnotationMeasurePerimeter', run, mode)}</BluebeamRevuToolSet>`);
  const drawing = (await set('drawing')).items;
  assert.deepEqual(drawing.map((t) => [t.type, t.mode, t.template?.map((m) => m.type)]), [['polygon', 'copy', ['polygon']], ['polyline', 'copy', ['polyline']], ['perimeter', 'copy', ['polylength']]]);
  // On the page, y down from the top of each /Rect: the triangle's (0 0) (20 0) (10 20) with its top
  // at y 20 are (0 20) (20 20) (10 0); the polyline's top is y 10.
  assert.deepEqual(drawing[0]!.template![0]!.points, [[0, 20], [20, 20], [10, 0]]);
  assert.deepEqual(drawing[1]!.template![0]!.points, [[0, 0], [30, 0], [30, 10]]);
  assert.deepEqual(drawing[2]!.template![0]!.points, [[0, 4], [40, 4]]);
  assert.deepEqual(drawing.map((t) => t.template![0]!.style.stroke), ['#0000ff', '#ff0000', '#000000']);
  const properties = (await set('properties')).items;
  assert.deepEqual(properties.map((t) => [t.type, t.mode, t.template]), [['polygon', undefined, undefined], ['polyline', undefined, undefined], ['perimeter', undefined, undefined]]);
});

test('a curved single polygon in Drawing mode keeps its curves', async () => {
  // Revu's /Curves: per curved vertex, its index, the handle before it and the handle after it. A
  // triangle (0 10) (40 10) (20 30) whose bottom side bows down: vertex 0's after handle (10 0) and
  // vertex 1's before handle (30 0); their other handles sit on the vertices, so those sides stay
  // straight lines.
  const bowed = '<</Subtype/Polygon/Vertices[0 10 40 10 20 30]/Curves[0 0 10 10 0 1 30 0 40 10]/Rect[0 0 40 30]/C[0 0 0]>>';
  const xml = `<BluebeamRevuToolSet><Title>T</Title><ToolChestItem Version="1"><Name>Bowed</Name><Type>Bluebeam.PDF.Annotations.AnnotationPolygon</Type><Raw>${hexZ(bowed)}</Raw><Index>0</Index><Mode>drawing</Mode></ToolChestItem></BluebeamRevuToolSet>`;
  const [shape] = (await parseBtx(xml)).items[0]!.template!;
  assert.equal(shape!.type, 'polygon');
  // Page y is 30 - y: the vertices are (0 20) (40 20) (20 0), and the bottom side's handles (10 0)
  // and (30 0) are (10 30) and (30 30).
  assert.deepEqual(shape!.points, [[0, 20], [40, 20], [20, 0]]);
  assert.deepEqual(shape!.curves?.[0], [[10, 30], [30, 30]]);
});

test('a measurement resource that points back at itself is resolved once, not expanded without end', async () => {
  // Five dictionaries in the resource, each pointing back at it: followed to the depth limit that
  // is millions of copies from a file of a few hundred bytes.
  const loop = `<<${[0, 1, 2, 3, 4].map((i) => `/K${i}<</Measure/BBObjPtr_M>>`).join('')}>>`;
  const child = `<Child><Type>Bluebeam.PDF.Annotations.AnnotationSquare</Type><Raw>${hexZ('<</Subtype/Square/Rect[0 0 10 10]>>')}</Raw><X>0</X><Y>0</Y></Child>`;
  const xml = `<BluebeamRevuToolSet><Title>T</Title><ToolChestItem><Name>Loop</Name><Type>Bluebeam.PDF.Annotations.AnnotationSquare</Type><Raw>${hexZ('<</Subtype/Square/Rect[0 0 10 10]/Measure/BBObjPtr_M>>')}</Raw>${resource('M', Buffer.from(loop, 'latin1'))}${child}</ToolChestItem></BluebeamRevuToolSet>`;
  const started = Date.now();
  const set = await parseBtx(xml);
  assert.ok(Date.now() - started < 3000, 'reading it takes moments');
  assert.equal(set.items[0]!.template?.length, 2);
});

test('a turned polygon or polyline in a tool is drawn turned: its points turned about the middle of its /Rect', () => {
  const d = (s: string) => parsePdfObject(s) as Parameters<typeof turnedPath>[0];
  // A 10 x 2 bar about (6, 6), turned a quarter clockwise (y up): (x, y) goes to (6 + (y - 6), 6 - (x - 6)).
  const bar = turnedPath(d('<</Subtype/Polygon/Rotation 90/Vertices[1 5 11 5 11 7 1 7]/Rect[0 0 12 12]>>'));
  assert.deepEqual(bar.Vertices, [5, 11, 5, 1, 7, 1, 7, 11]);
  assert.equal(bar.Rotation, undefined);
  // A half turn sends (x, y) to (12 - x, 12 - y), curve handles too (each after its vertex's index).
  const flex = turnedPath(d('<</Subtype/PolyLine/Rotation 180/Vertices[2 6 10 6]/Curves[0 3 8 5 8]/Rect[0 0 12 12]>>'));
  assert.deepEqual(flex.Vertices, [10, 6, 2, 6]);
  assert.deepEqual(flex.Curves, [0, 9, 4, 7, 4]);
  // A whole turn, a line (whose /L Revu keeps turned) and a box are left as they are.
  assert.deepEqual(turnedPath(d('<</Subtype/PolyLine/Rotation 360/Vertices[2 6 10 6]/Rect[0 0 12 12]>>')).Vertices, [2, 6, 10, 6]);
  const line = d('<</Subtype/Line/Rotation 90/L[0 0 12 12]/Rect[0 0 12 12]>>');
  assert.equal(turnedPath(line), line);
});

test('a group with a turned polygon places it turned, as Revu draws it', async () => {
  const child = (dict: string) => `<Child><Type>Bluebeam.PDF.Annotations.AnnotationLine</Type><Raw>${hexZ(dict)}</Raw><X>0</X><Y>0</Y><Index>1</Index></Child>`;
  // A 10 x 2 bar turned upright in a 12 x 12 /Rect, and a line from corner to corner of that /Rect.
  const xml = `<BluebeamRevuToolSet><Title>T</Title><ToolChestItem><Name>Grille</Name><Type>Bluebeam.PDF.Annotations.AnnotationPolygon</Type><Raw>${hexZ('<</Subtype/Polygon/Rotation 90/Vertices[1 5 11 5 11 7 1 7]/Rect[0 0 12 12]/C[1 0 0]/BS<</W 1>>>>')}</Raw>${child('<</Subtype/Line/L[0 0 12 12]/Rect[0 0 12 12]/C[1 0 0]/BS<</W 1>>>>')}<X>0</X><Y>0</Y><Mode>drawing</Mode></ToolChestItem></BluebeamRevuToolSet>`;
  const [grille] = (await parseBtx(xml)).items;
  const bar = grille!.template!.find((m) => m.type === 'polygon')!;
  // Upright: 2 wide and 10 high on the page (y down: user y 11 is page y 1).
  const xs = bar.points.map((p) => p[0]);
  const ys = bar.points.map((p) => p[1]);
  assert.deepEqual([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], [5, 7, 1, 11]);
});

test('a polygon or polyline turned a quarter back, three quarters or an eighth is turned about its /Rect middle, with no -0', () => {
  const d = (s: string) => parsePdfObject(s) as Parameters<typeof turnedPath>[0];
  // The 10 x 2 bar about (6, 6) turned 270 clockwise (y up) sends (x, y) to (6 - (y - 6), 6 + (x - 6)):
  // (1 5) to (7 1), (11 5) to (7 11), (11 7) to (5 11), (1 7) to (5 1).
  const bar = (turn: number) => `<</Subtype/Polygon/Rotation ${turn}/Vertices[1 5 11 5 11 7 1 7]/Rect[0 0 12 12]>>`;
  assert.deepEqual(turnedPath(d(bar(270))).Vertices, [7, 1, 7, 11, 5, 11, 5, 1]);
  // A quarter back is the same turn as three quarters forward.
  assert.deepEqual(turnedPath(d(bar(-90))).Vertices, [7, 1, 7, 11, 5, 11, 5, 1]);
  assert.equal(turnedPath(d(bar(-90))).Rotation, undefined);
  // An eighth: a diamond with corners 4 from its middle (6, 6) lands 4 / sqrt(2) = 2.828427 (to six
  // places) across and down: (10 6) to (8.828427 3.171573), (6 10) to (8.828427 8.828427),
  // (2 6) to (3.171573 8.828427), (6 2) to (3.171573 3.171573).
  const diamond = turnedPath(d('<</Subtype/Polygon/Rotation 45/Vertices[10 6 6 10 2 6 6 2]/Rect[0 0 12 12]>>'));
  assert.deepEqual(diamond.Vertices, [8.828427, 3.171573, 8.828427, 8.828427, 3.171573, 8.828427, 3.171573, 3.171573]);
  // About the origin a quarter turn sends (-6 0) to (0 6) and (6 0) to (0 -6): the tiny rounding
  // error on the zero x is rounded away, and is not left as -0.
  const origin = turnedPath(d('<</Subtype/PolyLine/Rotation 90/Vertices[-6 0 6 0]/Rect[-6 -6 6 6]>>'));
  assert.deepEqual(origin.Vertices, [0, 6, 0, -6]);
});

test('a turned Perimeter (an open polyline length) is placed turned, alone and in a group', async () => {
  const child = (dict: string) => `<Child><Type>Bluebeam.PDF.Annotations.AnnotationLine</Type><Raw>${hexZ(dict)}</Raw><X>0</X><Y>0</Y><Index>1</Index></Child>`;
  // A 10 long run (1 5) to (11 5) in a 12 x 12 /Rect, turned a quarter clockwise about (6, 6): it
  // stands up as (5 11) to (5 1) in user space (the point (x, y) goes to (6 + (y - 6), 6 - (x - 6))),
  // which is (5 1) to (5 11) on the page (y down from 12).
  const run = '<</Subtype/PolyLine/IT/PolyLineDimension/Rotation 90/Vertices[1 5 11 5]/Rect[0 0 12 12]/C[0 0 0]>>';
  const tool = (children: string) =>
    `<BluebeamRevuToolSet><Title>T</Title><ToolChestItem><Name>Run</Name><Type>Bluebeam.PDF.Annotations.AnnotationMeasurePerimeter</Type><Raw>${hexZ(run)}</Raw>${children}<X>0</X><Y>0</Y><Mode>drawing</Mode></ToolChestItem></BluebeamRevuToolSet>`;
  const [alone] = (await parseBtx(tool(''))).items;
  assert.equal(alone!.type, 'perimeter');
  assert.deepEqual(alone!.template!.map((m) => [m.type, m.points]), [['polylength', [[5, 1], [5, 11]]]]);
  // Beside a line from corner to corner of the same /Rect, in a group.
  const [grouped] = (await parseBtx(tool(child('<</Subtype/Line/L[0 0 12 12]/Rect[0 0 12 12]/C[0 0 0]>>')))).items;
  const part = grouped!.template!.find((m) => m.type === 'polylength')!;
  const xs = part.points.map((p) => p[0]);
  const ys = part.points.map((p) => p[1]);
  assert.deepEqual([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], [5, 5, 1, 11]);
});

test("other single shapes (a line, a rectangle) saved in Drawing mode place as saved; in Properties mode they draw new ones", async () => {
  const tool = (name: string, type: string, dict: string, mode: string) =>
    `<ToolChestItem Version="1"><Name>${name}</Name><Type>Bluebeam.PDF.Annotations.${type}</Type><Raw>${hexZ(dict)}</Raw><Index>0</Index><Mode>${mode}</Mode></ToolChestItem>`;
  const line = '<</Subtype/Line/L[0 0 30 10]/Rect[0 0 30 10]/C[1 0 0]>>';
  const box = '<</Subtype/Square/Rect[0 0 20 10]/C[0 0 1]/BS<</W 2>>>>';
  const set = (mode: string) =>
    parseBtx(`<BluebeamRevuToolSet><Title>T</Title>${tool('Line', 'AnnotationLine', line, mode)}${tool('Box', 'AnnotationSquare', box, mode)}</BluebeamRevuToolSet>`);
  const drawing = (await set('drawing')).items;
  assert.deepEqual(drawing.map((t) => [t.type, t.mode, t.template?.map((m) => m.type)]), [['line', 'copy', ['line']], ['rect', 'copy', ['rect']]]);
  // y down from the top of each /Rect: the line from (0 0) to (30 10) with its top at y 10 runs from
  // (0 10) to (30 0); the box's /Rect is (0 0) to (20 10), and its 2 wide stroke sits inside it, so its corners are
  // (1 1) and (19 9).
  assert.deepEqual(drawing[0]!.template![0]!.points, [[0, 10], [30, 0]]);
  assert.deepEqual(drawing[1]!.template![0]!.points, [[1, 1], [19, 9]]);
  assert.deepEqual(drawing.map((t) => t.template![0]!.style.stroke), ['#ff0000', '#0000ff']);
  const properties = (await set('properties')).items;
  assert.deepEqual(properties.map((t) => [t.type, t.mode, t.template]), [['line', undefined, undefined], ['rect', undefined, undefined]]);
});

test('a stamp with a drawing and no wording places the drawing, with no border in its /C (issue 1013)', async () => {
  const drawn = withStream('/Subtype/Form/Type/XObject/BBox[0 0 80 40]', Buffer.from('0 0 1 rg 10 5 60 30 re f'));
  const empty = withStream('/Subtype/Form/Type/XObject/BBox[0 0 80 40]', Buffer.from('q Q'));
  const stamp = (name: string, form: Buffer) =>
    `<ToolChestItem Version="1"><Name>${name}</Name><Type>Bluebeam.PDF.Annotations.AnnotationStamp</Type><Raw>${hexZ('<</Subtype/Stamp/Subj(Logo)/Rect[0 0 80 40]/C[1 0 0]/AP<</N/BBObjPtr_AP>>>>')}</Raw>${resource('AP', form)}<Mode>properties</Mode></ToolChestItem>`;
  const xml = `<BluebeamRevuToolSet Version="1"><Title>T</Title>${stamp('Logo', drawn)}${stamp('Blank', empty)}</BluebeamRevuToolSet>`;
  const [logo, blank] = (await parseBtx(xml)).items;
  const placed = logo!.template![0]!;
  assert.deepEqual([logo!.type, logo!.style.width, logo!.mode, placed.type, placed.style.width], ['image', 0, 'copy', 'image', 0]);
  assert.ok(hasVector(placed), 'kept as its vector drawing');
  assert.deepEqual(placed.points, [[0, 0], [80, 40]]);
  assert.equal(placed.stamp, undefined);
  // Unchanged, it is written back to Revu as the stamp it was.
  assert.deepEqual([logo!.source!.revuType, logo!.source!.type], ['Bluebeam.PDF.Annotations.AnnotationStamp', 'image']);
  // Nothing to draw: the name in a frame, as before.
  assert.deepEqual([blank!.type, blank!.template![0]!.stamp], ['stamp', { lines: ['Logo'], frame: 'rounded' }]);
});
