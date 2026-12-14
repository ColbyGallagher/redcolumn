/**
 * Lays an XFA form DOM (xfaForm.ts, after its scripts ran) out as pages: positioned and flowed
 * subforms (tb, lr-tb, rl-tb), tables (layout="table" with columnWidths and colSpan, rows with
 * layout="row"), text (plain and rich: bold, italic, sizes, paragraphs), images, boxes, lines and
 * fields with captions. Flowed content that passes the bottom of a content area goes on to the
 * next content area or page, splitting flowed subforms between their children (a table between its
 * rows), with the subform's overflow leader (a header row, say) repeated at the top of each new
 * page and its trailer at the bottom of each page it leaves. Page areas come from the page set, in
 * order and as many times as their <occur> allows; breakBefore / breakAfter (and the older
 * <break>) start a new content area or page area.
 */

import type { FcValue } from './formCalc';
import { allText, laidOut, occurOf, valueText, xchild, type FormNode, type XfaForm } from './xfaForm';
import { xfaLength, type XNode } from './xfaXml';
import { escapeRegExp } from '@nb/i18n';

export interface TextRun {
  text: string;
  size: number;
  bold: boolean;
  italic: boolean;
}

/** What is drawn: text, rich text, an image, a box, a line, or a field (in points, page space y down). */
export type XfaItem =
  | { kind: 'text'; x: number; y: number; w: number; h: number; text: string; size: number; align: 'left' | 'center' | 'right'; bold: boolean; italic?: true }
  | { kind: 'rich'; x: number; y: number; w: number; h: number; lines: { runs: TextRun[]; align: 'left' | 'center' | 'right'; height: number }[] }
  | { kind: 'image'; x: number; y: number; w: number; h: number; data: Uint8Array; format: 'png' | 'jpeg' }
  | { kind: 'box'; x: number; y: number; w: number; h: number }
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number }
  | { kind: 'field'; name: string; ui: 'text' | 'check' | 'choice' | 'button' | 'signature'; x: number; y: number; w: number; h: number; value: string; options: string[]; size: number; multiline: boolean; readOnly?: true; calculate?: string };

export interface XfaPage {
  width: number;
  height: number;
  items: XfaItem[];
}

interface Box {
  w: number;
  h: number;
  items: XfaItem[];
}

/** A piece of flowed content that is not split: a field, a table row, a positioned subform. */
interface Strip {
  h: number;
  items: XfaItem[];
  /** Start a new content area ('contentArea'), page ('pageArea' or a page area's name) first / after. */
  before?: string;
  after?: string;
  /** The flowed subforms it is part of, outermost first (for their overflow leaders and trailers). */
  owners: FormNode[];
}

export const LINE = 1.2;

/** Rough text width in points (Helvetica's average), for wrapping and growing boxes. */
export const textWidth = (s: string, size: number, bold = false) => s.length * size * (bold ? 0.55 : 0.5);

function wrap(text: string, width: number, size: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && textWidth(next, size) > width) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

const shift = (items: XfaItem[], dx: number, dy: number): XfaItem[] =>
  items.map((it) => (it.kind === 'line' ? { ...it, x1: it.x1 + dx, x2: it.x2 + dx, y1: it.y1 + dy, y2: it.y2 + dy } : { ...it, x: it.x + dx, y: it.y + dy }));

function fontOf(n: XNode, inherited: number): number {
  const f = xchild(n, 'font');
  return f?.attrs.size ? xfaLength(f.attrs.size, inherited) : inherited;
}

const layoutOf = (n: FormNode) => n.tpl.attrs.layout ?? 'position';

/** A border with at least one edge that is not hidden. */
function hasBorder(tpl: XNode): boolean {
  const b = xchild(tpl, 'border');
  if (!b || b.attrs.presence === 'hidden') return false;
  const edges = b.children.filter((c) => c.name === 'edge');
  return edges.length > 0 && edges.some((e) => e.attrs.presence !== 'hidden' && e.attrs.presence !== 'invisible');
}

