import { msg } from '@nb/i18n';
import { parseStampLibrary, type StampDef } from '@nb/markup';
import { updateWorkspace } from '../workspace/profiles';
import { commitPictureStamps, isImageFile, isLibraryFile, stampFromImage } from './pictureStamp';
import { importRevuStamps } from './revuStamps';

export { STAMP_FILE_ACCEPT } from './pictureStamp';

/**
 * Stamps from library files, each with a new id, added to the active profile's library. A stamp
 * replaces one of the same name, as an imported stamp PDF does; the last of a name in the files wins.
 */
async function importStampLibraries(files: File[]): Promise<{ added: StampDef[]; failed: string[] }> {
  const read: StampDef[] = [];
  const failed: string[] = [];
  for (const f of files) {
    try {
      const { stamps, failed: bad } = parseStampLibrary(await f.text());
      read.push(...stamps.map((s) => ({ ...s, id: crypto.randomUUID() })));
      for (const name of bad) failed.push(msg('{file}: the stamp “{name}” could not be read', { file: f.name, name }));
    } catch (err) {
      failed.push(`${f.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const byName = new Map<string, StampDef>();
  for (const s of read) byName.set(s.name, s);
  const added = [...byName.values()];
  if (!added.length) return { added, failed };
  const saved = updateWorkspace((w) => ({ ...w, stamps: [...w.stamps.filter((s) => !byName.has(s.name)), ...added] }));
  if (!saved) return { added: [], failed: [...failed, msg('The stamps were not saved: the browser has no room left for stamps. Delete some stamps and try again.')] };
  return { added, failed };
}

/** Imports stamp PDFs, pictures and stamp library files into the active profile's library. */
export async function importStampFiles(files: File[]): Promise<{ added: StampDef[]; failed: string[] }> {
  const libraries = files.filter(isLibraryFile);
  const pictures = files.filter((f) => !isLibraryFile(f) && isImageFile(f));
  const pdfs = files.filter((f) => !isLibraryFile(f) && !isImageFile(f));
  const added: StampDef[] = [];
  const failed: string[] = [];
  const made: StampDef[] = [];
  for (const f of pictures) {
    try {
      made.push(await stampFromImage(f));
    } catch (err) {
      failed.push(`${f.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (made.length) {
    const r = commitPictureStamps(made, updateWorkspace);
    if (r.saved) added.push(...r.added);
    else failed.push('The pictures were not saved: the browser has no room left for stamps. Delete some stamps and try again.');
  }
  if (pdfs.length) {
    const r = await importRevuStamps(pdfs);
    added.push(...r.added);
    failed.push(...r.failed);
  }
  if (libraries.length) {
    const r = await importStampLibraries(libraries);
    added.push(...r.added);
    failed.push(...r.failed);
  }
  return { added, failed };
}
