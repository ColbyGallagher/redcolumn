import fontkit from '@pdf-lib/fontkit';
import { msg } from '@nb/i18n';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, type PDFObject } from 'pdf-lib';

export interface PdfAResult {
  bytes: Uint8Array;
  /** What was changed or removed to meet PDF/A-2b, to tell the user. */
  changes: string[];
  /** What still breaks PDF/A-2b; when there is any, the file is not marked as PDF/A. */
  blocking: string[];
}

/** Bold and italic, from a font name's style part (`Helvetica-BoldOblique`, `Arial,BoldItalic`, `TimesNewRomanPS-ItalicMT`). */
const styleOf = (rest: string) => ({ bold: /bold/i.test(rest), italic: /italic|oblique/i.test(rest) });

/**
 * The standard font a font name stands for (`Helvetica-Bold`), when the Liberation fonts match it:
 * Helvetica and Arial, Times and Times New Roman, Courier and Courier New. Symbol and ZapfDingbats
 * have no stand-in. A subset prefix (`ABCDEF+`) is ignored.
 */
export function standardFontOf(baseFont: string): string | null {
  const name = baseFont.replace(/^[A-Z]{6}\+/, '');
  const m = /^(Helvetica|Arial(?:MT)?|Times(?:-Roman|NewRoman(?:PS)?(?:MT)?)?|Courier(?:New(?:PS)?(?:MT)?)?)(?:$|[-,])(.*)$/i.exec(name);
  if (!m) return null;
  // Other styles (Narrow, Black, Light, Condensed, ...) have widths the Liberation fonts do not match.
  if (!/^(?:(?:Roman|Regular|Normal|Bold|Italic|Oblique|MT|PS|Std)[-,]?)*$/i.test(m[2] ?? '')) return null;
  const family = /^helv|^arial/i.test(m[1]!) ? 'Helvetica' : /^times/i.test(m[1]!) ? 'Times' : 'Courier';
  const { bold, italic } = styleOf(m[2] ?? '');
  if (family === 'Times') return bold && italic ? 'Times-BoldItalic' : bold ? 'Times-Bold' : italic ? 'Times-Italic' : 'Times-Roman';
  const slant = family === 'Helvetica' || family === 'Courier' ? 'Oblique' : 'Italic';
  return bold && italic ? `${family}-Bold${slant}` : bold ? `${family}-Bold` : italic ? `${family}-${slant}` : family;
}

/** ASCII's glyph names from space (32) to asciitilde (126), as StandardEncoding and WinAnsi name them (but 39 and 96, below). */
const ASCII_NAMES = 'space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore grave a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde'.split(' ');

/**
 * StandardEncoding where it differs from WinAnsi (ISO 32000-1, Annex D.2): code → glyph name and
 * character. It is a standard font's encoding when its dictionary names none (ISO 32000-1, 9.6.6.1).
 * Codes StandardEncoding leaves undefined keep WinAnsi's character.
 */
const STANDARD_ENCODING: Record<number, [string, number]> = {
  0x27: ['quoteright', 0x2019], 0x60: ['quoteleft', 0x2018], 0xa4: ['fraction', 0x2044], 0xa6: ['florin', 0x192], 0xa8: ['currency', 0xa4],
  0xa9: ['quotesingle', 0x27], 0xaa: ['quotedblleft', 0x201c], 0xac: ['guilsinglleft', 0x2039], 0xad: ['guilsinglright', 0x203a],
  0xae: ['fi', 0xfb01], 0xaf: ['fl', 0xfb02], 0xb1: ['endash', 0x2013], 0xb2: ['dagger', 0x2020], 0xb3: ['daggerdbl', 0x2021],
  0xb4: ['periodcentered', 0xb7], 0xb7: ['bullet', 0x2022], 0xb8: ['quotesinglbase', 0x201a], 0xb9: ['quotedblbase', 0x201e],
  0xba: ['quotedblright', 0x201d], 0xbc: ['ellipsis', 0x2026], 0xbd: ['perthousand', 0x2030], 0xc1: ['grave', 0x60], 0xc2: ['acute', 0xb4],
  0xc3: ['circumflex', 0x2c6], 0xc4: ['tilde', 0x2dc], 0xc5: ['macron', 0xaf], 0xc6: ['breve', 0x2d8], 0xc7: ['dotaccent', 0x2d9],
  0xc8: ['dieresis', 0xa8], 0xca: ['ring', 0x2da], 0xcb: ['cedilla', 0xb8], 0xcd: ['hungarumlaut', 0x2dd], 0xce: ['ogonek', 0x2db],
  0xcf: ['caron', 0x2c7], 0xd0: ['emdash', 0x2014], 0xe1: ['AE', 0xc6], 0xe3: ['ordfeminine', 0xaa], 0xe8: ['Lslash', 0x141],
  0xe9: ['Oslash', 0xd8], 0xea: ['OE', 0x152], 0xeb: ['ordmasculine', 0xba], 0xf1: ['ae', 0xe6], 0xf5: ['dotlessi', 0x131],
  0xf8: ['lslash', 0x142], 0xf9: ['oslash', 0xf8], 0xfa: ['oe', 0x153], 0xfb: ['germandbls', 0xdf],
};

