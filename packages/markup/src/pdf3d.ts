import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString, PDFHexString, type PDFObject } from 'pdf-lib';

/**
 * Finds the 3D content of a PDF: the U3D or PRC stream of each 3D annotation (PDF 1.6, /Subtype /3D,
 * its /3DD a 3D stream or a 3D reference to one), and the .u3d or .prc files carried by rich media
 * annotations (PDF 2.0 /RichMedia assets). Reading only: nothing in the file changes.
 */
export interface Pdf3dContent {
  /** 1-based page of the annotation. */
  page: number;
  /** The annotation's name (/T or /NM) or the asset's file name, when it has one. */
  name: string | null;
  format: 'U3D' | 'PRC';
  /** The decoded stream. */
  bytes: Uint8Array;
}

/** Above this size the file is not parsed for 3D content. */
const MAX_BYTES = 400 * 1024 * 1024;

const text = (o: PDFObject | undefined): string | null => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : null);

/** U3D and PRC files say what they are in their first bytes; the stream's /Subtype is the fallback. */
function formatOf(bytes: Uint8Array, subtype: string | null): Pdf3dContent['format'] | null {
  if (bytes[0] === 0x55 && bytes[1] === 0x33 && bytes[2] === 0x44 && bytes[3] === 0) return 'U3D';
  if (bytes[0] === 0x50 && bytes[1] === 0x52 && bytes[2] === 0x43) return 'PRC';
  if (subtype === 'U3D' || subtype === 'PRC') return subtype;
  return null;
}

export async function pdf3dContent(bytes: Uint8Array | ArrayBuffer): Promise<Pdf3dContent[]> {
  if (bytes.byteLength > MAX_BYTES) return [];
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch {
    return [];
  }
  const ctx = doc.context;
  const look = <T extends PDFObject>(o: PDFObject | undefined, type: Function & { prototype: T }): T | undefined => {
    const v = o === undefined ? undefined : ctx.lookup(o);
    return v instanceof type ? (v as T) : undefined;
  };
  const out: Pdf3dContent[] = [];
  const seen = new Set<PDFRawStream>();
  const take = (stream: PDFRawStream | undefined, page: number, name: string | null) => {
    if (!stream || seen.has(stream)) return;
    seen.add(stream);
    let data: Uint8Array;
    try {
      data = decodePDFRawStream(stream).decode();
    } catch {
      return;
    }
    const subtype = stream.dict.get(PDFName.of('Subtype'));
    const format = formatOf(data, subtype instanceof PDFName ? subtype.decodeText() : null);
    if (format) out.push({ page, name, format, bytes: data });
  };

  doc.getPages().forEach((page, i) => {
    const annots = look(page.node.get(PDFName.of('Annots')), PDFArray);
    if (!annots) return;
    for (const entry of annots.asArray()) {
      const annot = look(entry, PDFDict);
      const subtype = annot?.get(PDFName.of('Subtype'));
      if (!annot || !(subtype instanceof PDFName)) continue;
      const name = text(annot.get(PDFName.of('T'))) ?? text(annot.get(PDFName.of('NM')));
      if (subtype.decodeText() === '3D') {
        const target = annot.get(PDFName.of('3DD'));
        const direct = look(target, PDFRawStream);
        // A 3D reference dictionary (/Type /3DRef) points at the stream another annotation uses.
        take(direct ?? look(look(target, PDFDict)?.get(PDFName.of('3DD')), PDFRawStream), i + 1, name);
      } else if (subtype.decodeText() === 'RichMedia') {
        const content = look(annot.get(PDFName.of('RichMediaContent')), PDFDict);
        const names = look(look(content?.get(PDFName.of('Assets')), PDFDict)?.get(PDFName.of('Names')), PDFArray)?.asArray() ?? [];
        for (let k = 0; k + 1 < names.length; k += 2) {
          const fileName = text(ctx.lookup(names[k]!)) ?? '';
          if (!/\.(u3d|prc)$/i.test(fileName)) continue;
          const spec = look(names[k + 1], PDFDict);
          const embedded = look(spec?.get(PDFName.of('EF')), PDFDict);
          take(look(embedded?.get(PDFName.of('F')) ?? embedded?.get(PDFName.of('UF')), PDFRawStream), i + 1, fileName);
        }
      }
    }
  });
  return out;
}
