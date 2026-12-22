import { crc32 } from './xlsx';
import { partName, scanXml, workbookParts, XlsxReadError, zipEntries, type ZipEntry } from './xlsxRead';
import { escapeRegExp } from '@nb/i18n';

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

/** One end of a range: a cell, or for a whole-column (C:C) or whole-row (1:5) range only the part it names. */
function rangeEnd(ref: string): { col?: number; row?: number } {
  if (/^\$?[A-Za-z]{1,3}$/.test(ref)) return { col: colNumber(ref.replace('$', '')) };
  if (/^\$?\d+$/.test(ref)) return { row: Number(ref.replace('$', '')) };
  return splitRef(ref);
}

/** The attributes of one start tag. */
function attrsOf(tag: string): Record<string, string> {
  let out: Record<string, string> = {};
  scanXml(tag.endsWith('/>') || tag.endsWith('>') ? tag : `${tag}>`, { open: (_n, a) => void (out = a) });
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
 * read the text a bounded number of times. On damaged XML (an end tag missing, a `<` inside a tag)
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

const CELL = /<(?:\w+:)?c\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:\/>|>[\s\S]*?<\/(?:\w+:)?c>)/g;
const ROW = /<(?:\w+:)?row\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:\/>|>[\s\S]*?<\/(?:\w+:)?row>)/g;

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
}

/** The sheet's cells as rows of values, for replacing a whole sheet. */
export type PatchTable = readonly (readonly PatchValue[])[];

/** A workbook opened for changes. Make the changes, then `bytes()`. */
export class WorkbookPatch {
  private zip: Uint8Array;
  private entries: Map<string, ZipEntry>;
  private changed = new Map<string, string>();
  private removed = new Set<string>();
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

  private async sheetXml(name: string): Promise<{ entry: SheetEntry; xml: string }> {
    const entry = this.sheet(name);
    if (!entry) throw new XlsxPatchError(`The workbook has no sheet named “${name}”.`);
    const xml = entry.part ? await this.text(entry.part) : null;
    if (xml === null || !/<(?:\w+:)?sheetData\b/.test(xml)) throw new XlsxPatchError(`“${name}” is not a sheet of cells (it may be a chart).`);
    return { entry, xml };
  }

  /** Writes values into cells of one sheet, keeping each cell's formatting. */
  async setCells(sheet: string, cells: readonly { cell: string; value: PatchValue }[], opts: SetCellOptions = {}): Promise<void> {
    const { entry, xml } = await this.sheetXml(sheet);
    const wanted = new Map<number, Map<number, PatchValue>>();
    for (const c of cells) {
      const { col, row } = splitRef(c.cell);
      if (!wanted.has(row)) wanted.set(row, new Map());
      wanted.get(row)!.set(col, c.value);
    }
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
          const problem = old ? formulaProblem(old, ref, !!opts.replaceFormulas) : null;
          if (problem) throw new XlsxPatchError(problem);
          const next = { col, xml: cellXml(p, ref, value, styleOf(old)) };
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
    await this.recalcOnOpen();
  }

  /** A cell's style index (`s`), or null when it has none or is not written. */
  async cellStyle(sheet: string, row: number, col: number): Promise<string | null> {
    return (await this.columnStyles(sheet, col)).get(row) ?? null;
  }

