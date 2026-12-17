import { PdfEngine } from '@nb/pdf-core';
import { detectSheets, type PageText } from '@nb/sheets';
import { suggestionsFromSheets } from './sheetMatch.ts';
import type { SheetSuggestion } from './upload.ts';

/**
 * Reads the sheet numbers on each page of a PDF in the browser, for the server to propose which
 * earlier sheets a new revision's pages continue. A file that cannot be read gives none: the
 * server then proposes from page positions and sizes alone.
 */
export async function readSheetSuggestions(file: Blob, signal?: AbortSignal): Promise<SheetSuggestion[]> {
  signal?.throwIfAborted();
  const engine = new PdfEngine();
  try {
    const doc = await engine.open(await file.arrayBuffer());
    try {
      const pages: PageText[] = [];
      for (let i = 0; i < doc.pages.length; i++) {
        signal?.throwIfAborted();
        const size = doc.pages[i]!;
        pages.push({ width: size.width, height: size.height, words: await doc.text(i) });
      }
      return suggestionsFromSheets(detectSheets(pages));
    } finally {
      await doc.close().catch(() => {});
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    return [];
  } finally {
    engine.terminate();
  }
}