/** Where a break goes: a page area's name (or #id), 'pageArea' for the next page, 'contentArea'. */
function breaks(tpl: XNode): { before?: string; after?: string } {
  const out: { before?: string; after?: string } = {};
  const target = (b: XNode, which: 'before' | 'after'): string | undefined => {
    if (b.name === 'break') {
      const t = b.attrs[which];
      if (!t || t === 'auto') return undefined;
      return b.attrs[`${which}Target`] ? b.attrs[`${which}Target`]!.replace(/^#/, '') : t;
    }
    const type = b.attrs.targetType ?? 'auto';
    if (type === 'auto') return undefined;
    return b.attrs.target ? b.attrs.target.replace(/^#/, '') : type;
  };
  for (const c of tpl.children) {
    if (c.name === 'breakBefore') out.before = target(c, 'before') ?? out.before;
    else if (c.name === 'breakAfter') out.after = target(c, 'after') ?? out.after;
    else if (c.name === 'break') {
      out.before = target(c, 'before') ?? out.before;
      out.after = target(c, 'after') ?? out.after;
    }
  }
  if (tpl.attrs.breakBefore === 'pageArea') out.before ??= 'pageArea';
  return out;
}

/** The overflow leader and trailer of a flowed subform: nodes in the form, found by SOM name or #id. */
function overflowOf(form: XfaForm, n: FormNode): { leader: FormNode | null; trailer: FormNode | null } {
  const o = xchild(n.tpl, 'overflow') ?? n.tpl.children.find((c) => c.name === 'break' && (c.attrs.overflowLeader || c.attrs.overflowTrailer));
  if (!o) return { leader: null, trailer: null };
  const find = (ref: string | undefined): FormNode | null => {
    if (!ref) return null;
    if (ref.startsWith('#')) {
      const id = ref.slice(1);
      for (const d of form.walk()) if (d.tpl.attrs.id === id) return d;
      return null;
    }
    return form.resolve(n, ref)[0] ?? null;
  };
  return { leader: find(o.attrs.leader ?? o.attrs.overflowLeader), trailer: find(o.attrs.trailer ?? o.attrs.overflowTrailer) };
}

export interface LayoutOptions {
  /** A field's name in the PDF (null: it has none, as when it is hidden). */
  fieldName: (n: FormNode) => string | null;
  /** A field's calculate script, as Acrobat JavaScript, if it has one that could be compiled. */
  calculate?: (n: FormNode) => string | null;
}

export class XfaLayout {
  /** Nodes drawn as leaders or trailers, so they are not drawn twice in the flow. */
  private readonly repeated = new Set<FormNode>();

  constructor(
    private readonly form: XfaForm,
    private readonly opts: LayoutOptions,
  ) {}

  // --- Boxes: one node at its own origin --------------------------------------------------

  box(n: FormNode, avail: number, inherited: number, forcedH: number | null = null, forcedW: number | null = null): Box {
    const size = fontOf(n.tpl, inherited);
    const a = n.tpl.attrs;
    const w = forcedW ?? (a.w ? xfaLength(a.w) : a.minW ? Math.max(xfaLength(a.minW), Math.min(avail, xfaLength(a.maxW, avail))) : avail);
    const fixedH = forcedH ?? (a.h ? xfaLength(a.h) : null);
    const minH = xfaLength(a.minH);
    let box: Box;
    if (n.tag === 'subform' || n.tag === 'exclGroup' || n.tag === 'area' || n.tag === 'subformSet') {
      const inner = this.container(n, w, size);
      const h = fixedH ?? Math.max(minH, inner.h);
      box = { w, h, items: hasBorder(n.tpl) ? [{ kind: 'box', x: 0, y: 0, w, h }, ...inner.items] : inner.items };
    } else if (n.tag === 'draw') box = this.draw(n, w, fixedH, minH, size);
    else box = this.field(n, w, fixedH, minH, size);
    // Invisible: it takes its space, but nothing is drawn.
    return n.presence === 'invisible' ? { ...box, items: [] } : box;
  }

  private margins(n: FormNode, width: number) {
    const m = xchild(n.tpl, 'margin');
    const left = xfaLength(m?.attrs.leftInset);
    const top = xfaLength(m?.attrs.topInset);
    return { left, top, bottom: xfaLength(m?.attrs.bottomInset), inner: width - left - xfaLength(m?.attrs.rightInset) };
  }

  private kids(n: FormNode): FormNode[] {
    return n.children.filter((c) => laidOut(c) && !this.repeated.has(c));
  }

  /** A container's children laid out in `width` points: their items and height. */
  container(n: FormNode, width: number, size: number): Box {
    const layout = layoutOf(n);
    const { left, top, bottom, inner } = this.margins(n, width);
    const kids = this.kids(n);
    const items: XfaItem[] = [];
    let h = 0;
    if (layout === 'position') {
      for (const k of kids) {
        const b = this.box(k, inner, size);
        const { x, y } = this.anchored(k, b);
        items.push(...shift(b.items, x + left, y + top));
        h = Math.max(h, y + top + b.h);
      }
    } else if (layout === 'lr-tb' || layout === 'rl-tb' || layout === 'row') {
      const row = layout === 'row' ? this.row(n, inner, size) : null;
      if (row) {
        items.push(...shift(row.items, left, top));
        h = top + row.h;
      } else {
        let x = 0;
        let y = top;
        let rowH = 0;
        let line: { b: Box; x: number }[] = [];
        const flush = () => {
          for (const { b, x: bx } of line) items.push(...shift(b.items, layout === 'rl-tb' ? left + inner - bx - b.w : left + bx, y));
          line = [];
        };
        for (const k of kids) {
          const b = this.box(k, inner, size);
          if (x > 0 && x + b.w > inner + 0.5) {
            flush();
            y += rowH;
            x = 0;
            rowH = 0;
          }
          line.push({ b, x });
          x += b.w;
          rowH = Math.max(rowH, b.h);
        }
        flush();
        h = y + rowH;
      }
    } else {
      // tb, table and anything else: one under another.
      let y = top;
      for (const k of kids) {
        const b = this.box(k, inner, size);
        items.push(...shift(b.items, left + (layout === 'tb' ? 0 : 0), y));
        y += b.h;
      }
      h = y;
    }
    return { w: width, h: h + bottom, items };
  }

  /** A positioned child's top-left corner, from its x, y and anchorType. */
  private anchored(k: FormNode, b: Box): { x: number; y: number } {
    let x = xfaLength(k.tpl.attrs.x);
    let y = xfaLength(k.tpl.attrs.y);
    const anchor = k.tpl.attrs.anchorType ?? 'topLeft';
    if (/Center$/.test(anchor)) x -= b.w / 2;
    else if (/Right$/.test(anchor)) x -= b.w;
    if (/^middle/.test(anchor)) y -= b.h / 2;
    else if (/^bottom/.test(anchor)) y -= b.h;
    return { x, y };
  }

  /** The table a row belongs to (its nearest ancestor with layout="table"). */
  private tableOf(n: FormNode): FormNode | null {
    for (let p = n.parent; p; p = p.parent) if (layoutOf(p) === 'table') return p;
    return null;
  }

  /**
   * A row: its cells side by side in the table's column widths (colSpan joins columns; -1 shares
   * what is left), all as tall as the tallest.
   */
  private row(n: FormNode, inner: number, size: number): Box | null {
    const table = this.tableOf(n);
    const cols = (table?.tpl.attrs.columnWidths ?? n.tpl.attrs.columnWidths ?? '').split(/\s+/).filter(Boolean).map((v) => xfaLength(v, -1));
    const kids = this.kids(n);
    if (!kids.length) return { w: inner, h: 0, items: [] };
    const fixed = cols.filter((c) => c >= 0).reduce((s, c) => s + c, 0);
    const flexible = cols.filter((c) => c < 0).length;
    const tableW = table ? this.margins(table, table.tpl.attrs.w ? xfaLength(table.tpl.attrs.w) : inner).inner : inner;
    const widths = cols.map((c) => (c >= 0 ? c : Math.max(0, (tableW - fixed) / Math.max(1, flexible))));
    let col = 0;
    const cells = kids.map((k) => {
      const span = Number(k.tpl.attrs.colSpan ?? 1);
      const take = span < 0 ? widths.length - col : Math.max(1, span);
      const w = widths.length ? widths.slice(col, col + take).reduce((s, c) => s + c, 0) : k.tpl.attrs.w ? xfaLength(k.tpl.attrs.w) : inner / kids.length;
      const x = widths.slice(0, col).reduce((s, c) => s + c, 0);
      col += take;
      return { k, w, x };
    });
    const rowH = Math.max(...cells.map((c) => this.box(c.k, c.w, size, null, c.w).h));
    const items: XfaItem[] = [];
    for (const c of cells) items.push(...shift(this.box(c.k, c.w, size, rowH, c.w).items, c.x, 0));
    return { w: inner, h: rowH, items };
  }

  private draw(n: FormNode, w: number, fixedH: number | null, minH: number, size: number): Box {
    const content = xchild(n.tpl, 'value')?.children[0];
    const border = hasBorder(n.tpl);
    if (content?.name === 'rectangle' || content?.name === 'arc') {
      const h = fixedH ?? minH;
      return { w, h, items: [{ kind: 'box', x: 0, y: 0, w, h }] };
    }
    if (content?.name === 'line') {
      const h = fixedH ?? minH;
      const slope = content.attrs.slope === '/';
      return { w, h, items: [{ kind: 'line', x1: 0, y1: slope ? h : 0, x2: w, y2: slope ? 0 : h }] };
    }
    if (content?.name === 'image') {
      const h = fixedH ?? minH;
      const img = imageItem(content, allText(content), w, h);
      return { w, h, items: [...(img ? [img] : [{ kind: 'box' as const, x: 0, y: 0, w, h }])] };
    }
    const align = alignOf(n.tpl);
    const font = xchild(n.tpl, 'font');
    if (content?.name === 'exData' && /html|xml/i.test(content.attrs.contentType ?? 'text/html') && n.value === null) {
      const lines = richLines(content, w, size, font?.attrs.weight === 'bold', font?.attrs.posture === 'italic', align);
      const textH = lines.reduce((s, l) => s + l.height, 0);
      const h = fixedH ?? Math.max(minH, textH + 2);
      const items: XfaItem[] = lines.length ? [{ kind: 'rich', x: 0, y: 0, w, h, lines }] : [];
      return { w, h, items: border ? [{ kind: 'box', x: 0, y: 0, w, h }, ...items] : items };
    }
    const text = (n.value !== null ? valueText(n.value) : allText(content)).trim();
    const lines = text ? wrap(text, w, size) : [];
    const h = fixedH ?? Math.max(minH, lines.length * size * LINE + 2);
    const items: XfaItem[] = [];
    if (border) items.push({ kind: 'box', x: 0, y: 0, w, h });
    if (text) items.push({ kind: 'text', x: 0, y: 0, w, h, text: lines.join('\n'), size, align, bold: font?.attrs.weight === 'bold', ...(font?.attrs.posture === 'italic' ? { italic: true as const } : {}) });
    return { w, h, items };
  }

  private field(n: FormNode, w: number, fixedH: number | null, minH: number, size: number): Box {
    const uiNode = xchild(n.tpl, 'ui')?.children.find((c) => c.name !== 'extras' && c.name !== 'picture');
    const ui: 'text' | 'check' | 'choice' | 'button' | 'signature' | 'image' = uiNode?.name === 'checkButton' ? 'check' : uiNode?.name === 'choiceList' ? 'choice' : uiNode?.name === 'button' ? 'button' : uiNode?.name === 'signature' ? 'signature' : uiNode?.name === 'imageEdit' ? 'image' : 'text';
    const caption = xchild(n.tpl, 'caption');
    const captionText = caption && caption.attrs.presence !== 'hidden' && caption.attrs.presence !== 'invisible' ? allText(xchild(caption, 'value')).trim() : '';
    const placement = caption?.attrs.placement ?? 'left';
    const lineH = size * LINE + 4;
    let h = fixedH ?? Math.max(minH, ui === 'check' ? size + 4 : lineH);
    const reserve = caption?.attrs.reserve ? xfaLength(caption.attrs.reserve) : captionText ? (placement === 'top' || placement === 'bottom' ? lineH : Math.min(w / 2, textWidth(captionText, size) + 6)) : 0;
    if (fixedH === null && captionText && (placement === 'top' || placement === 'bottom')) h = Math.max(h, reserve + lineH);
    const items: XfaItem[] = [];
    let fx = 0;
    let fy = 0;
    let fw = w;
    let fh = h;
    if (captionText && ui !== 'button') {
      const cap = { kind: 'text' as const, text: captionText, size, align: 'left' as const, bold: false };
      if (placement === 'top') {
        items.push({ ...cap, x: 0, y: 0, w, h: reserve });
        fy = reserve;
        fh = h - reserve;
      } else if (placement === 'bottom') {
        items.push({ ...cap, x: 0, y: h - reserve, w, h: reserve });
        fh = h - reserve;
      } else if (placement === 'right') {
        items.push({ ...cap, x: w - reserve, y: 0, w: reserve, h });
        fw = w - reserve;
      } else {
        items.push({ ...cap, x: 0, y: 0, w: reserve, h });
        fx = reserve;
        fw = w - reserve;
      }
    }
    const name = this.opts.fieldName(n);
    const extra = { ...(n.readOnly ? { readOnly: true as const } : {}), ...(() => {
      const js = this.opts.calculate?.(n);
      return js ? { calculate: js } : {};
    })() };
    if (ui === 'image') {
      const img = n.data ? imageItem(n.data, allText(n.data), fw, fh) : null;
      items.push(img ? shift([img], fx, fy)[0]! : { kind: 'box', x: fx, y: fy, w: fw, h: fh });
    } else if (ui === 'check') {
      const on = n.items.save[0] ?? '1';
      const value = n.value !== null && valueText(n.value) === on ? 'Yes' : 'Off';
      const box = Math.min(fh, fw, size + 4);
      if (name) items.push({ kind: 'field', name, ui, x: fx, y: fy + (fh - box) / 2, w: box, h: box, value, options: [], size, multiline: false, ...extra });
    } else if (ui === 'button') {
      items.push({ kind: 'box', x: 0, y: 0, w, h });
      if (captionText) items.push({ kind: 'text', x: 0, y: 0, w, h, text: captionText, size, align: 'center', bold: false });
    } else if (name) {
      const multiline = uiNode?.name === 'textEdit' && (xchild(uiNode, 'multiLine') !== undefined || uiNode.attrs.multiLine === '1');
      const display = displayValue(n, n.value);
      items.push({ kind: 'field', name, ui, x: fx, y: fy, w: Math.max(1, fw), h: Math.max(1, fh), value: display, options: [...n.items.display], size, multiline, ...extra });
    }
    return { w, h, items };
  }

  // --- Strips: flowed content, split where it may be ------------------------------------------

  /** A flowed subform splits between its children unless it keeps itself together. */
  private splits(n: FormNode): boolean {
    if (n.tag !== 'subform' && n.tag !== 'subformSet' && n.tag !== 'area') return false;
    const layout = layoutOf(n);
    if (layout !== 'tb' && layout !== 'table') return false;
    if (xchild(n.tpl, 'keep')?.attrs.intact === 'contentArea' || xchild(n.tpl, 'keep')?.attrs.intact === 'pageArea') return false;
    return !n.tpl.attrs.h;
  }

  strips(n: FormNode, width: number, size: number, owners: FormNode[], areaH: number): Strip[] {
    const br = breaks(n.tpl);
    let out: Strip[];
    const own = fontOf(n.tpl, size);
    if (this.splits(n) && !(hasBorder(n.tpl) && this.box(n, width, size).h <= areaH)) {
      const w = n.tpl.attrs.w ? xfaLength(n.tpl.attrs.w) : width;
      const { left, top, bottom, inner } = this.margins(n, w);
      const inside = [...owners, n];
      out = [];
      if (top) out.push({ h: top, items: [], owners: inside });
      for (const k of this.kids(n)) for (const s of this.strips(k, inner, own, inside, areaH)) out.push({ ...s, items: shift(s.items, left, 0) });
      if (bottom) out.push({ h: bottom, items: [], owners: inside });
      if (!out.length) out.push({ h: 0, items: [], owners: inside });
    } else {
      const b = this.box(n, width, size);
      out = [{ h: b.h, items: b.items, owners }];
    }
    if (br.before) out[0] = { ...out[0]!, before: br.before };
    if (br.after) out[out.length - 1] = { ...out.at(-1)!, after: br.after };
    return out;
  }

  // --- Pages -------------------------------------------------------------------------------

  pages(): XfaPage[] {
    const root = this.form.root;
    const areas = pageAreasOf(this.form.template.pageSet);
    // Leaders and trailers are drawn where a split needs them, not in the flow.
    for (const d of this.form.walk()) {
      const { leader, trailer } = overflowOf(this.form, d);
      if (leader && leader.parent !== d) this.repeated.add(leader);
      if (trailer) this.repeated.add(trailer);
    }
    const pager = new Pager(areas, (pa) => this.master(pa));
    if (layoutOf(root) === 'position') {
      // A positioned root: each child where it says, on the current page.
      let page = pager.page();
      for (const k of this.kids(root)) {
        const br = breaks(k.tpl);
        if (br.before) page = pager.next(br.before);
        const b = this.box(k, page.area.w, 10);
        const { x, y } = this.anchored(k, b);
        page.page.items.push(...shift(b.items, page.area.x + x, page.area.y + y));
        if (br.after) page = pager.next(br.after);
      }
      return pager.pages;
    }
    const first = pager.page();
    const strips = this.strips(root, first.area.w, 10, [], first.area.h);
    let at = pager.page();
    let y = 0;
    let previous: Strip | null = null;
    const trailerH = (owners: FormNode[]) => owners.reduce((s, o) => s + (overflowOf(this.form, o).trailer ? this.box(overflowOf(this.form, o).trailer!, at.area.w, 10).h : 0), 0);
    const place = (items: XfaItem[], h: number) => {
      at.page.items.push(...shift(items, at.area.x, at.area.y + y));
      y += h;
    };
    for (const s of strips) {
      if (s.before && (y > 0 || previous)) {
        if (s.before !== 'contentArea' || y > 0) {
          at = pager.next(s.before);
          y = 0;
        }
      }
      // Owners the break splits: those this strip shares with the one before it.
      const split = previous ? s.owners.filter((o) => previous!.owners.includes(o)) : [];
      if (y > 0 && y + s.h + trailerH(split) > at.area.h + 0.01) {
        for (const o of split) {
          const t = overflowOf(this.form, o).trailer;
          if (t && laidOut(t)) {
            const b = this.box(t, at.area.w, 10);
            place(b.items, b.h);
          }
        }
        at = pager.next('contentArea');
        y = 0;
        for (const o of split) {
          const l = overflowOf(this.form, o).leader;
          if (l && laidOut(l)) {
            const b = this.box(l, at.area.w, 10);
            place(b.items, b.h);
          }
        }
      }
      place(s.items, s.h);
      if (s.after) {
        at = pager.next(s.after);
        y = 0;
      }
      previous = s;
    }
    return pager.pages;
  }

  /** A page area's own content (headers, footers, page furniture), positioned on its page. */
  private master(pa: XNode): XfaItem[] {
    const node = this.form.masterNode(pa);
    const out: XfaItem[] = [];
    for (const k of this.kids(node)) {
      const b = this.box(k, xfaLength(pa.attrs.w, 612), 10);
      const { x, y } = this.anchored(k, b);
      out.push(...shift(b.items, x, y));
    }
    return out;
  }
}

/** A page area's size and content areas. */
interface PageArea {
  tpl: XNode;
  name: string;
  id: string;
  width: number;
  height: number;
  areas: { x: number; y: number; w: number; h: number }[];
  max: number;
}

function pageAreasOf(pageSet: XNode | undefined): PageArea[] {
  const out: PageArea[] = [];
  const visit = (ps: XNode) => {
    for (const c of ps.children) {
      if (c.name === 'pageSet') visit(c);
      if (c.name !== 'pageArea') continue;
      const medium = xchild(c, 'medium');
      const landscape = medium?.attrs.orientation === 'landscape';
      const short = xfaLength(medium?.attrs.short, 612);
      const long = xfaLength(medium?.attrs.long, 792);
      const [width, height] = landscape ? [long, short] : [short, long];
      const areas = c.children
        .filter((a) => a.name === 'contentArea')
        .map((a) => {
          const x = xfaLength(a.attrs.x, 36);
          const y = xfaLength(a.attrs.y, 36);
          return { x, y, w: a.attrs.w ? xfaLength(a.attrs.w) : width - 2 * x, h: a.attrs.h ? xfaLength(a.attrs.h) : height - 2 * y };
        });
      const occ = xchild(c, 'occur');
      out.push({ tpl: c, name: c.attrs.name ?? '', id: c.attrs.id ?? '', width, height, areas: areas.length ? areas : [{ x: 36, y: 36, w: width - 72, h: height - 72 }], max: occ ? occurOf(c).max : -1 });
    }
  };
  if (pageSet) visit(pageSet);
  if (!out.length) out.push({ tpl: { name: 'pageArea', attrs: {}, children: [], text: '' }, name: '', id: '', width: 612, height: 792, areas: [{ x: 36, y: 36, w: 540, h: 720 }], max: -1 });
  return out;
}

/** Hands out content areas: in order within a page, then pages in page-set order. */
class Pager {
  readonly pages: XfaPage[] = [];
  private areaIndex = 0;
  private current = 0;
  private readonly used = new Map<PageArea, number>();
  private cur: { page: XfaPage; area: { x: number; y: number; w: number; h: number } } | null = null;

  constructor(
    private readonly areas: PageArea[],
    private readonly master: (pa: XNode) => XfaItem[],
  ) {}

  page() {
    if (!this.cur) this.newPage(this.areas[0]!);
    return this.cur!;
  }

  private newPage(pa: PageArea) {
    this.used.set(pa, (this.used.get(pa) ?? 0) + 1);
    this.current = this.areas.indexOf(pa);
    const page: XfaPage = { width: pa.width, height: pa.height, items: this.master(pa.tpl) };
    this.pages.push(page);
    this.areaIndex = 0;
    this.cur = { page, area: pa.areas[0]! };
  }

  /** The next content area: 'contentArea' (the next one on this page, else a new page), 'pageArea' or a named page area. */
  next(target: string) {
    const here = this.areas[this.current]!;
    if (target === 'contentArea' && this.areaIndex + 1 < here.areas.length) {
      this.areaIndex++;
      this.cur = { page: this.cur!.page, area: here.areas[this.areaIndex]! };
      return this.cur;
    }
    const named = this.areas.find((a) => a.name === target || a.id === target);
    if (named) this.newPage(named);
    else {
      // The same page area while its occur allows, then the next in order; the last repeats.
      let i = this.current;
      while (i < this.areas.length - 1 && this.areas[i]!.max !== -1 && (this.used.get(this.areas[i]!) ?? 0) >= this.areas[i]!.max) i++;
      this.newPage(this.areas[i]!);
    }
    return this.cur!;
  }
}

function alignOf(tpl: XNode): 'left' | 'center' | 'right' {
  const a = xchild(tpl, 'para')?.attrs.hAlign;
  return a === 'center' ? 'center' : a === 'right' ? 'right' : 'left';
}

/** A field's value as shown: a choice list shows the display text of its saved value. */
function displayValue(n: FormNode, v: FcValue): string {
  const t = valueText(v);
  const i = n.items.save.indexOf(t);
  return i >= 0 && n.items.display[i] !== undefined ? n.items.display[i]! : t;
}

// --- Rich text --------------------------------------------------------------------------------

interface RichStyle {
  bold: boolean;
  italic: boolean;
  size: number;
}

function styleOf(el: XNode, s: RichStyle): RichStyle {
  const out = { ...s };
  if (el.name === 'b' || el.name === 'strong') out.bold = true;
  if (el.name === 'i' || el.name === 'em') out.italic = true;
  const css = el.attrs.style ?? '';
  const prop = (name: string) => new RegExp(`(?:^|;)\\s*${escapeRegExp(name)}\\s*:\\s*([^;]+)`, 'i').exec(css)?.[1]?.trim();
  const weight = prop('font-weight');
  if (weight) out.bold = weight === 'bold' || Number(weight) >= 600;
  const style = prop('font-style');
  if (style) out.italic = style === 'italic' || style === 'oblique';
  const size = prop('font-size');
  if (size) out.size = xfaLength(size.replace(/px$/, 'pt'), s.size);
  return out;
}

/**
 * Rich text (XHTML in exData) as wrapped lines of runs: paragraphs (<p>, <div>, <br/>), bold
 * (<b>, <strong>, font-weight), italic (<i>, <em>, font-style), font-size and text-align.
 */
export function richLines(exData: XNode, width: number, size: number, bold: boolean, italic: boolean, align: 'left' | 'center' | 'right'): { runs: TextRun[]; align: 'left' | 'center' | 'right'; height: number }[] {
  type Para = { runs: TextRun[]; align: 'left' | 'center' | 'right' };
  const paras: Para[] = [];
  let para: Para | null = null;
  const open = (a: 'left' | 'center' | 'right') => {
    para = { runs: [], align: a };
    paras.push(para);
  };
  const walk = (el: XNode, s: RichStyle, a: 'left' | 'center' | 'right') => {
    for (const c of el.content ?? el.children) {
      if (typeof c === 'string') {
        const t = c.replace(/\s+/g, ' ');
        if (!t.trim() && !para) continue;
        if (!para) open(a);
        para!.runs.push({ text: t, size: s.size, bold: s.bold, italic: s.italic });
        continue;
      }
      const st = styleOf(c, s);
      const ta = /text-align\s*:\s*(center|right|left)/i.exec(c.attrs.style ?? '')?.[1]?.toLowerCase() as Para['align'] | undefined;
      if (c.name === 'br') {
        open(a);
        continue;
      }
      if (c.name === 'p' || c.name === 'div' || c.name === 'li') {
        open(ta ?? a);
        walk(c, st, ta ?? a);
        para = null;
      } else walk(c, st, ta ?? a);
    }
  };
  walk(exData, { bold, italic, size }, align);
  const out: { runs: TextRun[]; align: 'left' | 'center' | 'right'; height: number }[] = [];
  for (const p of paras) {
    // Words with their style, wrapped to the width.
    const words: TextRun[] = [];
    for (const r of p.runs) {
      for (const [i, part] of r.text.split(/(\s+)/).entries()) {
        if (!part) continue;
        if (i % 2 === 1) {
          if (words.length) words[words.length - 1] = { ...words.at(-1)!, text: words.at(-1)!.text + ' ' };
          continue;
        }
        words.push({ ...r, text: part });
      }
    }
    let line: TextRun[] = [];
    let lw = 0;
    const push = () => {
      const runs = mergeRuns(line);
      if (runs.length) runs[runs.length - 1] = { ...runs.at(-1)!, text: runs.at(-1)!.text.trimEnd() };
      out.push({ runs, align: p.align, height: Math.max(size, ...line.map((r) => r.size)) * LINE });
      line = [];
      lw = 0;
    };
    for (const w of words) {
      const ww = textWidth(w.text, w.size, w.bold);
      if (line.length && lw + textWidth(w.text.trimEnd(), w.size, w.bold) > width) push();
      line.push(w);
      lw += ww;
    }
    push();
  }
  return out;
}

function mergeRuns(runs: TextRun[]): TextRun[] {
  const out: TextRun[] = [];
  for (const r of runs) {
    const last = out.at(-1);
    if (last && last.bold === r.bold && last.italic === r.italic && last.size === r.size) out[out.length - 1] = { ...last, text: last.text + r.text };
    else out.push({ ...r });
  }
  return out;
}

// --- Images -----------------------------------------------------------------------------------

/** An embedded image (base64 PNG or JPEG), fitted in the box as its aspect says. */
function imageItem(el: XNode, base64: string, w: number, h: number): XfaItem | null {
  const data = decodeBase64(base64.replace(/\s+/g, ''));
  if (!data || data.length < 8) return null;
  const png = data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
  const jpeg = data[0] === 0xff && data[1] === 0xd8;
  if (!png && !jpeg) return null;
  const size = png ? pngSize(data) : jpegSize(data);
  if (!size || !w || !h) return { kind: 'image', x: 0, y: 0, w, h, data, format: png ? 'png' : 'jpeg' };
  const aspect = el.attrs.aspect ?? 'fit';
  let iw = w;
  let ih = h;
  if (aspect === 'fit') {
    const k = Math.min(w / size.w, h / size.h);
    iw = size.w * k;
    ih = size.h * k;
  } else if (aspect === 'none' || aspect === 'actual') {
    iw = size.w;
    ih = size.h;
  } else if (aspect === 'width') {
    iw = w;
    ih = (size.h * w) / size.w;
  } else if (aspect === 'height') {
    ih = h;
    iw = (size.w * h) / size.h;
  }
  return { kind: 'image', x: 0, y: 0, w: iw, h: ih, data, format: png ? 'png' : 'jpeg' };
}

function decodeBase64(s: string): Uint8Array | null {
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function pngSize(d: Uint8Array): { w: number; h: number } | null {
  if (d.length < 24) return null;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return { w: v.getUint32(16), h: v.getUint32(20) };
}

function jpegSize(d: Uint8Array): { w: number; h: number } | null {
  let i = 2;
  while (i + 9 < d.length) {
    if (d[i] !== 0xff) return null;
    const marker = d[i + 1]!;
    const len = (d[i + 2]! << 8) | d[i + 3]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { h: (d[i + 5]! << 8) | d[i + 6]!, w: (d[i + 7]! << 8) | d[i + 8]! };
    i += 2 + len;
  }
  return null;
}

