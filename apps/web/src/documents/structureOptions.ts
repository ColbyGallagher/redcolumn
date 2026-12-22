import type { Bookmark, Place, StoredLink, Viewport } from '@nb/markup';
import type { ExportOptions } from '@nb/markup/export';

/**
 * The export options that carry a document's structure: its own annotations, hyperlinks, scales,
 * named destinations, page labels and bookmarks. Every writer of the whole file takes them from
 * here, since leaving one out can delete what the file already had.
 */

/** What of a document's store describes its structure. */
export interface StructureSource {
  scaleFor: NonNullable<ExportOptions['scaleFor']>;
  allViewports(): readonly Viewport[];
  allLinks(): readonly StoredLink[];
  importedAnnotations(): Record<number, number[]>;
  importedSpaces(): Record<number, number[]>;
  allScales(): NonNullable<ExportOptions['pageScales']>;
  editedGeo(): NonNullable<ExportOptions['geo']>;
  places(): readonly Place[];
  allSheets(): Readonly<Record<number, { number?: string | null; source?: string }>>;
  outlineImported(): boolean;
  bookmarks(): readonly Bookmark[];
}

export function structureOptions(store: StructureSource, pageCount: number) {
  return {
    scaleFor: (i: number) => store.scaleFor(i),
    viewports: store.allViewports(),
    links: store.allLinks(),
    imported: store.importedAnnotations(),
    importedSpaces: store.importedSpaces(),
    pageScales: store.allScales(),
    geo: store.editedGeo(),
    places: store.places(),
    // Sheet numbers become the PDF's page labels, so other readers show them too.
    pageLabels: Array.from({ length: pageCount }, (_, i) => store.allSheets()[i]?.number || null),
    // Until the file's own outline has been read in, leave it as it is.
    ...(store.outlineImported() ? { bookmarks: store.bookmarks() } : {}),
  } satisfies ExportOptions;
}
