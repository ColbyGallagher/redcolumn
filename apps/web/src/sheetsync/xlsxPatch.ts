import { columnName, crc32, sheetLinks, sheetRules, type SheetSpec } from './xlsx';
import { decodeXml, partName, scanXml, workbookParts, XlsxReadError, zipEntries, type ZipEntry } from './xlsxRead';
import { escapeRegExp, msg } from '@nb/i18n';

/**
 * Changes a few things in a workbook someone else made, and keeps the rest of it byte for byte:
 * other sheets, formulas, formatting, charts and pictures. Used where Excel itself cannot write
 * the cells (it is not installed, or the browser): Quantity Link's cells, and a Sync to Excel
 * sheet in a workbook the person has added sheets to.
 *
 * Only the parts that change are rewritten; every other part of the zip is copied as it was
 * (still compressed). A cell written here keeps its formatting. Formulas elsewhere that use it
 * are worked out again when the workbook is next opened (`fullCalcOnLoad`).
 */

export type PatchValue = string | number | null;

/** A workbook this cannot change safely; the message says why, in words for the person. */
export class XlsxPatchError extends Error {}

const enc = new TextEncoder();

const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const WORKSHEET_TYPE = `${NS_REL}/worksheet`;
const WORKSHEET_CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';

/** Text safe inside XML: control characters other than tab and line breaks dropped, markup escaped. */
function esc(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Element text escaped, quotes left as they are (as in a formula). */
const escText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 1-based column number of `B` (2), `AA` (27). */
export function colNumber(letters: string): number {
  return [...letters.toUpperCase()].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0);
}

export function colLetters(n: number): string {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

/** `B4` → column 2, row 4. */
export function splitRef(ref: string): { col: number; row: number } {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref);
  if (!m) throw new XlsxPatchError(`“${ref}” is not a cell address.`);
  const row = Number(m[2]);
  if (row < 1) throw new XlsxPatchError(`“${ref}” is not a cell address.`);
  return { col: colNumber(m[1]!), row };
}

/** The last row and column a sheet has. */
export const MAX_ROW = 1_048_576;
const MAX_COL = 16_384;

/**
 * A reference (`B4`, `A1:C9`, `2:5`) with its rows moved by `shift`. As Excel does it, the end of a
 * range stays on the sheet. A cell, or a whole range, moved past the last row is what `tooFar` is
 * thrown for; without it (where the cursor is, say) it stays on the last row.
 */
function moveRows(ref: string, shift: (row: number) => number, tooFar?: () => Error): string {
  let first = Infinity;
  const out = ref.replace(/(^|:)(\$?(?:([A-Z]{1,3})\$?)?)(\d+)/g, (whole, sep: string, col: string, letters: string | undefined, row: string) => {
    // Past the last row or column it is a name (`TAX2000000`), not a cell.
    if (Number(row) > MAX_ROW || (letters && colNumber(letters) > MAX_COL)) return whole;
    const next = shift(Number(row));
    first = Math.min(first, next);
    return `${sep}${col}${Math.min(next, MAX_ROW)}`;
  });
  if (tooFar && first !== Infinity && first > MAX_ROW) throw tooFar();
  return out;
}

/** One end of a range: a cell, or for a whole-column (C:C) or whole-row (1:5) range only the part it names. */
function rangeEnd(ref: string): { col?: number; row?: number } {
  if (/^\$?[A-Za-z]{1,3}$/.test(ref)) return { col: colNumber(ref.replace('$', '')) };
  if (/^\$?\d+$/.test(ref)) return { row: Number(ref.replace('$', '')) };
  return splitRef(ref);
}

/** The attributes of one start tag. */
function attrsOf(tag: string): Record<string, string> {
  let out: Record<string, string> = {};
  scanXml(tag.endsWith('/>') || tag.endsWith('>') ? tag : `${escapeRegExp(tag)}>`, { open: (_n, a) => void (out = a) });
  return out;
}

/** The tag with one attribute set (or removed, for null), the rest left as written. */
function setAttr(tag: string, name: string, value: string | null): string {
  const re = new RegExp(`\\s${escapeRegExp(name)}\\s*=\\s*("[^"]*"|'[^']*')`);
  const without = tag.replace(re, '');
  if (value === null) return without;
  const end = without.endsWith('/>') ? without.length - 2 : without.length - 1;
  return `${without.slice(0, end).trimEnd()} ${name}="${esc(value)}"${without.slice(end)}`;
}

interface SheetEntry {
  name: string;
  part: string;
}

interface Row {
  r: number;
  /** The row's start tag, or the whole empty row. */
  open: string;
  /** The cells between the tags, as written. */
  body: string;
  empty: boolean;
}

interface Cell {
  col: number;
  xml: string;
}

/**
 * True when every `<` in the XML starts a tag that ends, with its quotes closed, before the next `<`
 * (comments and the declaration too), and start and end tags pair up. Read in one pass.
 *
 * The patterns in this file (CELL, ROW, formulas, merged cells, validations) look for an element's
 * end from its start tag. On XML like this each look stops at its own element, so together they
 * read the text a bounded number of times, as long as each takes a whole element name and an element
 * closed in its own tag (`<rowBreaks/>`) for what it is, with no search for an end. On damaged XML (an end tag missing, a `<` inside a tag)
 * each could start over from every tag and take quadratic time, so a part like that is refused
 * before any of them runs. Excel, LibreOffice and this file all write XML that passes.
 */
export function tagsPaired(xml: string): boolean {
  const open: string[] = [];
  let i = 0;
  for (;;) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) return open.length === 0;
    const next = xml.indexOf('<', lt + 1);
    const before = (end: number) => end >= 0 && (next < 0 || end < next);
    if (xml.startsWith('<!--', lt) || xml.startsWith('<?', lt)) {
      const mark = xml[lt + 1] === '!' ? '-->' : '?>';
      const end = xml.indexOf(mark, lt + 2);
      if (!before(end)) return false;
      i = end + mark.length;
      continue;
    }
    let j = lt + 1;
    let quote = '';
    for (; j < xml.length && j !== next; j++) {
      const ch = xml[j]!;
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
    }
    if (xml[j] !== '>') return false;
    const closing = xml[lt + 1] === '/';
    let k = lt + (closing ? 2 : 1);
    const nameStart = k;
    while (k < j && !SPACE_OR_SLASH.test(xml[k]!)) k++;
    const name = xml.slice(nameStart, k);
    if (!name) return false;
    if (closing) {
      if (open.pop() !== name) return false;
    } else if (xml[j - 1] !== '/') open.push(name);
    i = j + 1;
  }
}
const SPACE_OR_SLASH = /[\s/]/;

