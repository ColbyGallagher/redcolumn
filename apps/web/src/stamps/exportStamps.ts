import { serializeStampLibrary, stampToPdf, type StampDef } from '@nb/markup';

/** A stamp's name as a file name: characters no file name can hold left out. */
export function stampFileName(name: string): string {
  const safe = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/[. ]+$/, '')
    .trim();
  // i18n-ignore: a file name, not shown as interface text
  return safe || 'Stamp';
}

/** One stamp as a stamp PDF, for Bluebeam Revu's Import Stamp, Acrobat's custom stamps or another RedColumn. */
export async function exportStampPdf(def: StampDef): Promise<{ name: string; blob: Blob }> {
  const bytes = await stampToPdf(def);
  return { name: `${stampFileName(def.name)}.pdf`, blob: new Blob([bytes as BlobPart], { type: 'application/pdf' }) };
}

/** The profile's own stamps as a stamp library file. */
export function exportStampLibrary(stamps: readonly StampDef[]): { name: string; blob: Blob } {
  // i18n-ignore: a file name, not shown as interface text
  return { name: 'RedColumn Stamps.json', blob: new Blob([serializeStampLibrary(stamps)], { type: 'application/json' }) };
}