/** The character a glyph name stands for: ASCII and StandardEncoding's names, and `uniXXXX`; null for others. */
function glyphChar(name: string): number | null {
  const ascii = ASCII_NAMES.indexOf(name);
  if (ascii >= 0) return 32 + ascii;
  for (const [n, cp] of Object.values(STANDARD_ENCODING)) if (n === name) return cp;
  const uni = /^uni([0-9A-F]{4})$/.exec(name);
  return uni ? parseInt(uni[1]!, 16) : null;
}

/**
 * Makes a simple font that names a standard font carry `file` (a TrueType font with the same widths)
 * instead: a TrueType font with its widths and descriptor read from the file, so the text draws as
 * it did. Its encoding stays the same characters: WinAnsi or MacRoman as it was, and a font with
 * none (StandardEncoding) gets WinAnsi with Differences where StandardEncoding differs (its curly
 * quotes at 39 and 96, ...). False if the file cannot be read, or the encoding names a glyph this
 * cannot place.
 */
function embedStandardFont(doc: PDFDocument, font: PDFDict, file: Uint8Array, programs: Map<string, PDFRef>, standard: string): boolean {
  type Glyph = { advanceWidth: number };
  type Face = { unitsPerEm: number; postscriptName: string; italicAngle: number; ascent: number; descent: number; capHeight: number; bbox: { minX: number; minY: number; maxX: number; maxY: number }; glyphForCodePoint(cp: number): Glyph; hasGlyphForCodePoint(cp: number): boolean; post?: { isFixedPitch?: number } };
  let face: Face;
  try {
    face = fontkit.create(file) as unknown as Face;
  } catch {
    return false;
  }
  const ctx = doc.context;
  const em = (v: number) => Math.round((v * 1000) / face.unitsPerEm);
  // The encoding as it reads now: its base (none means StandardEncoding) and its Differences.
  const enc = font.lookup(PDFName.of('Encoding'));
  const baseName = enc instanceof PDFDict ? enc.lookup(PDFName.of('BaseEncoding')) : enc;
  // Another named encoding (MacExpertEncoding, ...) cannot be placed here.
  if (baseName !== undefined && baseName !== PDFName.of('MacRomanEncoding') && baseName !== PDFName.of('WinAnsiEncoding') && baseName !== PDFName.of('StandardEncoding')) return false;
  const base = baseName === PDFName.of('MacRomanEncoding') ? 'MacRomanEncoding' : baseName === PDFName.of('WinAnsiEncoding') ? 'WinAnsiEncoding' : 'StandardEncoding';
  const differences = new Map<number, string>();
  if (base === 'StandardEncoding') for (const [code, [n]] of Object.entries(STANDARD_ENCODING)) differences.set(Number(code), n);
  const diffs = enc instanceof PDFDict ? enc.lookup(PDFName.of('Differences')) : undefined;
  if (diffs instanceof PDFArray) {
    let code = 0;
    for (const x of diffs.asArray()) {
      if (x instanceof PDFNumber) code = x.asNumber();
      else if (x instanceof PDFName) differences.set(code++, x.decodeText());
    }
  }
  // Codes 32 to 255 as the base reads them (StandardEncoding as WinAnsi, then its differences).
  const decoder = new TextDecoder(base === 'MacRomanEncoding' ? 'macintosh' : 'windows-1252');
  const widths: number[] = [];
  for (let code = 32; code <= 255; code++) {
    const named = differences.get(code);
    const cp = named === undefined ? decoder.decode(Uint8Array.of(code)).codePointAt(0)! : glyphChar(named);
    if (cp === null) return false;
    widths.push(face.hasGlyphForCodePoint(cp) ? em(face.glyphForCodePoint(cp).advanceWidth) : 0);
  }
  const name = face.postscriptName;
  const italic = face.italicAngle !== 0;
  // Non-symbolic (32), plus fixed pitch (1), serif (2) and italic (64).
  const flags = 32 | (face.post?.isFixedPitch ? 1 : 0) | (/serif/i.test(name) ? 2 : 0) | (italic ? 64 : 0);
  // One font file per standard font, shared by every font dictionary naming it.
  let program = programs.get(standard);
  if (!program) {
    program = ctx.register(ctx.flateStream(file, { Length1: file.length }));
    programs.set(standard, program);
  }
  const descriptor = ctx.obj({
    Type: 'FontDescriptor',
    FontName: name,
    Flags: flags,
    FontBBox: [em(face.bbox.minX), em(face.bbox.minY), em(face.bbox.maxX), em(face.bbox.maxY)],
    ItalicAngle: face.italicAngle,
    Ascent: em(face.ascent),
    Descent: em(face.descent),
    CapHeight: em(face.capHeight),
    StemV: /bold/i.test(name) ? 120 : 80,
    FontFile2: program,
  });
  font.set(PDFName.of('Subtype'), PDFName.of('TrueType'));
  font.set(PDFName.of('BaseFont'), PDFName.of(name));
  font.set(PDFName.of('FirstChar'), PDFNumber.of(32));
  font.set(PDFName.of('LastChar'), PDFNumber.of(255));
  font.set(PDFName.of('Widths'), ctx.obj(widths));
  font.set(PDFName.of('FontDescriptor'), ctx.register(descriptor));
  // PDF/A wants a non-symbolic TrueType font on WinAnsi or MacRoman, with any Differences on top.
  const kept = base === 'StandardEncoding' ? 'WinAnsiEncoding' : base;
  const list: (number | PDFName)[] = [];
  for (const [code, n] of [...differences].sort((a, b) => a[0] - b[0])) list.push(code, PDFName.of(n));
  font.set(PDFName.of('Encoding'), list.length ? ctx.obj({ Type: 'Encoding', BaseEncoding: kept, Differences: list }) : PDFName.of(kept));
  return true;
}

