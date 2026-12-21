/**
 * Which file names the desktop app will hand to another program or open without a person having
 * chosen the file (the hot folder, Office conversion). A name that fails here is not used as it is:
 * it could be read as an option (a leading dash), carry control or direction-changing characters,
 * or mean a device or a stream on Windows (CON, NUL, "file.docx:stream").
 */

// Windows ignores spaces between the device name and the dot: "CON .pdf" is the console.
const RESERVED_WINDOWS = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9]|lpt[0-9]) *(\..*)?$/i;
/** The superscript digits Windows also reserves (COM¹, LPT²). */
const RESERVED_SUPERSCRIPT = /^(com|lpt)[¹²³] *(\..*)?$/i;
const FORBIDDEN = /[\\/:*?"<>|]/;
const FORBIDDEN_ALL = /[\\/:*?"<>|]/g;
const MAX_NAME = 255;
/** Bytes a name may take in a folder (Linux and macOS count bytes, Windows counts UTF-16 units: both limits are kept). */
const MAX_NAME_BYTES = 255;

/** Control characters, and the characters that reverse or reorder the text a person reads. */
function isControl(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x200e || code === 0x200f || code === 0x2028 || code === 0x2029 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff;
}
const hasControl = (text: string): boolean => [...text].some((ch) => isControl(ch.codePointAt(0)!));
const withoutControl = (text: string): string => [...text].map((ch) => (isControl(ch.codePointAt(0)!) ? '_' : ch)).join('');
const reserved = (name: string): boolean => RESERVED_WINDOWS.test(name) || RESERVED_SUPERSCRIPT.test(name);

/** Why `name` is not used as it is, or null when it is fine to use. */
export function unsafeFileName(name: string): string | null {
  if (name.length === 0 || name === '.' || name === '..') return 'empty name';
  if (name.length > MAX_NAME) return 'name too long';
  if (hasControl(name)) return 'control characters';
  if (FORBIDDEN.test(name)) return 'characters not allowed in a file name';
  if (name.startsWith('-')) return 'starts with a dash';
  if (/[ .]$/.test(name)) return 'ends with a dot or space';
  if (reserved(name)) return 'reserved name';
  return null;
}

/** `name` made safe: bad characters become "_", a leading dash or reserved name gets "_" in front, the length is kept. */
export function safeFileName(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
  const clean = (s: string) => withoutControl(s).replace(FORBIDDEN_ALL, '_');
  const safeExt = clean(ext).replace(/[ .]+$/, '');
  // Cut to the length, then strip what the cut left at the end: a name may not end in a dot or space.
  const fit = (text: string) => {
    // Whole characters only (never half a surrogate pair), within both the UTF-16 and the UTF-8 limit.
    let units = 0;
    let bytes = 0;
    let kept = '';
    for (const ch of text) {
      units += ch.length;
      bytes += Buffer.byteLength(ch);
      if (units > MAX_NAME - safeExt.length || bytes > MAX_NAME_BYTES - Buffer.byteLength(safeExt)) break;
      kept += ch;
    }
    return kept.replace(/[ .]+$/, '');
  };
  let base = fit(clean(name.slice(0, name.length - ext.length)).replace(/^-+/, (dashes) => '_'.repeat(dashes.length)));
  if (!base || base === '.' || base === '..') base = 'file';
  if (reserved(base + safeExt)) base = fit(`_${base}`);
  return base + safeExt;
}

/**
 * `name` for the nth try: "name", then "name (2).ext", "name (3).ext" ... The name is shortened
 * before the number is added, so the result never goes over the length a file name may have.
 */
export function numberedName(name: string, n: number): string {
  if (n <= 1) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
  const suffix = ` (${n})${ext}`;
  const stem = [...name.slice(0, name.length - ext.length)];
  const fits = () => {
    const full = stem.join('') + suffix;
    return full.length <= MAX_NAME && Buffer.byteLength(full) <= MAX_NAME_BYTES;
  };
  while (stem.length > 1 && !fits()) stem.pop();
  return stem.join('') + suffix;
}

/** True when `candidate` is `dir` itself or inside it, once both are resolved: no `..` or absolute name gets out. */
export function isInside(dir: string, candidate: string, pathApi: { resolve(...p: string[]): string; relative(a: string, b: string): string; isAbsolute(p: string): boolean }): boolean {
  const relative = pathApi.relative(pathApi.resolve(dir), pathApi.resolve(candidate));
  return relative === '' || (relative.split(/[\\/]/)[0] !== '..' && !pathApi.isAbsolute(relative));
}
