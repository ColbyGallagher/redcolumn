/**
 * Which file names the desktop app will hand to another program or open without a person having
 * chosen the file (the hot folder, Office conversion). A name that fails here is not used as it is:
 * it could be read as an option (a leading dash), carry control or direction-changing characters,
 * or mean a device or a stream on Windows (CON, NUL, "file.docx:stream").
 */

const RESERVED_WINDOWS = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9]|lpt[0-9])(\..*)?$/i;
/** The superscript digits Windows also reserves (COM¹, LPT²). */
const RESERVED_SUPERSCRIPT = /^(com|lpt)[¹²³](\..*)?$/i;
const FORBIDDEN = /[\\/:*?"<>|]/;
const FORBIDDEN_ALL = /[\\/:*?"<>|]/g;
const MAX_NAME = 255;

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
  let base = clean(name.slice(0, name.length - ext.length))
    .replace(/[ .]+$/, '')
    .replace(/^-+/, (dashes) => '_'.repeat(dashes.length));
  const safeExt = clean(ext).replace(/[ .]+$/, '');
  if (!base || base === '.' || base === '..') base = 'file';
  if (reserved(base + safeExt)) base = `_${base}`;
  base = base.slice(0, MAX_NAME - safeExt.length);
  return base + safeExt;
}

/** True when `candidate` is `dir` itself or inside it, once both are resolved: no `..` or absolute name gets out. */
export function isInside(dir: string, candidate: string, pathApi: { resolve(...p: string[]): string; relative(a: string, b: string): string; isAbsolute(p: string): boolean }): boolean {
  const relative = pathApi.relative(pathApi.resolve(dir), pathApi.resolve(candidate));
  return relative === '' || (relative.split(/[\\/]/)[0] !== '..' && !pathApi.isAbsolute(relative));
}