/**
 * Archive as PDF/A-2b: the document with what the standard asks for added (an sRGB output intent,
 * XMP metadata identifying it as PDF/A-2b and matching the document information, a file ID) and
 * what it forbids removed or fixed (JavaScript, launch actions, attached files, the NeedAppearances
 * flag; annotations set to print, hidden ones left out). Problems it cannot fix here (fonts the
 * drawing does not embed, annotations without an appearance) are listed as blocking, and then the
 * file is not marked as PDF/A: it would not pass a validator.
 */
export async function archiveAsPdfA(
  bytes: ArrayBuffer | Uint8Array,
  title: string,
  options: {
    /**
     * The font file standing in for one of the standard fonts (`Helvetica-Bold`, `Times-Roman`,
     * `Courier`, ...): one with the same widths (Liberation). With it, a drawing that names the
     * standard fonts without embedding them gets them embedded.
     */
    standardFont?: (name: string) => Promise<Uint8Array | null>;
  } = {},
): Promise<PdfAResult> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  if (doc.isEncrypted) throw new Error('Remove the password first (Document › Security): PDF/A files cannot be encrypted.');
  const ctx = doc.context;
  const changes: string[] = [];
  const blocking: string[] = [];
  const now = new Date();

  // Document information, and the same in XMP.
  if (!doc.getTitle()) doc.setTitle(title);
  doc.setProducer('redcolumn');
  doc.setModificationDate(now);
  if (!doc.getCreationDate()) doc.setCreationDate(now);

  // The output intent: colours are sRGB.
  const icc = ctx.stream(srgbProfile(), { N: 3 });
  const intent = ctx.obj({ Type: 'OutputIntent', S: 'GTS_PDFA1', OutputConditionIdentifier: PDFString.of('sRGB IEC61966-2.1'), Info: PDFString.of('sRGB IEC61966-2.1'), DestOutputProfile: ctx.register(icc) });
  doc.catalog.set(PDFName.of('OutputIntents'), ctx.obj([ctx.register(intent)]));

  // A file identifier.
  if (!ctx.trailerInfo.ID) {
    const id = PDFHexString.of([...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));
    ctx.trailerInfo.ID = ctx.obj([id, id]);
  }

  // No JavaScript or launching other programs.
  let scripts = 0;
  doc.catalog.delete(PDFName.of('AA'));
  const names = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  if (names?.has(PDFName.of('JavaScript'))) {
    names.delete(PDFName.of('JavaScript'));
    scripts++;
  }
  const badAction = (a: PDFObject | undefined) => {
    const dict = a instanceof PDFRef ? ctx.lookupMaybe(a, PDFDict) : a instanceof PDFDict ? a : undefined;
    const s = dict?.get(PDFName.of('S'))?.toString();
    return s === '/JavaScript' || s === '/Launch' || s === '/Sound' || s === '/Movie' || s === '/ResetForm' || s === '/ImportData';
  };
  if (badAction(doc.catalog.get(PDFName.of('OpenAction')))) {
    doc.catalog.delete(PDFName.of('OpenAction'));
    scripts++;
  }
  const acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (acro) {
    acro.delete(PDFName.of('NeedAppearances'));
    acro.delete(PDFName.of('XFA'));
  }

  // Annotations: printed, visible, with appearances; no scripts. Hidden ones are left out: the
  // archive shows what the reader saw rather than revealing them.
  let printed = 0;
  let hidden = 0;
  let media = 0;
  let attachments = 0;
  let noAppearance = 0;
  for (const page of doc.getPages()) {
    page.node.delete(PDFName.of('AA'));
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    for (let i = annots ? annots.size() - 1 : -1; i >= 0; i--) {
      const a = annots!.lookupMaybe(i, PDFDict);
      if (!a) continue;
      const subtype = a.get(PDFName.of('Subtype'))?.toString();
      if (subtype === '/FileAttachment') {
        annots!.remove(i);
        attachments++;
        continue;
      }
      if (subtype === '/Movie' || subtype === '/Sound' || subtype === '/Screen' || subtype === '/3D') {
        annots!.remove(i);
        media++;
        continue;
      }
      // Pop-ups need no flags: they open from their markup.
      if (subtype !== '/Popup') {
        const f = a.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0;
        // Hidden or NoView: not shown, so not archived.
        if (f & (2 | 32)) {
          annots!.remove(i);
          hidden++;
          continue;
        }
        // Print on; Invisible and ToggleNoView off.
        const next = (f | 4) & ~(1 | 256);
        if (next !== f) {
          a.set(PDFName.of('F'), PDFNumber.of(next));
          if (!(f & 4)) printed++;
        }
      }
      if (badAction(a.get(PDFName.of('A')))) {
        a.delete(PDFName.of('A'));
        scripts++;
      }
      a.delete(PDFName.of('AA'));
      if (subtype !== '/Popup' && subtype !== '/Link' && !a.has(PDFName.of('AP')) && (a.lookupMaybe(PDFName.of('Rect'), PDFArray)?.asArray() ?? []).some((n) => n instanceof PDFNumber && n.asNumber() !== 0)) noAppearance++;
    }
  }
  if (noAppearance) blocking.push(`${noAppearance} annotation${noAppearance === 1 ? ' has' : 's have'} no appearance, so readers could draw ${noAppearance === 1 ? 'it' : 'them'} differently.`);
  if (names?.has(PDFName.of('EmbeddedFiles'))) {
    names.delete(PDFName.of('EmbeddedFiles'));
    attachments++;
  }

  // Fonts must be embedded, except those only used for invisible text (OCR's text layer).
  const ocrOnly = invisibleTextFonts(doc);
  const unembedded = new Set<string>();
  let substituted = 0;
  const programs = new Map<string, PDFRef>();
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || obj.get(PDFName.of('Type')) !== PDFName.of('Font')) continue;
    const sub = obj.get(PDFName.of('Subtype'))?.toString();
    if (sub === '/Type3' || sub === '/Type0' || ocrOnly.has(ref)) continue;
    // Standard fonts stand in for simple fonts only; a CID font keeps blocking.
    const simple = sub === '/Type1' || sub === '/TrueType' || sub === '/MMType1';
    const fd = obj.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict);
    const embedded = fd && (fd.has(PDFName.of('FontFile')) || fd.has(PDFName.of('FontFile2')) || fd.has(PDFName.of('FontFile3')));
    if (embedded) continue;
    const name = obj.get(PDFName.of('BaseFont'))?.toString().slice(1) ?? 'unnamed';
    const standard = simple ? standardFontOf(name) : null;
    const file = standard && options.standardFont ? await options.standardFont(standard).catch(() => null) : null;
    if (file && embedStandardFont(doc, obj, file, programs, standard!)) substituted++;
    else unembedded.add(name);
  }
  if (substituted) changes.push(msg('Embedded {count, plural, one {# standard font} other {# standard fonts}} (Helvetica, Times, Courier) as the Liberation fonts, which have the same widths.', { count: substituted }));
  if (unembedded.size)
    blocking.push(`The drawing uses fonts it does not embed: ${[...unembedded].sort().join(', ')}. Re-create the PDF from its source (e.g. plot it again from CAD) with fonts embedded.`);
  if (scripts) changes.push(`Removed ${scripts} script or launch action${scripts === 1 ? '' : 's'}.`);
  if (hidden) changes.push(`Left out ${hidden} hidden annotation${hidden === 1 ? '' : 's'}.`);
  if (printed) changes.push(`Set ${printed} annotation${printed === 1 ? '' : 's'} that only showed on screen to print as well.`);
  if (attachments) changes.push(`Removed ${attachments} attached file${attachments === 1 ? '' : 's'} (PDF/A-2b does not allow them).`);
  if (media) changes.push(`Removed ${media} sound, video or 3D annotation${media === 1 ? '' : 's'}.`);

  // XMP metadata matching the document information; it names the file PDF/A only when it is.
  const xmp = xmpPacket({
    pdfa: !blocking.length,
    title: doc.getTitle() ?? title,
    author: doc.getAuthor(),
    subject: doc.getSubject(),
    keywords: doc.getKeywords(),
    creator: doc.getCreator(),
    producer: 'redcolumn',
    created: doc.getCreationDate() ?? now,
    modified: now,
  });
  const metadata = ctx.stream(new TextEncoder().encode(xmp), { Type: 'Metadata', Subtype: 'XML' });
  doc.catalog.set(PDFName.of('Metadata'), ctx.register(metadata));

  // PDF/A-2 allows object streams and cross-reference streams; the header says 1.7.
  const out = await doc.save({ useObjectStreams: true });
  return { bytes: withHeader(out), changes, blocking };
}