const CELL = /<(?:\w+:)?c(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*?(?:\/>|>[\s\S]*?<\/(?:\w+:)?c>)/g;
const ROW = /<(?:\w+:)?row(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*?(?:\/>|>[\s\S]*?<\/(?:\w+:)?row>)/g;

function parseRows(sheetData: string): Row[] {
  const rows: Row[] = [];
  for (const m of sheetData.matchAll(ROW)) {
    const whole = m[0];
    const gt = whole.indexOf('>');
    const empty = whole[gt - 1] === '/';
    const open = whole.slice(0, gt + 1);
    const r = Number(attrsOf(open).r);
    if (!Number.isInteger(r) || r < 1) throw new XlsxPatchError('This workbook has rows without numbers, so it cannot be changed safely. Open it in Excel and save it again.');
    rows.push({ r, open, empty, body: empty ? '' : whole.slice(gt + 1, whole.lastIndexOf('</')) });
  }
  return rows;
}

function parseCells(body: string): Cell[] {
  const cells: Cell[] = [];
  for (const m of body.matchAll(CELL)) {
    const gt = m[0].indexOf('>');
    const ref = attrsOf(m[0].slice(0, gt + 1)).r;
    if (!ref) throw new XlsxPatchError('This workbook has cells without addresses, so it cannot be changed safely. Open it in Excel and save it again.');
    cells.push({ col: splitRef(ref).col, xml: m[0] });
  }
  return cells;
}

/** The cell's style, `s="3"`, kept when its value is replaced. */
function styleOf(xml: string | undefined): string | null {
  if (!xml) return null;
  return attrsOf(xml.slice(0, xml.indexOf('>') + 1)).s ?? null;
}

function cellXml(p: string, ref: string, value: PatchValue, style: string | null): string {
  const s = style ? ` s="${esc(style)}"` : '';
  if (value === null || value === '') return `<${p}c r="${ref}"${s}/>`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new XlsxPatchError(`${ref} cannot hold that number.`);
    return `<${p}c r="${ref}"${s}><${p}v>${String(value)}</${p}v></${p}c>`;
  }
  const space = /^\s|\s$|\n/.test(value) ? ' xml:space="preserve"' : '';
  // Excel reads _xHHHH_ as one character: the underscore of text that only looks like that is escaped itself.
  value = value.replace(/_(?=x[0-9a-fA-F]{4}_)/g, '_x005F_');
  return `<${p}c r="${ref}"${s} t="inlineStr"><${p}is><${p}t${space}>${esc(value)}</${p}t></${p}is></${p}c>`;
}

/** Why a formula cell cannot be written over, or null when it can. */
function formulaProblem(xml: string, ref: string, replace: boolean): string | null {
  const f = /<(?:\w+:)?f\b[^>]*>?/.exec(xml);
  if (!f) return null;
  // A shared formula's first cell holds the formula the others copy; an array formula spans cells.
  if (/\sref\s*=/.test(f[0])) return `${ref} holds a formula that other cells share. Choose another cell.`;
  return replace ? null : `${ref} holds a formula. Choose a cell without one, so the formula is not lost.`;
}

export interface SetCellOptions {
  /** Write over a formula (a Sync to Excel sheet). Without it, a formula cell is refused. */
  replaceFormulas?: boolean;
  /**
   * Also write over the first cell of a formula filled down a column: the cells that shared it get a
   * formula of their own. An array formula covering more than the written cell is still refused.
   */
  unshare?: boolean;
  /** Mark text that starts like a formula as text (`quotePrefix`), so editing the cell does not make it one. */
  quoteText?: boolean;
}

/** Text Excel would read as a formula when typed. */
const FORMULA_LIKE = /^[=+\-@\t\r]/;

/** The format a row gives its cells that are not written, when it has one of its own. */
function rowStyle(open: string): string | null {
  const a = attrsOf(open);
  return a.customFormat === '1' || a.customFormat === 'true' ? (a.s ?? null) : null;
}

/** The format each column gives its cells that are not written. */
function columnDefaults(xml: string): (col: number) => string | null {
  const cols = /<(?:\w+:)?cols>([\s\S]*?)<\/(?:\w+:)?cols>/.exec(xml)?.[1] ?? '';
  const runs = [...cols.matchAll(/<(?:\w+:)?col\b(?:[^>"']|"[^"]*"|'[^']*')*>/g)].map((m) => attrsOf(m[0]));
  return (col) => runs.find((a) => col >= Number(a.min) && col <= Number(a.max))?.style ?? null;
}

/** Copies of cell styles with `quotePrefix` set, added to styles.xml as they are asked for. */
function quoteStyles(styles: string) {
  const block = /(<(?:\w+:)?cellXfs(?=[\s>])[^>]*(?<!\/)>)([\s\S]*?)(<\/(?:\w+:)?cellXfs>)/.exec(styles);
  const xfs = [...(block?.[2] ?? '').matchAll(/<(?:\w+:)?xf(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*?(?:\/>|>[\s\S]*?<\/(?:\w+:)?xf>)/g)].map((m) => m[0]);
  const added: string[] = [];
  const made = new Map<number, string>();
  return {
    of(style: string | null): string | null {
      const at = Number(style ?? 0);
      const base = xfs[at];
      if (!base) return style;
      const open = /^<(?:[^>"']|"[^"]*"|'[^']*')*>/.exec(base)![0];
      if (attrsOf(open).quotePrefix === '1') return style;
      if (!made.has(at)) {
        made.set(at, String(xfs.length + added.length));
        added.push(setAttr(open, 'quotePrefix', '1') + base.slice(open.length));
      }
      return made.get(at)!;
    },
    /** styles.xml with the copies, or null when none was needed. */
    xml(): string | null {
      if (!block || !added.length) return null;
      const open = setAttr(block[1]!, 'count', String(xfs.length + added.length));
      return styles.replace(block[0], () => `${open}${block[2]}${added.join('')}${block[3]}`);
    },
  };
}

interface SharedGroup {
  master: { row: number; col: number; text: string };
  followers: { row: number; col: number }[];
}

const F_TAG = /<((?:\w+:)?f)(?=[\s/>])((?:[^>"'/]|"[^"]*"|'[^']*'|\/(?!>))*)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?f>)/;

/** A cell's address and formula element, when it has one. */
function formulaOf(cell: string) {
  const f = F_TAG.exec(cell);
  if (!f) return null;
  const ref = attrsOf(cell.slice(0, cell.indexOf('>') + 1)).r;
  if (!ref) return null;
  return { ...splitRef(ref), tag: f[0], name: f[1]!, raw: f[2]!, attrs: attrsOf(`<f${f[2]}>`), text: f[3] ?? '' };
}

/** A formula split once around its references, to be read for many cells. */
function splitFormula(text: string) {
  const refs: { ref: string; prefix: string | undefined }[] = [];
  const between = mapRefs(text, (ref, prefix) => {
    refs.push({ ref, prefix });
    return '\u0000';
  }).split('\u0000');
  return { refs, join: (edit: (ref: string) => string) => refs.reduce((out, r, i) => out + edit(r.ref) + between[i + 1]!, between[0]!) };
}

/** Characters of shared formulas, times the cells sharing them, that one patch reads: more would freeze the window. */
const MAX_SHARED_WORK = 8_000_000;

/** Gives every cell of the shared formulas `which` picks a formula of its own; other cells stay as written. */
function unshare(xml: string, which: (group: SharedGroup) => boolean): string {
  const groups = new Map<string, SharedGroup>();
  const followers: { row: number; col: number; si: string }[] = [];
  for (const m of xml.matchAll(CELL)) {
    const f = formulaOf(m[0]);
    if (f?.attrs.t !== 'shared' || f.attrs.si === undefined) continue;
    if (f.attrs.ref !== undefined) groups.set(f.attrs.si, { master: { row: f.row, col: f.col, text: decodeXml(f.text) }, followers: [] });
    else followers.push({ row: f.row, col: f.col, si: f.attrs.si });
  }
  for (const c of followers) groups.get(c.si)?.followers.push({ row: c.row, col: c.col });
  const picked = new Map([...groups].filter(([, g]) => which(g)));
  if (!picked.size) return xml;
  const split = new Map<SharedGroup, ReturnType<typeof splitFormula>>();
  return xml.replace(CELL, (cell) => {
    const f = formulaOf(cell);
    const g = f?.attrs.t === 'shared' ? picked.get(f.attrs.si ?? '') : undefined;
    if (!f || !g) return cell;
    let own = f.text;
    if (f.attrs.ref === undefined) {
      let formula = split.get(g);
      if (!formula) split.set(g, (formula = splitFormula(g.master.text)));
      own = escText(formula.join((ref) => translateRef(ref, f.row - g.master.row, f.col - g.master.col)));
    }
    const attrs = f.raw.replace(/\s(?:t|si|ref)\s*=\s*("[^"]*"|'[^']*')/g, '').trimEnd();
    return cell.replace(f.tag, () => `<${f.name}${attrs}>${own}</${f.name}>`);
  });
}

/** Ranges of the sheet's array formulas and data tables: cells that only change together. */
function arrayRanges(xml: string): { top: number; bottom: number; left: number; right: number }[] {
  return [...xml.matchAll(CELL)].flatMap((m) => {
    const f = formulaOf(m[0]);
    if (!f || (f.attrs.t !== 'array' && f.attrs.t !== 'dataTable') || !f.attrs.ref) return [];
    const [a, b = a] = f.attrs.ref.split(':');
    const s = splitRef(a!);
    const e = splitRef(b!);
    return [{ top: s.row, bottom: e.row, left: s.col, right: e.col }];
  });
}

/** The sheet's cells as rows of values, for replacing a whole sheet. */
export type PatchTable = readonly (readonly PatchValue[])[];

/** A workbook opened for changes. Make the changes, then `bytes()`. */
export class WorkbookPatch {
  private zip: Uint8Array;
  private entries: Map<string, ZipEntry>;
  private changed = new Map<string, string>();
  private removed = new Set<string>();
  private sharedWork = 0;
  /** Parts already unpacked and checked: unpacking one again would count it again towards the reader's total limit. */
  private loaded = new Map<string, string | null>();
  private read: (name: string) => Promise<string | null>;
  private sheets: SheetEntry[] = [];

  private constructor(zip: Uint8Array) {
    this.zip = zip;
    try {
      this.entries = zipEntries(zip);
    } catch (err) {
      throw new XlsxPatchError(err instanceof XlsxReadError ? err.message : 'That file is not an Excel workbook (.xlsx).');
    }
    const parts = workbookParts(zip);
    this.read = (name) => parts.text(name);
  }

  static async open(bytes: Uint8Array): Promise<WorkbookPatch> {
    const p = new WorkbookPatch(bytes);
    await p.loadSheets();
    return p;
  }

  private async text(name: string): Promise<string | null> {
    if (this.removed.has(name)) return null;
    const changed = this.changed.get(name);
    if (changed !== undefined) return changed;
    const before = this.loaded.get(name);
    if (before !== undefined) return before;
    let xml: string | null;
    try {
      xml = await this.read(name);
    } catch (err) {
      throw new XlsxPatchError(err instanceof Error ? err.message : 'That file is not an Excel workbook (.xlsx).');
    }
    if (xml !== null && !tagsPaired(xml)) throw new XlsxPatchError('This workbook has a damaged part, so it cannot be changed safely. Open it in Excel and save it again.');
    this.loaded.set(name, xml);
    return xml;
  }

  private async loadSheets() {
    const workbook = await this.text('xl/workbook.xml');
    if (workbook === null) throw new XlsxPatchError('That file is not an Excel workbook (.xlsx).');
    const targets = new Map<string, string>();
    scanXml((await this.text('xl/_rels/workbook.xml.rels')) ?? '', {
      open(name, a) {
        if (name === 'Relationship' && a.Id && a.Target && a.TargetMode !== 'External') targets.set(a.Id, partName(a.Target));
      },
    });
    const sheets: SheetEntry[] = [];
    scanXml(workbook, {
      open(name, a) {
        if (name !== 'sheet') return;
        const rel = Object.entries(a).find(([k]) => k === 'r:id' || k.endsWith(':id'))?.[1] ?? '';
        sheets.push({ name: a.name ?? '', part: targets.get(rel) ?? '' });
      },
    });
    this.sheets = sheets;
  }

  /** The workbook's sheet names, in order. */
  sheetNames(): string[] {
    return this.sheets.map((s) => s.name);
  }

  private sheet(name: string): SheetEntry | undefined {
    const want = name.toLowerCase();
    return this.sheets.find((s) => s.name.toLowerCase() === want);
  }

  /**
   * The cell a defined name refers to: one that applies to the whole workbook first, else the only
   * sheet-level one of that name. Null when there is no such name; an error when it refers to more
   * than one cell, or to something other than a cell.
   */
  async resolveName(name: string): Promise<{ sheet: string; cell: string } | null> {
    const workbook = (await this.text('xl/workbook.xml')) ?? '';
    const found: { local: boolean; text: string }[] = [];
    let current: { local: boolean; text: string } | null = null;
    scanXml(workbook, {
      open(tag, a) {
        if (tag === 'definedName' && (a.name ?? '').toLowerCase() === name.toLowerCase()) current = { local: a.localSheetId !== undefined, text: '' };
      },
      text(t) {
        if (current) current.text += t;
      },
      close(tag) {
        if (tag === 'definedName' && current) {
          found.push(current);
          current = null;
        }
      },
    });
    const global = found.filter((f) => !f.local);
    const pick = global.length ? global[0] : found.length === 1 ? found[0] : undefined;
    if (!pick) return null;
    const m = /^(?:'((?:[^']|'')+)'|([^'!]+))!\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?$/.exec(pick.text.trim());
    if (!m || (m[5] && (m[5].toUpperCase() !== m[3]!.toUpperCase() || m[6] !== m[4]))) throw new XlsxPatchError(`The name “${name}” does not refer to a single cell.`);
    return { sheet: m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2]!, cell: `${m[3]!.toUpperCase()}${m[4]}` };
  }

  /** Counts a shared formula about to be read for each of its cells, and refuses one too many. */
  private charge(g: SharedGroup): void {
    this.sharedWork += g.master.text.length * g.followers.length;
    if (this.sharedWork > MAX_SHARED_WORK) throw new XlsxPatchError(msg('This workbook has long formulas filled down too many cells to be rewritten without Excel. In Excel, add the blank rows the comments need to the table, or clear those formulas, then save it and export again.'));
  }

  private async sheetXml(name: string): Promise<{ entry: SheetEntry; xml: string }> {
    const entry = this.sheet(name);
    if (!entry) throw new XlsxPatchError(`The workbook has no sheet named “${name}”.`);
    const xml = entry.part ? await this.text(entry.part) : null;
    if (xml === null || !/<(?:\w+:)?sheetData\b/.test(xml)) throw new XlsxPatchError(`“${name}” is not a sheet of cells (it may be a chart).`);
    return { entry, xml };
  }

  /** Writes values into cells of one sheet, keeping each cell's formatting. */
  async setCells(sheet: string, cells: readonly { cell: string; value: PatchValue }[], opts: SetCellOptions = {}): Promise<void> {
    const found = await this.sheetXml(sheet);
    const { entry } = found;
    let { xml } = found;
    const wanted = new Map<number, Map<number, PatchValue>>();
    for (const c of cells) {
      const { col, row } = splitRef(c.cell);
      if (!wanted.has(row)) wanted.set(row, new Map());
      wanted.get(row)!.set(col, c.value);
    }
    if (opts.unshare) {
      for (const a of arrayRanges(xml)) {
        if (a.top === a.bottom && a.left === a.right) continue;
        for (const [row, cols] of wanted) {
          for (const col of cols.keys()) {
            if (row >= a.top && row <= a.bottom && col >= a.left && col <= a.right) throw new XlsxPatchError(msg('{ref} is part of an array formula that covers other cells, so it cannot be written over without Excel. Clear that formula in the client’s file, and export again.', { ref: `${colLetters(col)}${row}` }));
          }
        }
      }
      xml = unshare(xml, (g) => {
        if (!wanted.get(g.master.row)?.has(g.master.col)) return false;
        this.charge(g);
        return true;
      });
    }
    const styles = opts.quoteText ? await this.text('xl/styles.xml') : null;
    const quoter = styles === null ? null : quoteStyles(styles);
    const byColumn = columnDefaults(xml);
    this.changed.set(entry.part, rewriteSheetData(xml, (rows, p) => {
      for (const [r, cols] of [...wanted].sort((a, b) => a[0] - b[0])) {
        let row = rows.find((x) => x.r === r);
        if (!row) {
          row = { r, open: `<${p}row r="${r}">`, body: '', empty: false };
          rows.push(row);
        }
        const list = parseCells(row.body);
        for (const [col, value] of cols) {
          const ref = `${colLetters(col)}${r}`;
          const at = list.findIndex((c) => c.col === col);
          const old = at >= 0 ? list[at]!.xml : undefined;
          // An array formula of this one cell only is written over like any other.
          const single = !!opts.unshare && !!old && formulaOf(old)?.attrs.t === 'array';
          const problem = old && !single ? formulaProblem(old, ref, !!opts.replaceFormulas) : null;
          if (problem) throw new XlsxPatchError(problem);
          // A cell not written yet shows its row's format, else its column's.
          let style = old ? styleOf(old) : (rowStyle(row.open) ?? byColumn(col));
          if (quoter && typeof value === 'string' && FORMULA_LIKE.test(value)) style = quoter.of(style);
          const next = { col, xml: cellXml(p, ref, value, style) };
          if (at >= 0) list[at] = next;
          else list.push(next);
        }
        list.sort((a, b) => a.col - b.col);
        row.body = list.map((c) => c.xml).join('');
        row.open = setAttr(row.empty ? row.open.replace(/\/>$/, '>') : row.open, 'spans', null);
        row.empty = false;
      }
      rows.sort((a, b) => a.r - b.r);
      return rows;
    }));
    const quoted = quoter?.xml();
    if (quoted) this.changed.set('xl/styles.xml', quoted);
    await this.recalcOnOpen();
  }

  /** The style index (`s`) a cell shows with, or null for the default. */
  async cellStyle(sheet: string, row: number, col: number): Promise<string | null> {
    return (await this.columnStyles(sheet, col))(row);
  }

  /**
   * The style index of a column's cells, by row: the cell's own, else (where none is written) the
   * row's, else the column's. One pass over the sheet, for looks compared over many rows.
   */
  async columnStyles(sheet: string, col: number): Promise<(row: number) => string | null> {
    const { xml } = await this.sheetXml(sheet);
    const data = /<(?:\w+:)?sheetData(?=[\s/>])[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?sheetData>)/.exec(xml)?.[1] ?? '';
    const written = new Map<number, string | null>();
    const rows = new Map<number, string | null>();
    for (const r of parseRows(data)) {
      const cell = parseCells(r.body).find((c) => c.col === col);
      if (cell) written.set(r.r, styleOf(cell.xml));
      else rows.set(r.r, rowStyle(r.open));
    }
    const fallback = columnDefaults(xml)(col);
    return (row) => (written.has(row) ? written.get(row)! : (rows.get(row) ?? fallback));
  }

  /** Whether the sheet, or the workbook's list of sheets, is protected: what Excel would refuse to change. */
  async isProtected(sheet: string): Promise<boolean> {
    const { xml } = await this.sheetXml(sheet);
    const on = (src: string, element: string, attr: string) => {
      const tag = new RegExp(`<(?:\\w+:)?${escapeRegExp(element)}\\b(?:[^>"']|"[^"]*"|'[^']*')*>`).exec(src)?.[0];
      const value = tag ? attrsOf(tag)[attr] : undefined;
      return value === '1' || value === 'true';
    };
    return on(xml, 'sheetProtection', 'sheet') || on((await this.text('xl/workbook.xml')) ?? '', 'workbookProtection', 'lockStructure');
  }

  /** The cell a value is written to: the first cell of the merged area holding (row, col), else that cell. */
  async mergedOrigin(sheet: string, row: number, col: number): Promise<{ row: number; col: number }> {
    const { xml } = await this.sheetXml(sheet);
    for (const m of xml.matchAll(/<(?:\w+:)?mergeCell\b[^>]*\bref="([^"]+)"/g)) {
      const [a, b] = m[1]!.split(':');
      if (!a || !b) continue;
      const s = splitRef(a);
      const e = splitRef(b);
      if (row >= s.row && row <= e.row && col >= s.col && col <= e.col) return s;
    }
    return { row, col };
  }

  /**
   * Inserts `count` blank rows before row `at`, as Excel's Insert does: everything from `at` down moves,
   * with the references to it in formulas, names, merged cells, checks and links. The new rows take the
   * cell formatting of row `styleFrom`. A sheet with Excel tables on it is refused (their ranges are not moved here).
   */
  async insertRows(sheet: string, at: number, count: number, styleFrom: number): Promise<void> {
    if (count < 1) return;
    const { entry, xml } = await this.sheetXml(sheet);
    if (/<(?:\w+:)?tablePart\b/.test(xml)) throw new XlsxPatchError(`“${sheet}” has an Excel table on it, so rows cannot be added without Excel. Add ${count} blank rows to the table in Excel, save it, and export again.`);
    const shiftRow = (r: number) => (r >= at ? r + count : r);
    const tooFar = () => new XlsxPatchError(msg('“{sheet}” has cells or references at the last row of the sheet, so rows cannot be added without Excel. Clear them in Excel, save the file, and export again.', { sheet }));
    if (at + count - 1 > MAX_ROW) throw tooFar();
    const shiftRef = (ref: string) => moveRows(ref, shiftRow, tooFar);
    const shiftList = (refs: string) => refs.split(/\s+/).map(shiftRef).join(' ');
    // The cursor and hidden warnings are no reason to refuse: they stay on the sheet.
    const keepList = (refs: string) => refs.split(/\s+/).map((ref) => moveRows(ref, shiftRow)).join(' ');
    const own = (prefix: string | undefined) => {
      if (!prefix) return false;
      const name = prefix.slice(0, -1);
      return (name.startsWith("'") ? name.slice(1, -1).replace(/''/g, "'") : name).toLowerCase() === sheet.toLowerCase();
    };
    const applies = (prefix: string | undefined, here: boolean) => (prefix ? own(prefix) : here);
    const moved = (plain: string, here: boolean) => shiftFormula(plain, (prefix) => applies(prefix, here), shiftRow, tooFar);
    // Formulas are read as the text they stand for: a sheet named with & is written &amp; in the file.
    const formula = (raw: string, here: boolean) => {
      const plain = decodeXml(raw);
      const next = moved(plain, here);
      return next === plain ? raw : escText(next);
    };
    // A shared formula is one text read relative to each cell. Where moving rows would change what one
    // of those cells points at, each gets a formula of its own first.
    const drifts = (here: boolean) => (g: SharedGroup) => {
      // Another sheet's formula with no sheet named in it points nowhere near the new rows.
      if (!here && !g.master.text.includes('!')) return false;
      this.charge(g);
      const pos = here ? shiftRow : (r: number) => r;
      const refs = splitFormula(g.master.text).refs.map(({ ref, prefix }) => {
        const hit = applies(prefix, here);
        return { ref, hit, master: hit ? shiftRef(ref) : ref };
      });
      return g.followers.some((c) => {
        const cols = c.col - g.master.col;
        return refs.some((r) => {
          const own = translateRef(r.ref, c.row - g.master.row, cols);
          return (r.hit ? shiftRef(own) : own) !== translateRef(r.master, pos(c.row) - pos(g.master.row), cols);
        });
      });
    };
    const formulasIn = (src: string, here: boolean) =>
      unshare(src, drifts(here))
        .replace(/(<(?:\w+:)?f(?=[\s/>]))([^>]*?)(\/>|>([\s\S]*?)<\/(?:\w+:)?f>)/g, (whole, open: string, attrs: string, _rest: string, text: string | undefined) => {
          const a = here ? attrs.replace(/\bref="([^"]+)"/, (_m, r: string) => `ref="${shiftRef(r)}"`) : attrs;
          if (text === undefined) return `${open}${a}/>`;
          return `${open}${a}>${formula(text, here)}</${whole.match(/<\/((?:\w+:)?f)>$/)![1]}>`;
        })
        // Checks and conditional formats.
        .replace(/(<(?:\w+:)?formula[12]?\b[^>]*>)([^<]*)/g, (_m, open: string, text: string) => `${open}${formula(text, here)}`);
    for (const a of arrayRanges(xml)) {
      if (a.top < at && a.bottom >= at) throw new XlsxPatchError(msg('“{sheet}” has an array formula across the place rows are added, so rows cannot be added without Excel. Add {count} blank rows to the table in Excel, save it, and export again.', { sheet, count }));
    }
    const anchored = await this.anchoredParts(entry.part, xml, sheet, at, count, tooFar);
    const template = new Map<number, string>();
    let look: [string, string][] = [];
    let out = rewriteSheetData(formulasIn(xml, true), (rows, p) => {
      const source = rows.find((r) => r.r === styleFrom);
      if (source) {
        for (const c of parseCells(source.body)) {
          const s = styleOf(c.xml);
          if (s) template.set(c.col, s);
        }
        const a = attrsOf(source.open);
        look = ['s', 'customFormat', 'ht', 'customHeight'].flatMap((k): [string, string][] => (a[k] === undefined ? [] : [[k, a[k]!]]));
      }
      const shifted = rows.map((r) => {
        if (r.r < at) return r;
        const nr = r.r + count;
        if (nr > MAX_ROW) throw tooFar();
        const body = r.body.replace(/(<(?:\w+:)?c\b[^>]*?\br=")([A-Z]{1,3})(\d+)"/g, (_m, pre: string, c: string) => `${pre}${c}${nr}"`);
        return { ...r, r: nr, open: setAttr(r.open, 'r', String(nr)), body };
      });
      const fresh = Array.from({ length: count }, (_, i) => {
        const r = at + i;
        const body = [...template].sort((a, b) => a[0] - b[0]).map(([c, s]) => `<${p}c r="${colLetters(c)}${r}" s="${esc(s)}"/>`).join('');
        const open = look.reduce((tag, [k, v]) => setAttr(tag, k, v), `<${p}row r="${r}">`);
        return { r, open, body, empty: false };
      });
      return [...shifted.filter((r) => r.r < at), ...fresh, ...shifted.filter((r) => r.r >= at)];
    });
    out = out
      .replace(/(<(?:\w+:)?mergeCell\b[^>]*\bref=")([^"]+)"/g, (_m, pre: string, ref: string) => `${pre}${shiftRef(ref)}"`)
      .replace(/(<(?:\w+:)?(?:dataValidation|conditionalFormatting)\b[^>]*\bsqref=")([^"]+)"/g, (_m, pre: string, ref: string) => `${pre}${shiftList(ref)}"`)
      .replace(/(<(?:\w+:)?(?:selection|ignoredError)\b[^>]*\bsqref=")([^"]+)"/g, (_m, pre: string, ref: string) => `${pre}${keepList(ref)}"`)
      .replace(/(<(?:\w+:)?selection\b[^>]*\bactiveCell=")([^"]+)"/g, (_m, pre: string, ref: string) => `${pre}${keepList(ref)}"`)
      // The newer forms of those (in extLst) hold their range in an element.
      .replace(/(<(?:\w+:)?sqref>)([^<]*)/g, (_m, open: string, refs: string) => `${open}${shiftList(refs)}`)
      .replace(/(<(?:\w+:)?(?:hyperlink|autoFilter|sortState|sortCondition)\b[^>]*\bref=")([^"]+)"/g, (_m, pre: string, ref: string) => `${pre}${shiftRef(ref)}"`)
      // A manual page break after a row that moved.
      .replace(/<(?:\w+:)?rowBreaks(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*?(?:\/>|>[\s\S]*?<\/(?:\w+:)?rowBreaks>)/g, (block) => block.replace(/(<(?:\w+:)?brk\b[^>]*?\bid=")(\d+)"/g, (_m, pre: string, id: string) => `${pre}${Math.min(shiftRow(Number(id)), MAX_ROW - 1)}"`));
    this.changed.set(entry.part, out);
    for (const [part, next] of anchored) this.changed.set(part, next);
    // Other sheets' formulas that point at this sheet, charts, and the workbook's names.
    for (const other of this.sheets) {
      if (other === entry || !other.part) continue;
      const src = await this.text(other.part);
      if (src === null || !src.includes('!')) continue;
      const next = formulasIn(src, false);
      if (next !== src) this.changed.set(other.part, next);
    }
    for (const name of this.entries.keys()) {
      if (!/^xl\/charts\/[^/]+\.xml$/.test(name)) continue;
      const src = (await this.text(name))!;
      // Newer chart types write attributes on theirs: <cx:f dir="row">.
      const next = src.replace(/(<(?:\w+:)?f(?=[\s>])[^>]*>)([^<]*)/g, (_m, open: string, text: string) => `${open}${formula(text, false)}`);
      if (next !== src) this.changed.set(name, next);
    }
    const workbook = (await this.text('xl/workbook.xml'))!;
    this.changed.set('xl/workbook.xml', workbook.replace(/(<(?:\w+:)?definedName\b[^>]*>)([^<]*)/g, (_m, open: string, text: string) => `${open}${formula(text, false)}`));
    await this.recalcOnOpen();
  }

  /** The parts a sheet's relationships lead to, with the kind of each (`drawing`, `comments`, …). */
  private async related(part: string): Promise<{ type: string; part: string }[]> {
    const slash = part.lastIndexOf('/');
    const dir = part.slice(0, slash);
    const rels = await this.text(`${dir}/_rels/${part.slice(slash + 1)}.rels`);
    const out: { type: string; part: string }[] = [];
    scanXml(rels ?? '', {
      open(name, a) {
        if (name !== 'Relationship' || !a.Target || a.TargetMode === 'External') return;
        const target = a.Target.startsWith('/') ? a.Target : `/${dir}/${a.Target}`;
        out.push({ type: (a.Type ?? '').slice((a.Type ?? '').lastIndexOf('/') + 1), part: partName(target) });
      },
    });
    return out;
  }

  /**
   * What is pinned to the sheet's rows outside its cells, for rows inserted before `at`: pictures
   * and shapes move as Excel moves them (returned changed). Notes and form controls at or below that
   * place are refused, as their positions are not moved here.
   */
  private async anchoredParts(part: string, xml: string, sheet: string, at: number, count: number, tooFar: () => Error): Promise<Map<string, string>> {
    const refuse = () => new XlsxPatchError(msg('“{sheet}” has notes or form controls below the place rows are added, so rows cannot be added without Excel. Add {count} blank rows to the table in Excel, save it, and export again.', { sheet, count }));
    if (/<(?:\w+:)?(?:controls|oleObjects)\b/.test(xml)) {
      const rows = [...xml.matchAll(/<(?:\w+:)?row>(\d+)</g)].map((m) => Number(m[1]));
      if (!rows.length || rows.some((r) => r >= at - 1)) throw refuse();
    }
    const out = new Map<string, string>();
    for (const rel of await this.related(part)) {
      if (rel.type !== 'drawing' && rel.type !== 'comments' && rel.type !== 'threadedComment') continue;
      const src = await this.text(rel.part);
      if (src === null) continue;
      if (rel.type === 'drawing') {
        const next = shiftAnchors(src, at, count, tooFar);
        if (next !== src) out.set(rel.part, next);
        continue;
      }
      for (const m of src.matchAll(/<(?:\w+:)?(?:comment|threadedComment)\b[^>]*?\bref="([A-Z]{1,3}\d+)"/g)) if (splitRef(m[1]!).row >= at) throw refuse();
    }
    return out;
  }

  /** Hides a column (1-based), keeping the widths and formats the sheet gives its columns. */
  async hideColumn(sheet: string, col: number): Promise<void> {
    const { entry, xml } = await this.sheetXml(sheet);
    const p = /<(\w+:)?worksheet\b/.exec(xml)?.[1] ?? '';
    const cols = /<(?:\w+:)?cols>([\s\S]*?)<\/(?:\w+:)?cols>/.exec(xml);
    const items = cols ? [...cols[1]!.matchAll(/<(?:\w+:)?col\b[^>]*\/>/g)].map((m) => m[0]) : [];
    const next: string[] = [];
    let done = false;
    for (const tag of items) {
      const a = attrsOf(tag);
      const min = Number(a.min);
      const max = Number(a.max);
      if (col < min || col > max) {
        next.push(tag);
        continue;
      }
      // The run of columns this one is in is split around it.
      if (min < col) next.push(setAttr(tag, 'max', String(col - 1)));
      next.push(setAttr(setAttr(setAttr(tag, 'min', String(col)), 'max', String(col)), 'hidden', '1'));
      if (col < max) next.push(setAttr(tag, 'min', String(col + 1)));
      done = true;
    }
    if (!done) next.push(`<${p}col min="${col}" max="${col}" width="9.140625" hidden="1" customWidth="1"/>`);
    next.sort((x, y) => Number(attrsOf(x).min) - Number(attrsOf(y).min));
    const block = `<${p}cols>${next.join('')}</${p}cols>`;
    this.changed.set(entry.part, cols ? xml.replace(cols[0], () => block) : xml.replace(/<(?:\w+:)?sheetData\b/, (m) => `${block}${m}`));
  }

  /** Whether a data check already covers the cell. */
  async hasValidation(sheet: string, row: number, col: number): Promise<boolean> {
    const { xml } = await this.sheetXml(sheet);
    // The range is an attribute, or in the newer form (a list from another sheet, in extLst) an element.
    for (const m of xml.matchAll(/<(?:\w+:)?dataValidation(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?dataValidation>)/g)) {
      const refs = attrsOf(`<v${m[1]}>`).sqref ?? /<(?:\w+:)?sqref>([^<]*)</.exec(m[2] ?? '')?.[1] ?? '';
      for (const range of refs.trim().split(/\s+/).filter(Boolean)) {
        const [a, b = a] = range.split(':');
        const s = rangeEnd(a!);
        const e = rangeEnd(b!);
        if (row >= (s.row ?? 1) && row <= (e.row ?? Infinity) && col >= (s.col ?? 1) && col <= (e.col ?? Infinity)) return true;
      }
    }
    return false;
  }

  /** Adds a dropdown (a list), date or number check on a block of one column. */
  async addValidation(sheet: string, col: number, firstRow: number, lastRow: number, type: 'list' | 'date' | 'number', formula?: string): Promise<void> {
    const { entry, xml } = await this.sheetXml(sheet);
    const p = /<(\w+:)?worksheet\b/.exec(xml)?.[1] ?? '';
    const sqref = `${colLetters(col)}${firstRow}:${colLetters(col)}${lastRow}`;
    const rule =
      type === 'list'
        ? `<${p}dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${sqref}"><${p}formula1>${esc((formula ?? '').replace(/^=/, ''))}</${p}formula1></${p}dataValidation>`
        : type === 'date'
          ? `<${p}dataValidation type="date" operator="greaterThan" allowBlank="1" showErrorMessage="1" sqref="${sqref}"><${p}formula1>1</${p}formula1></${p}dataValidation>`
          : `<${p}dataValidation type="decimal" allowBlank="1" showErrorMessage="1" sqref="${sqref}"><${p}formula1>-1E+300</${p}formula1><${p}formula2>1E+300</${p}formula2></${p}dataValidation>`;
    // Looked for in the sheet itself only: extLst has checks of its own kind, and other elements have
    // children with the names searched for below. Blanking keeps every position as it was.
    const top = blankInside(xml, ['extLst', 'conditionalFormatting', 'customSheetViews']);
    const existing = /<(?:\w+:)?dataValidations(?=[\s/>])([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?dataValidations>)/.exec(top);
    if (existing) {
      const whole = xml.slice(existing.index, existing.index + existing[0].length);
      const body = existing[2] === undefined ? '' : whole.slice(whole.indexOf('>') + 1, whole.lastIndexOf('</'));
      const n = (body.match(/<(?:\w+:)?dataValidation\b/g) ?? []).length + 1;
      const open = setAttr(`<${p}dataValidations${existing[1]}>`, 'count', String(n));
      this.changed.set(entry.part, `${xml.slice(0, existing.index)}${open}${body}${rule}</${p}dataValidations>${xml.slice(existing.index + existing[0].length)}`);
      return;
    }
    // In the place the format gives it: after these elements, before the rest.
    const before = ['hyperlinks', 'printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks', 'customProperties', 'cellWatches', 'ignoredErrors', 'smartTags', 'drawing', 'legacyDrawing', 'legacyDrawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst'];
    const block = `<${p}dataValidations count="1">${rule}</${p}dataValidations>`;
    const at = before.map((t) => top.search(new RegExp(`<(?:\\w+:)?${escapeRegExp(t)}\\b`))).filter((i) => i >= 0).sort((a, b) => a - b)[0];
    const close = xml.search(/<\/(?:\w+:)?worksheet>/);
    const i = at ?? close;
    this.changed.set(entry.part, xml.slice(0, i) + block + xml.slice(i));
  }

  /**
   * Replaces every cell of a sheet with the table (row 1 first), keeping the formatting of cells that
   * are written again; adds the sheet when the workbook has none of that name. `state` hides it.
   * The sheet's links, data checks and filter go by row, so the old ones are dropped, and those of
   * `spec` (the sheet `table` comes from) put in their place.
   */
  async replaceSheet(name: string, table: PatchTable, state?: 'visible' | 'hidden' | 'veryHidden', spec?: SheetSpec): Promise<void> {
    if (!this.sheet(name)) await this.addSheet(name);
    const { entry, xml } = await this.sheetXml(name);
    // A filter's hidden rows are hidden by position too.
    const filtered = /<(?:\w+:)?autoFilter(?=[\s/>])/.test(xml);
    this.changed.set(entry.part, rewriteSheetData(xml, (rows, p) => {
      const styles = new Map<string, string>();
      for (const row of rows) for (const c of parseCells(row.body)) {
        const problem = formulaProblem(c.xml, `${colLetters(c.col)}${row.r}`, true);
        if (problem) throw new XlsxPatchError(problem);
        const s = styleOf(c.xml);
        if (s) styles.set(`${row.r},${c.col}`, s);
      }
      return table.map((cells, i) => {
        const r = i + 1;
        const old = rows.find((x) => x.r === r);
        const body = cells.map((v, j) => cellXml(p, `${colLetters(j + 1)}${r}`, v, styles.get(`${r},${j + 1}`) ?? null)).join('');
        const open = old ? setAttr(old.empty ? old.open.replace(/\/>$/, '>') : old.open, 'spans', null) : `<${p}row r="${r}">`;
        return { r, open: filtered ? setAttr(open, 'hidden', null) : open, body, empty: false };
      });
    }));
    await this.replaceRules(entry.part, spec);
    if (state) await this.setState(name, state);
    await this.recalcOnOpen();
  }

  /** Drops a sheet's links, data checks, filter and sort, then writes those of `spec`. */
  private async replaceRules(part: string, spec: SheetSpec | undefined): Promise<void> {
    let xml = (await this.text(part))!;
    const slash = part.lastIndexOf('/');
    const relsName = `${part.slice(0, slash)}/_rels/${part.slice(slash + 1)}.rels`;
    const hadRels = await this.text(relsName);
    let rels = hadRels;
    // The relationships of the links that go.
    const gone = new Set<string>();
    for (const m of xml.matchAll(/<(?:\w+:)?hyperlink(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/g)) {
      for (const [k, v] of Object.entries(attrsOf(m[0]))) if (k.endsWith(':id')) gone.add(v);
    }
    if (rels !== null) rels = rels.replace(/<Relationship\b(?:[^>"']|"[^"]*"|'[^']*')*?\/>/g, (tag) => (gone.has(attrsOf(tag).Id ?? '') ? '' : tag));
    // Also the newer form of data checks, in extLst, and what that leaves empty.
    for (const name of ['hyperlinks', 'dataValidations', 'autoFilter', 'sortState']) {
      xml = xml.replace(new RegExp(`<((?:\\w+:)?${escapeRegExp(name)})(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*?(?:/>|>[\\s\\S]*?</\\1>)`, 'g'), '');
    }
    xml = xml
      .replace(/<((?:\w+:)?ext)(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>\s*<\/\1>/g, '')
      .replace(/<((?:\w+:)?extLst)>\s*<\/\1>/g, '')
      .replace(/<(?:\w+:)?sheetPr\b(?:[^>"']|"[^"]*"|'[^']*')*>/, (tag) => setAttr(tag, 'filterMode', null));
    if (spec) {
      const p = /<(\w+:)?worksheet\b/.exec(xml)?.[1] ?? '';
      const prefixed = (src: string) => src.replace(/<(\/?)(?=[A-Za-z])/g, `<$1${p}`);
      // Each goes in the place the format gives it: before the first of the elements that may follow it.
      const insert = (block: string, before: readonly string[]) => {
        if (!block) return;
        const top = blankInside(xml, ['extLst', 'conditionalFormatting', 'customSheetViews']);
        const at = before.map((t) => top.search(new RegExp(`<(?:\\w+:)?${escapeRegExp(t)}\\b`))).filter((i) => i >= 0);
        const i = at.length ? Math.min(...at) : xml.search(/<\/(?:\w+:)?worksheet>/);
        xml = xml.slice(0, i) + block + xml.slice(i);
      };
      const tail = ['printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks', 'customProperties', 'cellWatches', 'ignoredErrors', 'smartTags', 'drawing', 'legacyDrawing', 'legacyDrawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst'];
      const rules = sheetRules(spec);
      // A sheet formatted as an Excel Table has its own filter; adding a second sheet autoFilter triggers Excel repair.
      if (!/<(?:\w+:)?tablePart\b/.test(xml)) {
        insert(prefixed(rules.autoFilter), ['dataConsolidate', 'customSheetViews', 'mergeCells', 'phoneticPr', 'conditionalFormatting', ...tail]);
      }
      insert(prefixed(rules.dataValidations), tail);
      const links = sheetLinks(spec);
      if (links.length) {
        rels ??= `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
        const used = new Set<string>();
        scanXml(rels, { open: (t, a) => void (t === 'Relationship' && a.Id && used.add(a.Id)) });
        let n = 1;
        const added: string[] = [];
        const tags = links.map((l) => {
          while (used.has(`rId${n}`)) n++;
          const id = `rId${n}`;
          used.add(id);
          added.push(`<Relationship Id="${id}" Type="${NS_REL}/hyperlink" Target="${esc(l.url)}" TargetMode="External"/>`);
          return `<${p}hyperlink ref="${columnName(l.col)}${l.row + 1}" r:id="${id}"/>`;
        });
        rels = rels.replace(/<\/Relationships>\s*$/, () => `${added.join('')}</Relationships>`);
        insert(`<${p}hyperlinks xmlns:r="${NS_REL}">${tags.join('')}</${p}hyperlinks>`, tail);
      }
    }
    this.changed.set(part, xml);
    if (rels !== null && rels !== hadRels) this.changed.set(relsName, rels);
  }

  /** Hides or shows a sheet (`veryHidden`: only code can show it again). */
  async setState(name: string, state: 'visible' | 'hidden' | 'veryHidden'): Promise<void> {
    const workbook = (await this.text('xl/workbook.xml'))!;
    this.changed.set(
      'xl/workbook.xml',
      workbook.replace(/<(?:\w+:)?sheet\b(?:[^>"']|"[^"]*"|'[^']*')*\/?>/g, (tag) => ((attrsOf(tag).name ?? '').toLowerCase() === name.toLowerCase() ? setAttr(tag, 'state', state === 'visible' ? null : state) : tag)),
    );
  }

  private async addSheet(name: string): Promise<void> {
    const workbook = (await this.text('xl/workbook.xml'))!;
    const relsName = 'xl/_rels/workbook.xml.rels';
    const rels = (await this.text(relsName)) ?? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
    const types = await this.text('[Content_Types].xml');
    if (types === null) throw new XlsxPatchError('That file is not an Excel workbook (.xlsx).');
    let n = 1;
    while (this.entries.has(`xl/worksheets/sheet${n}.xml`) || this.changed.has(`xl/worksheets/sheet${n}.xml`)) n++;
    const part = `xl/worksheets/sheet${n}.xml`;
    const ids = new Set<string>();
    scanXml(rels, { open: (t, a) => void (t === 'Relationship' && a.Id && ids.add(a.Id)) });
    let k = ids.size + 1;
    while (ids.has(`rId${k}`)) k++;
    const rid = `rId${k}`;
    let sheetId = 0;
    // The prefix the workbook gives the relationships namespace (r: almost always).
    let rPrefix: string | undefined;
    scanXml(workbook, {
      open: (t, a) => {
        if (t === 'sheet') sheetId = Math.max(sheetId, Number(a.sheetId) || 0);
        if (t === 'workbook') rPrefix = Object.keys(a).find((k) => k.startsWith('xmlns:') && a[k] === NS_REL)?.slice('xmlns:'.length);
      },
    });
    const pfx = /<(\w+:)?workbook\b/.exec(workbook)?.[1] ?? '';
    const ns = rPrefix ? '' : ` xmlns:r="${NS_REL}"`;
    const sheetTag = `<${pfx}sheet name="${esc(name)}" sheetId="${sheetId + 1}"${ns} ${rPrefix ?? 'r'}:id="${rid}"/>`;
    const closeSheets = new RegExp(`</${escapeRegExp(pfx)}sheets>`);
    if (!closeSheets.test(workbook)) throw new XlsxPatchError('That file is not an Excel workbook (.xlsx).');
    this.changed.set('xl/workbook.xml', workbook.replace(closeSheets, () => `${sheetTag}</${pfx}sheets>`));
    this.changed.set(relsName, rels.replace(/<\/Relationships>\s*$/, () => `<Relationship Id="${rid}" Type="${WORKSHEET_TYPE}" Target="/${part}"/></Relationships>`));
    this.changed.set('[Content_Types].xml', types.replace(/<\/Types>\s*$/, () => `<Override PartName="/${part}" ContentType="${WORKSHEET_CT}"/></Types>`));
    this.changed.set(part, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${NS_REL}"><sheetData/></worksheet>`);
    this.sheets.push({ name, part });
  }

  /**
   * Formulas that use the changed cells are worked out again when the workbook is opened, and the
   * calculation chain (Excel's list of formula cells, which a replaced formula would make wrong) goes:
   * Excel builds it again.
   */
  private async recalcOnOpen(): Promise<void> {
    let workbook = (await this.text('xl/workbook.xml'))!;
    const pfx = /<(\w+:)?workbook\b/.exec(workbook)?.[1] ?? '';
    const calc = /<(?:\w+:)?calcPr\b(?:[^>"']|"[^"]*"|'[^']*')*\/?>/.exec(workbook);
    if (calc) workbook = workbook.replace(calc[0], () => setAttr(calc[0], 'fullCalcOnLoad', '1'));
    else {
      const after = [`</${pfx}definedNames>`, `</${pfx}externalReferences>`, `</${pfx}functionGroups>`, `</${pfx}sheets>`].find((t) => workbook.includes(t));
      if (after) workbook = workbook.replace(after, () => `${after}<${pfx}calcPr fullCalcOnLoad="1"/>`);
    }
    this.changed.set('xl/workbook.xml', workbook);
    if (this.entries.has('xl/calcChain.xml') && !this.removed.has('xl/calcChain.xml')) {
      this.removed.add('xl/calcChain.xml');
      const rels = await this.text('xl/_rels/workbook.xml.rels');
      if (rels !== null) this.changed.set('xl/_rels/workbook.xml.rels', rels.replace(/<Relationship\b[^>]*Type="[^"]*\/calcChain"[^>]*\/>/g, ''));
      const types = await this.text('[Content_Types].xml');
      if (types !== null) this.changed.set('[Content_Types].xml', types.replace(/<Override\b[^>]*PartName="\/xl\/calcChain\.xml"[^>]*\/>/g, ''));
    }
  }

  /** The workbook with the changes: changed parts stored, the others copied as they were. */
  bytes(): Uint8Array {
    const view = new DataView(this.zip.buffer, this.zip.byteOffset, this.zip.byteLength);
    const files: { name: Uint8Array; method: number; crc: number; packed: number; size: number; data: Uint8Array }[] = [];
    for (const [name, e] of this.entries) {
      if (this.removed.has(name)) continue;
      const text = this.changed.get(name);
      if (text !== undefined) {
        const data = enc.encode(text);
        files.push({ name: enc.encode(name), method: 0, crc: crc32(data), packed: data.length, size: data.length, data });
        continue;
      }
      if (e.local + 30 > this.zip.length) throw new XlsxPatchError('That file is not an Excel workbook (.xlsx).');
      const start = e.local + 30 + view.getUint16(e.local + 26, true) + view.getUint16(e.local + 28, true);
      if (start + e.packed > this.zip.length) throw new XlsxPatchError('That file is not an Excel workbook (.xlsx).');
      files.push({ name: enc.encode(name), method: e.method, crc: e.crc, packed: e.packed, size: e.size, data: this.zip.subarray(start, start + e.packed) });
    }
    for (const [name, text] of this.changed) {
      if (this.entries.has(name)) continue;
      const data = enc.encode(text);
      files.push({ name: enc.encode(name), method: 0, crc: crc32(data), packed: data.length, size: data.length, data });
    }
    return writeZip(files);
  }
}

/** Excel's limit on a formula is 8,192 characters; stored with function prefixes (`_xlfn.`) it can run a little longer. */
export const MAX_FORMULA = 16_384;

/** Text in quotes, and the column names of a table reference: nothing in them moves. */
const NOT_REFS = /("(?:[^"]|"")*"|(?!(?<=')\[\d+\]|\[\d+\][\p{L}_])\[(?:[^[\]]|\[[^[\]]*\])*\])/u;
/**
 * A reference with its sheet prefix: cells (A1, A1:B2), whole rows (2:5) or whole columns (A:C). The
 * prefix of another workbook's sheet starts with its number (`[1]Sheet1!`, `'[1]My sheet'!`), so it is
 * never taken for a sheet here. No match starts inside a longer name (`LOG10`, `Total_A1`), which also
 * keeps a long word from being read again from each of its letters.
 */
const REF = /(?<![\p{L}\p{N}_.$'])((?:'(?:[^']|'')+'|(?:\[\d+\](?:[\p{L}_][\p{L}\p{N}_.]*:)?)?[\p{L}_][\p{L}\p{N}_.]*)!)?(?:(\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)(?![\p{L}\p{N}_(!])|(\$?\d+:\$?\d+)(?![\p{L}\p{N}_.])|(\$?[A-Z]{1,3}:\$?[A-Z]{1,3})(?![\p{L}\p{N}_(!]))/gu;

/** The formula with each reference replaced by what `edit` makes of it. */
function mapRefs(text: string, edit: (ref: string, prefix: string | undefined) => string): string {
  // REF can try every position of a long word or quoted name again (quadratic): Excel keeps formulas far shorter than this.
  if (text.length > MAX_FORMULA) throw new XlsxPatchError('This workbook has a formula longer than Excel allows, so its rows cannot be moved safely. Open it in Excel and save it again.');
  return text
    .split(NOT_REFS)
    .map((part, i) => {
      if (i % 2) return part;
      return part.replace(REF, (_whole, prefix: string | undefined, cells: string | undefined, rows: string | undefined, cols: string | undefined) => {
        return `${prefix ?? ''}${edit((cells ?? rows ?? cols)!, prefix)}`;
      });
    })
    .join('');
}

/**
 * A formula with its row numbers moved: each cell or range reference that `applies` (given its sheet
 * prefix, `Sheet1!` or `'My sheet'!`, or undefined for none) gets `shift` on its rows. Text in quotes
 * is left alone. Formulas are stored without the leading `=`. Ranges stay on the sheet (see moveRows).
 */
export function shiftFormula(text: string, applies: (prefix: string | undefined) => boolean, shift: (row: number) => number, tooFar?: () => Error): string {
  return mapRefs(text, (ref, prefix) => (applies(prefix) ? moveRows(ref, shift, tooFar) : ref));
}

/**
 * A reference as a shared formula reads it `rows` down and `cols` across from where it is written: the
 * parts without `$` move, and past the last row or column they start again at the first, as in Excel.
 */
function translateRef(ref: string, rows: number, cols: number): string {
  const wrap = (n: number, max: number) => ((((n - 1) % max) + max) % max) + 1;
  return ref
    .split(':')
    .map((end) => {
      const [, colMark, letters, rowMark, digits] = /^(\$?)([A-Z]*)(\$?)(\d*)$/.exec(end)!;
      // A name that only looks like a cell stays as it is.
      if (Number(digits) > MAX_ROW || colNumber(letters!) > MAX_COL) return end;
      // With no letters (a whole-row end, $5) the $ before the number is read as the column's.
      const rowFixed = !!rowMark || (!letters && !!colMark);
      const col = !letters ? '' : colMark ? `$${letters}` : colLetters(wrap(colNumber(letters) + cols, MAX_COL));
      const row = !digits ? '' : rowFixed ? `$${digits}` : String(wrap(Number(digits) + rows, MAX_ROW));
      return `${col}${row}`;
    })
    .join(':');
}

/** Blanks what is inside the named elements, keeping their own tags and every character's position. */
function blankInside(xml: string, names: readonly string[]): string {
  const tags = new RegExp(`<(/?)(?:\\w+:)?(?:${names.map(escapeRegExp).join('|')})\\b(?:[^>"']|"[^"]*"|'[^']*')*?(/?)>`, 'g');
  let out = '';
  let kept = 0;
  let depth = 0;
  let from = 0;
  for (const m of xml.matchAll(tags)) {
    if (m[2]) continue;
    if (!m[1]) {
      if (depth++ === 0) from = m.index + m[0].length;
    } else if (--depth === 0) {
      out += xml.slice(kept, from) + ' '.repeat(m.index - from);
      kept = m.index;
    }
  }
  return out + xml.slice(kept);
}

/** A drawing with its anchors moved for `count` rows inserted before row `at` (anchor rows count from 0). */
function shiftAnchors(xml: string, at: number, count: number, tooFar: () => Error): string {
  return xml.replace(/<((?:\w+:)?(?:twoCellAnchor|oneCellAnchor))(?=[\s/>])([^>]*?)(?:\/>|>[\s\S]*?<\/\1>)/g, (anchor, _name: string, attrs: string) => {
    const editAs = attrsOf(`<a${attrs}>`).editAs;
    if (editAs === 'absolute') return anchor;
    const end = (tag: string) => {
      // The end is looked for once, from the first start: one without it must not be searched from each.
      const open = new RegExp(`<(?:\\w+:)?${escapeRegExp(tag)}>`).exec(anchor);
      const close = new RegExp(`</(?:\\w+:)?${escapeRegExp(tag)}>`, 'g');
      close.lastIndex = open?.index ?? 0;
      const block = open && close.exec(anchor) ? anchor.slice(open.index, close.lastIndex) : undefined;
      const row = Number(/<(?:\w+:)?row>(\d+)</.exec(block ?? '')?.[1] ?? -1);
      const offset = Number(/<(?:\w+:)?rowOff>(\d+)</.exec(block ?? '')?.[1] ?? 0);
      return { block, row, offset };
    };
    const from = end('from');
    const to = end('to');
    const movesFrom = from.row >= at - 1;
    // What ends on the line where the rows go in stays; what reaches across it is stretched.
    const movesTo = editAs === 'oneCell' ? movesFrom : to.row > at - 1 || (to.row === at - 1 && to.offset > 0);
    // Anchor rows count from 0. A top edge pushed off the sheet is refused; a bottom edge stays on it.
    const move = (block: string, top: boolean) =>
      block.replace(/(<(?:\w+:)?row>)(\d+)/, (_m, open: string, row: string) => {
        const next = Number(row) + count;
        if (top && next >= MAX_ROW) throw tooFar();
        return `${open}${Math.min(next, MAX_ROW - 1)}`;
      });
    let out = anchor;
    if (movesFrom && from.block) out = out.replace(from.block, () => move(from.block!, true));
    if (movesTo && to.block) out = out.replace(to.block, () => move(to.block!, false));
    return out;
  });
}

/** Calls `edit` with the rows of the sheet's sheetData and the namespace prefix, and puts what it returns back. */
function rewriteSheetData(xml: string, edit: (rows: Row[], prefix: string) => Row[]): string {
  const p = /<(\w+:)?worksheet\b/.exec(xml)?.[1] ?? '';
  const m = /<(?:\w+:)?sheetData(?=[\s/>])[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?sheetData>)/.exec(xml);
  if (!m) throw new XlsxPatchError('That sheet has no cells to write to.');
  const rows = edit(parseRows(m[1] ?? ''), p);
  let last = 0;
  let maxCol = 0;
  const body = rows
    .map((r) => {
      const cells = parseCells(r.body);
      if (cells.length) {
        last = Math.max(last, r.r);
        maxCol = Math.max(maxCol, ...cells.map((c) => c.col));
      }
      return r.empty ? r.open : `${r.open}${r.body}</${p}row>`;
    })
    .join('');
  let out = xml.slice(0, m.index) + `<${p}sheetData>${body}</${p}sheetData>` + xml.slice(m.index + m[0].length);
  // The used range Excel reads first; a wrong one is repaired by Excel, so keep it right.
  if (last) out = out.replace(/<(?:\w+:)?dimension\b[^>]*\/>/, () => `<${p}dimension ref="A1:${colLetters(maxCol)}${last}"/>`);
  return out;
}

function writeZip(files: readonly { name: Uint8Array; method: number; crc: number; packed: number; size: number; data: Uint8Array }[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const dosDate = ((2024 - 1980) << 9) | (1 << 5) | 1;
  for (const f of files) {
    const local = new Uint8Array(30 + f.name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, f.method, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, f.crc, true);
    lv.setUint32(18, f.packed, true);
    lv.setUint32(22, f.size, true);
    lv.setUint16(26, f.name.length, true);
    local.set(f.name, 30);
    const c = new Uint8Array(46 + f.name.length);
    const cv = new DataView(c.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, f.method, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, f.crc, true);
    cv.setUint32(20, f.packed, true);
    cv.setUint32(24, f.size, true);
    cv.setUint16(28, f.name.length, true);
    cv.setUint32(42, offset, true);
    c.set(f.name, 46);
    chunks.push(local, f.data);
    central.push(c);
    offset += local.length + f.data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, size, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let p = 0;
  for (const part of [...chunks, ...central, end]) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}
