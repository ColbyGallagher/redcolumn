import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from 'pdf-lib';
import type { CustomColumn, Markup, MarkupStatusDef, StoredLink, Viewport } from '@nb/markup';
import { exportWithAnnotations, type ExportOptions } from '@nb/markup/export';
import type { GeoRegion, Scale } from '@nb/measure';
import { copyLayers } from './importedLayers';

/**
 * Page-scoped options needed to annotate an extracted subset of pages without writing markups into
 * the entire source document first.
 */
export interface ExtractAnnotatedOptions {
  scaleFor?: (pageIndex: number) => Scale;
  viewports?: readonly Viewport[];
  links?: readonly StoredLink[];
  imported?: Record<number, number[]>;
  importedSpaces?: Record<number, number[]>;
  pageScales?: Readonly<Record<number, Scale>>;
  geo?: Readonly<Record<number, readonly GeoRegion[]>>;
  columns?: readonly CustomColumn[];
  statuses?: readonly MarkupStatusDef[];
  embedFont?: ExportOptions['embedFont'];
  systemFonts?: ExportOptions['systemFonts'];
  onFontFallback?: ExportOptions['onFontFallback'];
  fallbackFont?: ExportOptions['fallbackFont'];
}

/** Layer names listed in a PDF document's /OCProperties /OCGs array. */
function layerNamesOf(doc: PDFDocument): Set<string> {
  const names = new Set<string>();
  const props = doc.catalog.lookupMaybe(PDFName.of('OCProperties'), PDFDict);
  const ocgs = props?.lookupMaybe(PDFName.of('OCGs'), PDFArray);
  if (!ocgs) return names;
  for (const entry of ocgs.asArray()) {
    const dict = entry instanceof PDFRef ? doc.context.lookupMaybe(entry, PDFDict) : entry instanceof PDFDict ? entry : undefined;
    const name = dict?.lookupMaybe(PDFName.of('Name'), PDFString, PDFHexString)?.decodeText();
    if (name) names.add(name);
  }
  return names;
}

function remapRecord<T>(record: Readonly<Record<number, T>> | undefined, oldToNew: ReadonlyMap<number, number>): Record<number, T> | undefined {
  if (!record) return undefined;
  const out: Record<number, T> = {};
  let any = false;
  for (const [k, v] of Object.entries(record)) {
    const next = oldToNew.get(Number(k));
    if (next === undefined) continue;
    out[next] = v;
    any = true;
  }
  return any ? out : undefined;
}

/**
 * Builds a PDF of `pages` with their markups, layers, scales, viewports, geospatial registrations,
 * links and custom columns, scaling with the extracted pages rather than the whole document.
 *
 * Falls back to `fallback()` (whole-document export then split) when exact equivalence depends on
 * document-wide state:
 * - duplicate page indices in `pages` (ambiguous page-index remap);
 * - any `legend` markup on an extracted page (legends can aggregate markups across all pages and
 *   record the whole document's page count);
 * - an edited imported markup on a moved page with unnamed PDF replies (`pdf-<page>-<index>`);
 * - pre-existing `/BSIAnnotColumns` in the source catalog (preserves deleted-column slots and
 *   column realignment);
 * - a markup on an extracted page assigned to a layer that exists in the source `/OCProperties`
 *   (e.g. hidden or locked) but is not referenced by the extracted pages themselves.
 */
