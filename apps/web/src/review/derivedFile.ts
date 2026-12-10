import { msg } from '@nb/i18n';
import type { Bookmark } from '@nb/markup';
import { exportWithAnnotations, type ExportOptions } from '@nb/markup/export';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFStream, PDFString, type PDFContext, type PDFObject } from 'pdf-lib';
import { openAppending } from '../documents/incremental.ts';
import { RECOVERY_KEY } from '../documents/process.ts';
import { hasSignature } from '../documents/signedBytes.ts';
import { issueInputs, type DraftContents } from './derivedDrafts.ts';

export type { DraftContents } from './derivedDrafts.ts';

/** Issuing the working copy would invalidate its digital signature. */
export class SignedDraftError extends Error {
  constructor() {
    super(msg('This draft is digitally signed, and issuing it would change the file and invalidate the signature. Issue an unsigned working copy instead, or sign after issuing once that is supported.'));
    this.name = 'SignedDraftError';
  }
}

/** Drops every object nothing in the file points to any more, such as a removed annotation. */
function dropUnreferenced(context: PDFContext): void {
  const reached = new Set<PDFRef>();
  const queue: (PDFObject | undefined)[] = Object.values(context.trailerInfo) as (PDFObject | undefined)[];
  while (queue.length) {
    const next = queue.pop();
    if (next instanceof PDFRef) {
      if (reached.has(next)) continue;
      reached.add(next);
      queue.push(context.lookup(next));
    } else if (next instanceof PDFDict) queue.push(...next.values());
    else if (next instanceof PDFArray) queue.push(...next.asArray());
    else if (next instanceof PDFStream) queue.push(next.dict);
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!reached.has(ref)) context.delete(ref);
}

/** The file's own outline, as each item's depth and title in reading order. */
function outlineOfFile(doc: PDFDocument): string[] {
  const out: string[] = [];
  const seen = new Set<PDFDict>();
  const walk = (parent: PDFDict | undefined, depth: number) => {
    let item = parent?.lookupMaybe(PDFName.of('First'), PDFDict);
    while (item && !seen.has(item)) {
      seen.add(item);
      const title = item.lookupMaybe(PDFName.of('Title'), PDFString, PDFHexString)?.decodeText() ?? '';
      out.push(`${depth} ${title.trim()}`);
      walk(item, depth + 1);
      item = item.lookupMaybe(PDFName.of('Next'), PDFDict);
    }
  };
  walk(doc.catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict), 0);
  return out;
}

const outlineOf = (tree: readonly Bookmark[], depth = 0): string[] =>
  tree.flatMap((b) => [`${depth} ${b.title.trim()}`, ...outlineOf(b.children, depth + 1)]);

/**
 * Whether the working copy has anything to write into its file that the file does not already
 * say. Asked of a signed file, which can only be issued byte for byte.
 */
async function hasChangesToWrite(stored: ArrayBuffer, doc: PDFDocument, contents: DraftContents, fonts: Pick<ExportOptions, 'fallbackFont'>): Promise<boolean> {
  const { own, options } = issueInputs(contents, doc.getPageCount());
  // What Unflatten reads must not be sent, and cannot be taken out of a signed file: an appended
  // change would leave the earlier bytes where they are.
  if (doc.catalog.has(PDFName.of(RECOVERY_KEY)) || new TextDecoder('latin1').decode(stored).includes(`/${RECOVERY_KEY}`)) return true;
  if (options.places.length) return true;
  if (Object.values(contents.allSheets()).some((s) => s.source === 'manual' && s.number)) return true;
  if (options.bookmarks && outlineOf(options.bookmarks).join('\n') !== outlineOfFile(doc).join('\n')) return true;

  // The file's page-to-page links are the store's links; the rest of its annotations are markups.
  const marked = new Set(own.map((m) => `${m.pageIndex}:${m.pdfAnnot!.index}`));
  const fileLinks = new Set<string>();
  const annotations: Record<number, number[]> = {};
  for (const [page, indices] of Object.entries(options.imported)) {
    const annots = doc.getPages()[Number(page)]?.node.Annots();
    annotations[Number(page)] = indices.filter((i) => {
      const isLink = annots && i < annots.size() && annots.lookupMaybe(i, PDFDict)?.get(PDFName.of('Subtype')) === PDFName.of('Link');
      if (!isLink || marked.has(`${page}:${i}`)) return true;
      fileLinks.add(`pdf-${page}-${i}`);
      return false;
    });
  }
  const kept = new Set(options.links.filter((l) => l.status === 'accepted').map((l) => l.id));
  if (kept.size !== fileLinks.size || [...fileLinks].some((id) => !kept.has(id))) return true;

  // Appending writes nothing when nothing differs from what the file has.
  const appended = await exportWithAnnotations(stored, own, {
    ...fonts,
    scaleFor: options.scaleFor,
    viewports: options.viewports,
    pageScales: options.pageScales,
    geo: options.geo,
    imported: annotations,
    importedSpaces: options.importedSpaces,
    columns: options.columns,
    statuses: options.statuses,
    open: openAppending,
  });
  return appended.length !== stored.byteLength;
}

/**
 * The file a working copy issues: its PDF as the file tools left it, with the file's own
 * annotations, links, scales, bookmarks and page labels as they now are in the working copy.
 * Markups added on this device are not written. Nothing is carried that the pages no longer use:
 * objects left over from what was removed, and the copy of flattened markups kept for Unflatten.
 *
 * A signed file is issued exactly as it is, or not at all (`SignedDraftError`).
 */
export async function derivedFileBytes(
  stored: ArrayBuffer,
  contents: DraftContents,
  fonts: Pick<ExportOptions, 'fallbackFont'> = {},
): Promise<Uint8Array> {
  const source = await PDFDocument.load(stored, { updateMetadata: false });
  if (hasSignature(new Uint8Array(stored))) {
    if (await hasChangesToWrite(stored, source, contents, fonts)) throw new SignedDraftError();
    return new Uint8Array(stored);
  }
  const { own, options } = issueInputs(contents, source.getPageCount());
  const bytes = await exportWithAnnotations(stored, own, { ...fonts, ...options });
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  doc.catalog.delete(PDFName.of(RECOVERY_KEY));
  // Anything waiting to be written is given its place before what is unused is dropped.
  await doc.flush();
  dropUnreferenced(doc.context);
  return doc.save();
}