/**
 * Fonts used only under the OCR text layer's resource names (NBOCR…, see ocr.ts), which draw
 * nothing (render mode 3), so PDF/A does not need them embedded.
 */
function invisibleTextFonts(doc: PDFDocument): Set<PDFRef> {
  const ocr = new Set<PDFRef>();
  const other = new Set<PDFRef>();
  const scan = (resources: PDFDict | undefined) => {
    const fonts = resources?.lookupMaybe(PDFName.of('Font'), PDFDict);
    if (!fonts) return;
    for (const [name, value] of fonts.entries()) if (value instanceof PDFRef) (name.decodeText().startsWith('NBOCR') ? ocr : other).add(value);
  };
  for (const page of doc.getPages()) scan(page.node.Resources());
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFDict ? obj : obj instanceof PDFStream ? obj.dict : undefined;
    if (dict && dict.get(PDFName.of('Type')) !== PDFName.of('Page')) scan(dict.lookupMaybe(PDFName.of('Resources'), PDFDict));
  }
  for (const ref of other) ocr.delete(ref);
  return ocr;
}

/** The file with a %PDF-1.7 header and the binary comment line PDF/A asks for. */
function withHeader(bytes: Uint8Array): Uint8Array {
  const text = new TextDecoder('latin1').decode(bytes.subarray(0, 32));
  const nl = text.indexOf('\n');
  if (!text.startsWith('%PDF-') || nl < 0) return bytes;
  // pdf-lib already writes a binary comment on the second line; only the version changes.
  const head = new TextEncoder().encode('%PDF-1.7');
  const out = bytes.slice();
  if (text.slice(0, 8).length === head.length) out.set(head, 0);
  return out;
}

