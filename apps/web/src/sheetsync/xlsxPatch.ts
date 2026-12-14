import { crc32 } from './xlsx';
import { partName, scanXml, workbookParts, XlsxReadError, zipEntries, type ZipEntry } from './xlsxRead';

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
  return { col: colNumber(m[1]!), row: Number(m[2]) };
}

/** The attributes of one start tag. */
function attrsOf(tag: string): Record<string, string> {
  let out: Record<string, string> = {};
  scanXml(tag.endsWith('/>') || tag.endsWith('>') ? tag : `${tag}>`, { open: (_n, a) => void (out = a) });
  return out;
}

/** The tag with one attribute set (or removed, for null), the rest left as written. */
function setAttr(tag: string, name: string, value: string | null): string {
  const re = new RegExp(`\\s${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*("[^"]*"|'[^']*')`);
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
    try {
      return await this.read(name);
    } catch (err) {
      throw new XlsxPatchError(err instanceof Error ? err.message : 'That file is not an Excel workbook (.xlsx).');
    }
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
    scanXml(workbook, { open: (t, a) => void (t === 'sheet' && (sheetId = Math.max(sheetId, Number(a.sheetId) || 0))) });
    // The prefix the workbook gives the relationships namespace (r: almost always).
    const rPrefix = new RegExp(`xmlns:(\\w+)="${NS_REL.replace(/[.]/g, '\\.')}"`).exec(workbook)?.[1];
    const pfx = /<(\w+:)?workbook\b/.exec(workbook)?.[1] ?? '';
    const ns = rPrefix ? '' : ` xmlns:r="${NS_REL}"`;
    const sheetTag = `<${pfx}sheet name="${esc(name)}" sheetId="${sheetId + 1}"${ns} ${rPrefix ?? 'r'}:id="${rid}"/>`;
    const closeSheets = new RegExp(`</${pfx}sheets>`);
    if (!closeSheets.test(workbook)) throw new XlsxPatchError('That file is not an Excel workbook (.xlsx).');
    this.changed.set('xl/workbook.xml', workbook.replace(closeSheets, `${sheetTag}</${pfx}sheets>`));
    this.changed.set(relsName, rels.replace(/<\/Relationships>\s*$/, `<Relationship Id="${rid}" Type="${WORKSHEET_TYPE}" Target="/${part}"/></Relationships>`));
    this.changed.set('[Content_Types].xml', types.replace(/<\/Types>\s*$/, `<Override PartName="/${part}" ContentType="${WORKSHEET_CT}"/></Types>`));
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
    if (calc) workbook = workbook.replace(calc[0], setAttr(calc[0], 'fullCalcOnLoad', '1'));
    else {
      const after = [`</${pfx}definedNames>`, `</${pfx}externalReferences>`, `</${pfx}functionGroups>`, `</${pfx}sheets>`].find((t) => workbook.includes(t));
      if (after) workbook = workbook.replace(after, `${after}<${pfx}calcPr fullCalcOnLoad="1"/>`);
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
      const start = e.local + 30 + view.getUint16(e.local + 26, true) + view.getUint16(e.local + 28, true);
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
  if (last) out = out.replace(/<(?:\w+:)?dimension\b[^>]*\/>/, `<${p}dimension ref="A1:${colLetters(maxCol)}${last}"/>`);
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
