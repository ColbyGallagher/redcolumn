import type { Markup, Viewport } from '@nb/markup';
import { exportWithAnnotations, type ExportOptions } from '@nb/markup/export';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFStream, type PDFContext, type PDFObject } from 'pdf-lib';
import { RECOVERY_KEY } from '../documents/process.ts';
import { fileOwnMarkups } from './derivedDrafts.ts';

/** What of a working copy's markups matters to the file it issues. */
export interface DraftContents {
  all(): readonly Markup[];
  importedAnnotations(): Record<number, number[]>;
  importedSpaces(): Record<number, number[]>;
  scaleFor: NonNullable<ExportOptions['scaleFor']>;
  allViewports(): readonly Viewport[];
  columnSet(): { columns: NonNullable<ExportOptions['columns']>; statuses: NonNullable<ExportOptions['statuses']> };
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

/**
 * The file a working copy issues: its PDF as the file tools left it, with the file's own
 * annotations as they now are in the working copy. Markups added on this device are not written.
 * Nothing is carried that the pages no longer use: objects left over from what was removed, and
 * the copy of flattened markups kept for Unflatten.
 */
export async function derivedFileBytes(
  stored: ArrayBuffer,
  contents: DraftContents,
  fonts: Pick<ExportOptions, 'fallbackFont'> = {},
): Promise<Uint8Array> {
  const imported = contents.importedAnnotations();
  const importedSpaces = contents.importedSpaces();
  let bytes: ArrayBuffer | Uint8Array = stored;
  if (Object.keys(imported).length || Object.keys(importedSpaces).length) {
    const own = fileOwnMarkups(contents.all(), imported, importedSpaces);
    const { columns, statuses } = contents.columnSet();
    bytes = await exportWithAnnotations(stored, own, {
      ...fonts,
      imported,
      importedSpaces,
      scaleFor: contents.scaleFor,
      viewports: contents.allViewports(),
      statuses,
      // Columns of this device's profile stay here unless the file's own markups use them.
      columns: own.some((m) => m.fields && Object.keys(m.fields).length) ? columns : [],
    });
  }
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  doc.catalog.delete(PDFName.of(RECOVERY_KEY));
  // Anything waiting to be written is given its place before what is unused is dropped.
  await doc.flush();
  dropUnreferenced(doc.context);
  return doc.save();
}