const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function xmpPacket(i: { pdfa: boolean; title: string; author?: string; subject?: string; keywords?: string; creator?: string; producer: string; created: Date; modified: Date }): string {
  return `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
${i.pdfa ? '<pdfaid:part>2</pdfaid:part>\n<pdfaid:conformance>B</pdfaid:conformance>\n' : ''}<dc:format>application/pdf</dc:format>
<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${x(i.title)}</rdf:li></rdf:Alt></dc:title>
${i.author ? `<dc:creator><rdf:Seq><rdf:li>${x(i.author)}</rdf:li></rdf:Seq></dc:creator>\n` : ''}${i.subject ? `<dc:description><rdf:Alt><rdf:li xml:lang="x-default">${x(i.subject)}</rdf:li></rdf:Alt></dc:description>\n` : ''}${i.keywords ? `<pdf:Keywords>${x(i.keywords)}</pdf:Keywords>\n` : ''}<pdf:Producer>${x(i.producer)}</pdf:Producer>
${i.creator ? `<xmp:CreatorTool>${x(i.creator)}</xmp:CreatorTool>\n` : ''}<xmp:CreateDate>${iso(i.created)}</xmp:CreateDate>
<xmp:ModifyDate>${iso(i.modified)}</xmp:ModifyDate>
<xmp:MetadataDate>${iso(i.modified)}</xmp:MetadataDate>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
}

/**
 * A small ICC v2 display profile for sRGB: D50 white point, the sRGB primaries (Bradford-adapted
 * to D50) and a 2.2 gamma curve, enough for an output intent.
 */
export function srgbProfile(): Uint8Array {
  const s15 = (v: number) => Math.round(v * 65536) | 0;
  const tags: { sig: string; data: number[] }[] = [];
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const xyz = (X: number, Y: number, Z: number) => [...ascii('XYZ '), 0, 0, 0, 0, ...u32(s15(X)), ...u32(s15(Y)), ...u32(s15(Z))];
  const desc = (text: string) => [...ascii('desc'), 0, 0, 0, 0, ...u32(text.length + 1), ...ascii(text), 0, ...new Array(11).fill(0), ...new Array(67).fill(0)];
  const curve = [...ascii('curv'), 0, 0, 0, 0, ...u32(1), 2, 51, 0, 0]; // gamma 2.2 as u8Fixed8 (0x0233)
  tags.push({ sig: 'desc', data: desc('sRGB IEC61966-2.1') });
  tags.push({ sig: 'cprt', data: [...ascii('text'), 0, 0, 0, 0, ...ascii('No copyright, use freely'), 0] });
  tags.push({ sig: 'wtpt', data: xyz(0.9642, 1.0, 0.8249) });
  tags.push({ sig: 'rXYZ', data: xyz(0.4361, 0.2225, 0.0139) });
  tags.push({ sig: 'gXYZ', data: xyz(0.3851, 0.7169, 0.0971) });
  tags.push({ sig: 'bXYZ', data: xyz(0.1431, 0.0606, 0.7141) });
  tags.push({ sig: 'rTRC', data: curve });
  tags.push({ sig: 'gTRC', data: curve });
  tags.push({ sig: 'bTRC', data: curve });
  const tableSize = 4 + tags.length * 12;
  let offset = 128 + tableSize;
  const table: number[] = [...u32(tags.length)];
  const body: number[] = [];
  for (const t of tags) {
    while (offset % 4) {
      body.push(0);
      offset++;
    }
    table.push(...ascii(t.sig), ...u32(offset), ...u32(t.data.length));
    body.push(...t.data);
    offset += t.data.length;
  }
  while (offset % 4) {
    body.push(0);
    offset++;
  }
  const header = [
    ...u32(offset),
    ...ascii('none'),
    2, 0x10, 0, 0, // version 2.1
    ...ascii('mntr'),
    ...ascii('RGB '),
    ...ascii('XYZ '),
    ...new Array(12).fill(0), // date
    ...ascii('acsp'),
    ...ascii('APPL'),
    0, 0, 0, 0, // flags
    0, 0, 0, 0, // manufacturer
    0, 0, 0, 0, // model
    0, 0, 0, 0, 0, 0, 0, 0, // attributes
    0, 0, 0, 0, // rendering intent: perceptual
    ...u32(s15(0.9642)), ...u32(s15(1.0)), ...u32(s15(0.8249)), // illuminant D50
    0, 0, 0, 0, // creator
  ];
  while (header.length < 128) header.push(0);
  return new Uint8Array([...header, ...table, ...body]);
}

/** Whether a PDF declares itself PDF/A (its XMP names a pdfaid part). */
export async function pdfaPart(bytes: ArrayBuffer | Uint8Array): Promise<string | null> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const meta = doc.catalog.lookupMaybe(PDFName.of('Metadata'), PDFStream);
  if (!(meta instanceof PDFRawStream)) return null;
  const text = new TextDecoder().decode(meta.contents);
  const part = /<pdfaid:part>(\d)<\/pdfaid:part>/.exec(text)?.[1] ?? /pdfaid:part="(\d)"/.exec(text)?.[1];
  const conf = /<pdfaid:conformance>([ABU])<\/pdfaid:conformance>/.exec(text)?.[1] ?? /pdfaid:conformance="([ABU])"/.exec(text)?.[1] ?? '';
  return part ? `PDF/A-${part}${conf.toLowerCase()}` : null;
}
