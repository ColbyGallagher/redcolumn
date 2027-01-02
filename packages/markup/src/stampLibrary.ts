import type { StampArt, StampArtText, StampDef, StampField, StampOption } from './stamp';
import type { ToolSequence } from './toolchest';
import { MAX_STAMP_IMAGE_BYTES } from './stampImage';

/**
 * A stamp library file: RedColumn's own stamps as JSON, to share them with other machines and other
 * people. It comes from outside, so everything in it is checked before it is used.
 */

export const STAMP_LIBRARY_FORMAT = 'redcolumn-stamps';
export const STAMP_LIBRARY_VERSION = 1;

/** Most stamps read from one file. */
export const MAX_LIBRARY_STAMPS = 500;
/** Longest library file read, in characters. */
export const MAX_LIBRARY_CHARS = 64 * 1024 * 1024;

/** Longest name, label or line, and most lines, texts, fields, boxes and choices in one stamp. */
const MAX_NAME = 256;
const MAX_TEXT = 1024;
const MAX_LINES = 50;
const MAX_TEXTS = 100;
const MAX_FIELDS = 50;
const MAX_OPTIONS = 50;
const MAX_CHOICES = 200;

const COLOR = /^#[0-9a-f]{6}$/i;
const IMAGE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const num = (v: unknown, min: number, max: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);
const color = (v: unknown): string | null => (typeof v === 'string' && COLOR.test(v) ? v.toLowerCase() : null);

function artText(raw: unknown): StampArtText | null {
  if (!isRecord(raw)) return null;
  const text = str(raw.text, MAX_TEXT);
  // Fractions of the box: a text may hang over its edge a little, not far.
  const x = num(raw.x, -1, 2);
  const y = num(raw.y, -1, 2);
  const w = num(raw.w, 0, 3);
  const h = num(raw.h, 0, 3);
  const size = num(raw.size, 0, 3);
  const c = color(raw.color);
  const align = raw.align === 'left' || raw.align === 'center' || raw.align === 'right' ? raw.align : null;
  if (text === null || x === null || y === null || w === null || h === null || size === null || !c || !align) return null;
  return { text, x, y, w, h, size, color: c, bold: raw.bold === true, italic: raw.italic === true, align };
}

function art(raw: unknown): StampArt | null {
  if (!isRecord(raw)) return null;
  const image = typeof raw.image === 'string' && raw.image.length <= MAX_STAMP_IMAGE_BYTES && IMAGE.test(raw.image) ? raw.image : null;
  const aspect = num(raw.aspect, 0.01, 100);
  if (!image || aspect === null || !Array.isArray(raw.texts) || raw.texts.length > MAX_TEXTS) return null;
  const texts = raw.texts.map(artText);
  if (texts.some((t) => !t)) return null;
  return { image, aspect, texts: texts as StampArtText[] };
}

function sequence(raw: unknown): ToolSequence | null {
  if (!isRecord(raw)) return null;
  const start = num(raw.start, 0, 999_999_999);
  const increment = num(raw.increment, 1, 999_999);
  if (start === null || increment === null || !Number.isInteger(start) || !Number.isInteger(increment)) return null;
  const out: ToolSequence = { start, increment };
  for (const key of ['prefix', 'suffix'] as const) {
    if (raw[key] === undefined) continue;
    const text = str(raw[key], 40);
    if (text === null) return null;
    if (text) out[key] = text;
  }
  if (raw.digits !== undefined) {
    const digits = num(raw.digits, 1, 12);
    if (digits === null || !Number.isInteger(digits)) return null;
    if (digits > 1) out.digits = digits;
  }
  return out;
}

function option(raw: unknown): StampOption | null {
  if (!isRecord(raw)) return null;
  const label = str(raw.label, MAX_NAME);
  if (label === null) return null;
  const out: StampOption = { label };
  if (raw.color !== undefined) {
    const c = color(raw.color);
    if (!c) return null;
    out.color = c;
  }
  if (isRecord(raw.sets)) {
    const sets: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.sets).slice(0, MAX_FIELDS)) {
      const value = str(v, MAX_TEXT);
      if (k.length <= MAX_NAME && value !== null) sets[k] = value;
    }
    if (Object.keys(sets).length) out.sets = sets;
  }
  return out;
}

