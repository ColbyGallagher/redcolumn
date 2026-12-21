/** One entry name: no control or reserved characters, no trailing dots or spaces (Windows drops them), never empty, `.` or `..`. */
function safeName(name: string): string {
  const safe = name.replace(/[\x00-\x1f\x7f\\/:*?"<>|]+/g, '-').trim().replace(/[. ]+$/, '');
  if (!safe || safe === '.' || safe === '..') return 'file.pdf';
  // Windows reserves device names, with or without an extension (CON, nul.pdf, COM1.tar.gz).
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(\.|$)/i.test(safe) ? `_${safe}` : safe;
}

/**
 * ZIP entry names for Download Copies: characters no file system takes become `-`, and a name used
 * twice gets ` (2)`, ` (3)`… before its extension, so no copy overwrites another when unzipped.
 */
export function uniqueEntryNames<T extends { name: string }>(files: readonly T[]): T[] {
  const used = new Set<string>();
  return files.map((f) => {
    const safe = safeName(f.name);
    const dot = safe.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ''];
    let name = safe;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} (${n})${ext}`;
    used.add(name.toLowerCase());
    return { ...f, name };
  });
}