  /** The style index of each written cell of a column, by row. One pass over the sheet, for looks compared over many rows. */
  async columnStyles(sheet: string, col: number): Promise<Map<number, string | null>> {
    const { xml } = await this.sheetXml(sheet);
    const data = /<(?:\w+:)?sheetData\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?sheetData>)/.exec(xml)?.[1] ?? '';
    return new Map(parseRows(data).map((r) => [r.r, styleOf(parseCells(r.body).find((c) => c.col === col)?.xml)]));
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
    const shiftRef = (ref: string) => ref.replace(/(\$?[A-Z]{1,3}\$?)(\d+)/g, (_m, c: string, r: string) => `${c}${shiftRow(Number(r))}`);
    const shiftList = (refs: string) => refs.split(/\s+/).map(shiftRef).join(' ');
    const own = (prefix: string | undefined) => {
      if (!prefix) return false;
      const name = prefix.slice(0, -1);
      return (name.startsWith("'") ? name.slice(1, -1).replace(/''/g, "'") : name).toLowerCase() === sheet.toLowerCase();
    };
    const formula = (text: string, here: boolean) => shiftFormula(text, (prefix) => (prefix ? own(prefix) : here), shiftRow);
    const formulasIn = (src: string, here: boolean) =>
      src.replace(/(<(?:\w+:)?f\b)([^>]*?)(\/>|>([\s\S]*?)<\/(?:\w+:)?f>)/g, (whole, open: string, attrs: string, _rest: string, text: string | undefined) => {
        const a = here ? attrs.replace(/\bref="([^"]+)"/, (_m, r: string) => `ref="${shiftRef(r)}"`) : attrs;
        if (text === undefined) return `${open}${a}/>`;
        return `${open}${a}>${formula(text, here)}</${whole.match(/<\/((?:\w+:)?f)>$/)![1]}>`;
      });
    const template = new Map<number, string>();
    let out = rewriteSheetData(formulasIn(xml, true), (rows, p) => {
      const source = rows.find((r) => r.r === styleFrom);
      if (source) for (const c of parseCells(source.body)) {
        const s = styleOf(c.xml);
        if (s) template.set(c.col, s);
      }
      const moved = rows.map((r) => {
        if (r.r < at) return r;
        const nr = r.r + count;
        const body = r.body.replace(/(<(?:\w+:)?c\b[^>]*?\br=")([A-Z]{1,3})(\d+)"/g, (_m, pre: string, c: string) => `${pre}${c}${nr}"`);
        return { ...r, r: nr, open: setAttr(r.open, 'r', String(nr)), body };
      });
      const fresh = Array.from({ length: count }, (_, i) => {
        const r = at + i;
        const body = [...template].sort((a, b) => a[0] - b[0]).map(([c, s]) => `<${p}c r="${colLetters(c)}${r}" s="${esc(s)}"/>`).join('');
        return { r, open: `<${p}row r="${r}">`, body, empty: false };
      });
      return [...moved.filter((r) => r.r < at), ...fresh, ...moved.filter((r) => r.r >= at)];
    });
    out = out
      .replace(/(<(?:\w+:)?mergeCell\b[^>]*\bref=")([^"]+)"/g, (_m, pre: string, ref: string) => `${pre}${shiftRef(ref)}"`)
      .replace(/(<(?:\w+:)?(?:dataValidation|conditionalFormatting|selection)\b[^>]*\bsqref=")([^"]+)"/g, (_m, pre: string, ref: string) => `${pre}${shiftList(ref)}"`)
      .replace(/(<(?:\w+:)?(?:hyperlink|autoFilter)\b[^>]*\bref=")([^"]+)"/g, (_m, pre: string, ref: string) => `${pre}${shiftRef(ref)}"`)
      .replace(/(<(?:\w+:)?formula1?\b[^>]*>|<(?:\w+:)?formula2\b[^>]*>)([^<]*)/g, (_m, open: string, text: string) => `${open}${formula(text, true)}`);
    this.changed.set(entry.part, out);
    // Other sheets' formulas that point at this sheet, and the workbook's names.
    for (const other of this.sheets) {
      if (other === entry || !other.part) continue;
      const src = await this.text(other.part);
      if (src === null || !src.includes('!')) continue;
      const next = formulasIn(src, false);
      if (next !== src) this.changed.set(other.part, next);
    }
    const workbook = (await this.text('xl/workbook.xml'))!;
    this.changed.set('xl/workbook.xml', workbook.replace(/(<(?:\w+:)?definedName\b[^>]*>)([^<]*)/g, (_m, open: string, text: string) => `${open}${formula(text, false)}`));
    await this.recalcOnOpen();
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
    for (const m of xml.matchAll(/<(?:\w+:)?dataValidation\b[^>]*\bsqref="([^"]+)"/g)) {
      for (const range of m[1]!.split(/\s+/)) {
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
    const existing = /<(?:\w+:)?dataValidations\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?dataValidations>/.exec(xml);
    if (existing) {
      const n = (existing[2]!.match(/<(?:\w+:)?dataValidation\b/g) ?? []).length + 1;
      const open = setAttr(`<${p}dataValidations${existing[1]}>`, 'count', String(n));
      this.changed.set(entry.part, xml.replace(existing[0], () => `${open}${existing[2]}${rule}</${p}dataValidations>`));
      return;
    }
    // In the place the format gives it: after these elements, before the rest.
    const before = ['hyperlinks', 'printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks', 'customProperties', 'cellWatches', 'ignoredErrors', 'smartTags', 'drawing', 'legacyDrawing', 'legacyDrawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst'];
    const block = `<${p}dataValidations count="1">${rule}</${p}dataValidations>`;
    const at = before.map((t) => xml.search(new RegExp(`<(?:\\w+:)?${escapeRegExp(t)}\\b`))).filter((i) => i >= 0).sort((a, b) => a - b)[0];
    const close = xml.search(/<\/(?:\w+:)?worksheet>/);
    const i = at ?? close;
    this.changed.set(entry.part, xml.slice(0, i) + block + xml.slice(i));
  }

  /**
   * Replaces every cell of a sheet with the table (row 1 first), keeping the formatting of cells that
   * are written again; adds the sheet when the workbook has none of that name. `state` hides it.
   */
  async replaceSheet(name: string, table: PatchTable, state?: 'visible' | 'hidden' | 'veryHidden'): Promise<void> {
    if (!this.sheet(name)) await this.addSheet(name);
    const { entry, xml } = await this.sheetXml(name);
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
        return { r, open: old ? setAttr(old.empty ? old.open.replace(/\/>$/, '>') : old.open, 'spans', null) : `<${p}row r="${r}">`, body, empty: false };
      });
    }));
    if (state) await this.setState(name, state);
    await this.recalcOnOpen();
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

/**
 * A formula with its row numbers moved: each cell or range reference that `applies` (given its sheet
 * prefix, `Sheet1!` or `'My sheet'!`, or undefined for none) gets `shift` on its rows. Text in quotes
 * is left alone. Formulas are stored without the leading `=`.
 */
export function shiftFormula(text: string, applies: (prefix: string | undefined) => boolean, shift: (row: number) => number): string {
  // REF can try every position of a long word or quoted name again (quadratic): Excel keeps formulas far shorter than this.
  if (text.length > MAX_FORMULA) throw new XlsxPatchError('This workbook has a formula longer than Excel allows, so its rows cannot be moved safely. Open it in Excel and save it again.');
  const REF = /((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)(?![\w(!])/g;
  return text
    .split(/("(?:[^"]|"")*")/)
    .map((part, i) => {
      if (i % 2) return part;
      return part.replace(REF, (whole, prefix: string | undefined, ref: string, offset: number, all: string) => {
        // Part of a longer name (`LOG10`, `Total_A1`) is not a reference.
        const before = all[offset - 1];
        if (before && /[\w.$]/.test(before)) return whole;
        if (!applies(prefix)) return whole;
        return `${prefix ?? ''}${ref.replace(/(\$?[A-Z]{1,3}\$?)(\d+)/g, (_m, c: string, r: string) => `${c}${shift(Number(r))}`)}`;
      });
    })
    .join('');
}

/** Calls `edit` with the rows of the sheet's sheetData and the namespace prefix, and puts what it returns back. */
function rewriteSheetData(xml: string, edit: (rows: Row[], prefix: string) => Row[]): string {
  const p = /<(\w+:)?worksheet\b/.exec(xml)?.[1] ?? '';
  const m = /<(?:\w+:)?sheetData\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?sheetData>)/.exec(xml);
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