function field(raw: unknown): StampField | null {
  if (!isRecord(raw)) return null;
  const id = str(raw.id, MAX_NAME);
  const label = str(raw.label, MAX_NAME);
  const kind = raw.kind === 'choice' || raw.kind === 'text' ? raw.kind : null;
  if (!id?.trim() || label === null || !kind) return null;
  const out: StampField = { id, label, kind };
  if (raw.value !== undefined) {
    const value = str(raw.value, MAX_TEXT);
    if (value === null) return null;
    out.value = value;
  }
  if (kind === 'choice') {
    if (!Array.isArray(raw.options) || raw.options.length > MAX_OPTIONS) return null;
    const options = raw.options.map(option);
    if (options.some((o) => !o)) return null;
    out.options = options as StampOption[];
  } else if (raw.choices !== undefined) {
    if (!Array.isArray(raw.choices) || raw.choices.length > MAX_CHOICES) return null;
    const choices = raw.choices.map((c) => str(c, MAX_TEXT));
    if (choices.some((c) => c === null)) return null;
    out.choices = choices as string[];
    if (raw.editable === true) out.editable = true;
  }
  return out;
}

/**
 * A stamp read from outside (a library file, a stamp PDF), checked field by field: what is not part
 * of a stamp is dropped, and a stamp with anything wrong in it (a colour that is not #rrggbb, a
 * picture that is not a PNG or JPEG, too many lines) is refused (null). Never built in.
 */
export function sanitizeStampDef(raw: unknown): StampDef | null {
  if (!isRecord(raw)) return null;
  const id = str(raw.id, MAX_NAME);
  const name = str(raw.name, MAX_NAME)?.trim();
  const c = color(raw.color);
  const frame = raw.frame === 'rounded' || raw.frame === 'box' || raw.frame === 'none' ? raw.frame : null;
  if (!name || !c || !frame || !Array.isArray(raw.lines) || raw.lines.length > MAX_LINES) return null;
  const lines = raw.lines.map((l) => str(l, MAX_TEXT));
  if (lines.some((l) => l === null)) return null;
  const out: StampDef = { id: id?.trim() ? id : '', name, lines: lines as string[], color: c, frame };
  if (raw.art !== undefined) {
    const a = art(raw.art);
    if (!a) return null;
    out.art = a;
  }
  if (raw.fields !== undefined) {
    if (!Array.isArray(raw.fields) || raw.fields.length > MAX_FIELDS) return null;
    const fields = raw.fields.map(field);
    if (fields.some((f) => !f)) return null;
    const ids = new Set<string>();
    for (const f of fields as StampField[]) {
      if (ids.has(f.id)) return null;
      ids.add(f.id);
    }
    // What a box fills in is kept only for fields the stamp has.
    for (const f of fields as StampField[]) {
      for (const o of f.options ?? []) {
        if (!o.sets) continue;
        const sets = Object.fromEntries(Object.entries(o.sets).filter(([k]) => ids.has(k) && k !== f.id));
        if (Object.keys(sets).length) o.sets = sets;
        else delete o.sets;
      }
    }
    if (fields.length) out.fields = fields as StampField[];
  }
  if (raw.sequence !== undefined) {
    const s = sequence(raw.sequence);
    if (!s) return null;
    out.sequence = s;
  }
  return out;
}

/** A stamp as written to a file: its definition, without whether it is built in. */
function exported(s: StampDef): StampDef {
  const { builtIn: _builtIn, ...rest } = s;
  return structuredClone(rest);
}

/** Stamps as a library file. */
export function serializeStampLibrary(stamps: readonly StampDef[]): string {
  return JSON.stringify({ format: STAMP_LIBRARY_FORMAT, version: STAMP_LIBRARY_VERSION, stamps: stamps.map(exported) }, null, 2);
}

/**
 * The stamps in a library file. Throws when it is not one (or is from a later version); a stamp in
 * it that fails the checks is left out and named in `failed`.
 */
export function parseStampLibrary(text: string): { stamps: StampDef[]; failed: string[] } {
  if (text.length > MAX_LIBRARY_CHARS) throw new Error('This stamp library file is too large.');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('This is not a stamp library file.');
  }
  if (!isRecord(data) || data.format !== STAMP_LIBRARY_FORMAT || !Array.isArray(data.stamps)) throw new Error('This is not a stamp library file.');
  if (data.version !== STAMP_LIBRARY_VERSION) throw new Error(typeof data.version === 'number' && data.version > STAMP_LIBRARY_VERSION ? 'This stamp library file is from a newer version of RedColumn.' : 'This is not a stamp library file.');
  if (data.stamps.length > MAX_LIBRARY_STAMPS) throw new Error(`A stamp library file holds at most ${MAX_LIBRARY_STAMPS} stamps.`);
  const stamps: StampDef[] = [];
  const failed: string[] = [];
  data.stamps.forEach((raw, i) => {
    const s = sanitizeStampDef(raw);
    if (s) stamps.push(s);
    else failed.push(isRecord(raw) && typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, MAX_NAME) : `Stamp ${i + 1}`);
  });
  return { stamps, failed };
}