export async function extractAnnotatedPages(
  stored: ArrayBuffer,
  pages: readonly number[],
  markups: readonly Markup[],
  options: ExtractAnnotatedOptions,
  fallback: () => Promise<Uint8Array>,
): Promise<{ bytes: Uint8Array; usedFallback: boolean }> {
  const oldToNew = new Map<number, number>();
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!;
    if (oldToNew.has(p)) return { bytes: await fallback(), usedFallback: true };
    oldToNew.set(p, i);
  }

  const subset = markups.filter((m) => oldToNew.has(m.pageIndex));
  for (const m of subset) {
    if (m.type === 'legend') return { bytes: await fallback(), usedFallback: true };
    if (m.pdfAnnot && oldToNew.get(m.pageIndex) !== m.pageIndex && m.replies?.some((r) => r.id.startsWith('pdf-'))) {
      return { bytes: await fallback(), usedFallback: true };
    }
  }

  const src = await PDFDocument.load(stored, { ignoreEncryption: true, updateMetadata: false });
  const pageCount = src.getPageCount();
  if (pages.some((p) => p < 0 || p >= pageCount)) return { bytes: await fallback(), usedFallback: true };
  if (src.catalog.has(PDFName.of('BSIAnnotColumns'))) return { bytes: await fallback(), usedFallback: true };

  const outDoc = await PDFDocument.create();
  const copies = await outDoc.copyPages(src, [...pages]);
  for (const p of copies) outDoc.addPage(p);
  copyLayers(src, outDoc, pages.map((p, i) => [src.getPage(p), copies[i]!]));

  if (src.catalog.has(PDFName.of('OCProperties'))) {
    const neededLayers = new Set(subset.flatMap((m) => (m.layer ? [m.layer] : [])));
    if (neededLayers.size) {
      const srcLayers = layerNamesOf(src);
      const outLayers = layerNamesOf(outDoc);
      for (const name of neededLayers) {
        if (srcLayers.has(name) && !outLayers.has(name)) return { bytes: await fallback(), usedFallback: true };
      }
    }
  }

  // Save the small extracted subset so exportWithAnnotations runs on a normal PDFDocument (without
  // the incremental-update `open` path, which skips full group-nesting repair).
  const extracted = await outDoc.save();
  const extractedBuf = extracted.buffer.slice(extracted.byteOffset, extracted.byteOffset + extracted.byteLength) as ArrayBuffer;

  const remappedMarkups = subset.map((m) => {
    const next = oldToNew.get(m.pageIndex)!;
    return next === m.pageIndex ? m : { ...m, pageIndex: next };
  });
  const remappedViewports = options.viewports?.flatMap((v) => {
    const next = oldToNew.get(v.pageIndex);
    return next !== undefined ? [{ ...v, pageIndex: next }] : [];
  });
  const remappedLinks = options.links?.flatMap((l) => {
    const pageIndex = oldToNew.get(l.pageIndex);
    const targetPage = oldToNew.get(l.targetPage);
    return pageIndex !== undefined && targetPage !== undefined ? [{ ...l, pageIndex, targetPage }] : [];
  });
  const remappedImported = remapRecord(options.imported, oldToNew);
  const remappedSpaces = remapRecord(options.importedSpaces, oldToNew);
  const remappedScales = remapRecord(options.pageScales, oldToNew);
  const remappedGeo = remapRecord(options.geo, oldToNew);

  const bytes = await exportWithAnnotations(extractedBuf, remappedMarkups, {
    ...(options.embedFont ? { embedFont: options.embedFont } : {}),
    ...(options.systemFonts ? { systemFonts: options.systemFonts } : {}),
    ...(options.onFontFallback ? { onFontFallback: options.onFontFallback } : {}),
    ...(options.fallbackFont ? { fallbackFont: options.fallbackFont } : {}),
    ...(options.scaleFor ? { scaleFor: (i) => options.scaleFor!(pages[i]!) } : {}),
    ...(remappedViewports?.length ? { viewports: remappedViewports } : {}),
    ...(remappedLinks?.length ? { links: remappedLinks } : {}),
    ...(remappedImported ? { imported: remappedImported } : {}),
    ...(remappedSpaces ? { importedSpaces: remappedSpaces } : {}),
    ...(remappedScales ? { pageScales: remappedScales } : {}),
    ...(remappedGeo ? { geo: remappedGeo } : {}),
    ...(options.columns ? { columns: options.columns } : {}),
    ...(options.statuses ? { statuses: options.statuses } : {}),
  });
  return { bytes, usedFallback: false };
}
