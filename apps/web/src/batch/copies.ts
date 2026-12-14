/**
 * ZIP entry names for Download Copies: characters no file system takes become `-`, and a name used
 * twice gets ` (2)`, ` (3)`… before its extension, so no copy overwrites another when unzipped.
 */
export function uniqueEntryNames<T extends { name: string }>(files: readonly T[]): T[] {
  const used = new Set<string>();
  return files.map((f) => {
    const safe = f.name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'file.pdf';
    const dot = safe.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ''];
    let name = safe;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} (${n})${ext}`;
    used.add(name.toLowerCase());
    return { ...f, name };
  });
}
