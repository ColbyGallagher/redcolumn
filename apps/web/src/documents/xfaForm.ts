/**
 * The XFA form DOM: an XFA template merged with its data (XFA 3.3, "Basic Data Binding"). Each
 * subform appears as many times as its <occur> and the data say (min, max, initial; one instance
 * per matching data group); fields take their values from the data group of the subform they sit
 * in. Scripts (xfaScripts.ts) then read and change it through SOM references (`Row[*].Amount`,
 * `$.presence`, `_Row.addInstance()`), and the layout (xfaLayout.ts) draws what is left visible.
 *
 * The template and data come from files that may be hostile. The XML reader bounds their size and
 * nesting; MAX_FORM_NODES, MAX_FORM_WORK and MAX_FORM_TEXT bound what a small file can make of
 * them, and `truncated` says when one of them left something out. Lookups are remembered per XML
 * element, so the trees must not be changed once read.
 */

import type { FcValue } from './formCalc';
import { parseXml, type XNode } from './xfaXml';

export type Presence = 'visible' | 'hidden' | 'invisible' | 'inactive';
export type NodeTag = 'subform' | 'subformSet' | 'area' | 'exclGroup' | 'field' | 'draw';

const CONTAINERS = new Set(['subform', 'subformSet', 'area', 'exclGroup', 'field', 'draw']);

export interface FormNode {
  tag: NodeTag;
  /** The template element this node was made from. */
  tpl: XNode;
  name: string;
  parent: FormNode | null;
  children: FormNode[];
  presence: Presence;
  /** A field's (or a draw's) value: a number for numeric fields, null when empty. */
  value: FcValue;
  /** The data node bound to it (a group for a subform, a value for a field), if any. */
  data: XNode | null;
  /** Read only (access="readOnly", "protected" or "nonInteractive"). */
  readOnly: boolean;
  /** A choice list's items as shown, and as saved (the same when the form gives one list). */
  items: { display: string[]; save: string[] };
  /** Messages from validate scripts that failed. */
  invalid?: string;
}

/** Remembers one value per XML element. */
function memo<T>(make: (n: XNode) => T): (n: XNode) => T {
  const seen = new WeakMap<XNode, T>();
  return (n) => {
    let v = seen.get(n);
    if (v === undefined) seen.set(n, (v = make(n)));
    return v;
  };
}

function byName(nodes: XNode[]): Map<string, XNode[]> {
  const out = new Map<string, XNode[]>();
  for (const n of nodes) {
    const list = out.get(n.name);
    if (list) list.push(n);
    else out.set(n.name, [n]);
  }
  return out;
}

/** An element's children by name, so that a lookup does not search them all each time. */
const childMap = memo((n) => byName(n.children));
const child = (n: XNode | undefined, name: string) => (n ? childMap(n).get(name)?.[0] : undefined);
export const xchild = child;

const breaksLine = (n: XNode) => n.name === 'p' || n.name === 'br';

/** All the text in an element, in document order, with a new line after each paragraph and line break. */
export function allText(n: XNode | undefined): string {
  if (!n) return '';
  // Spaces between paragraphs are the file's indentation, not text.
  const paragraphs = n.children.some((c) => c.name === 'p');
  let out = '';
  for (const c of n.content ?? [n.text, ...n.children]) {
    if (typeof c !== 'string') out += breaksLine(c) ? `${allText(c)}\n` : allText(c);
    else if (!paragraphs || c.trim()) out += c;
  }
  return out;
}

/** The most characters allText can give for an element, worked out without building the string. */
const textLength: (n: XNode) => number = memo((n) => n.children.reduce((sum, c) => sum + textLength(c) + (breaksLine(c) ? 1 : 0), n.text.length));

export interface Occur {
  min: number;
  /** -1: no limit. */
  max: number;
  initial: number;
}

/**
 * The most nodes a form makes, counting every instance ever added: an <occur> or a script asking
 * for millions of instances (or nested repeats multiplying) stops here instead of freezing the page.
 */
export const MAX_FORM_NODES = 100_000;

/**
 * The most lookup steps a form spends building nodes (data values passed over, data references
 * followed, choice items copied, template children visited). Past it, no more nodes are made.
 */
export const MAX_FORM_WORK = 10_000_000;

/**
 * The most characters of data values and template defaults a form keeps. An element's text takes in
 * everything below it, so binding nested elements would otherwise multiply a large value by the depth.
 */
export const MAX_FORM_TEXT = 50_000_000;

/** The longest SOM expression (and data reference) that is read. */
export const SOM_MAX_LENGTH = 4_000;

/** A subform's <occur>: min 1, max 1 and initial = min when not given. No count is past MAX_FORM_NODES. */
export function occurOf(tpl: XNode): Occur {
  return { ...readOccur(tpl) };
}

const readOccur = memo((tpl): Occur => {
  const o = child(tpl, 'occur');
  const num = (v: string | undefined, d: number) => (v !== undefined && v.length <= 32 && /^-?\d+$/.test(v.trim()) ? Math.min(Number(v), MAX_FORM_NODES) : d);
  const min = Math.max(0, num(o?.attrs.min, 1));
  let max = num(o?.attrs.max, Math.max(1, min));
  if (max !== -1 && max < min) max = min;
  let initial = num(o?.attrs.initial, min);
  initial = Math.max(min, max === -1 ? initial : Math.min(max, initial));
  return { min, max, initial };
});

/** The kind of value a field holds, from its <value> element. */
export function valueKind(tpl: XNode): 'text' | 'number' | 'other' {
  const v = child(tpl, 'value')?.children[0]?.name;
  return v === 'decimal' || v === 'float' || v === 'integer' ? 'number' : v === 'text' || v === undefined ? 'text' : 'other';
}

/** A value as the field stores it: numbers for numeric fields (null when empty or not a number). */
export function storeValue(tpl: XNode, v: FcValue): FcValue {
  if (v === null || v === '') return null;
  if (valueKind(tpl) !== 'number') return typeof v === 'number' ? numberText(v) : v;
  // No number is this long, and a field's default is read again for every instance.
  if (typeof v === 'string' && v.length > 1_000) return null;
  const n = typeof v === 'number' ? v : Number(v.trim());
  if (!Number.isFinite(n) || String(v).trim() === '') return null;
  const digits = child(child(tpl, 'value'), 'decimal')?.attrs.fracDigits;
  // toFixed takes at most 100 places.
  if (digits !== undefined && digits.length <= 9 && /^\d+$/.test(digits)) return Number(n.toFixed(Math.min(Number(digits), 100)));
  if (child(child(tpl, 'value'), 'integer')) return Math.trunc(n);
  return n;
}

const numberText = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(11))));

/** A value as text ("" for null). */
export function valueText(v: FcValue): string {
  return v === null ? '' : typeof v === 'number' ? numberText(v) : v;
}

const itemsOf = memo((tpl): { display: string[]; save: string[] } => {
  const lists = tpl.children.filter((c) => c.name === 'items');
  const texts = (n: XNode | undefined) => (n?.children ?? []).map((c) => allText(c).trim());
  const save = lists.find((l) => l.attrs.save === '1');
  const display = lists.find((l) => l !== save) ?? save;
  const d = texts(display);
  return { display: d, save: save ? texts(save) : d };
});

const presenceOf = (n: XNode): Presence => (['hidden', 'invisible', 'inactive'].includes(n.attrs.presence ?? '') ? (n.attrs.presence as Presence) : 'visible');

/** The template's root subform and page set. */
export interface XfaTemplate {
  root: XNode;
  pageSet: XNode | undefined;
}

export function readTemplate(template: string): XfaTemplate | null {
  const t = parseXml(template);
  const tpl = findDeep(t, 'template') ?? t;
  const root = child(tpl, 'subform');
  if (!root) return null;
  return { root, pageSet: findPageSet(root) };
}

function findPageSet(root: XNode): XNode | undefined {
  const own = child(root, 'pageSet');
  if (own) return own;
  return findDeep(root, 'pageSet');
}

export function findDeep(n: XNode, name: string): XNode | undefined {
  for (const c of n.children) {
    if (c.name === name) return c;
    const f = findDeep(c, name);
    if (f) return f;
  }
  return undefined;
}

/** The data root: the first element in <xfa:data> (null when there is none). Like readTemplate, throws XmlError past a limit. */
export function readData(datasets: string): XNode | null {
  if (!datasets) return null;
  const data = findDeep(parseXml(datasets), 'data');
  return data?.children.find((c) => c.name !== 'dataDescription') ?? null;
}

/** A container's child elements that become form nodes, and where each element sits in the template. */
const containersOf = memo((tpl) => ({
  list: tpl.children.filter((c) => CONTAINERS.has(c.name)),
  order: new Map(tpl.children.map((c, i) => [c, i])),
}));

/**
 * The form: the template merged with its data. Built once; scripts change it (values, presence,
 * instances) through its methods.
 */
export class XfaForm {
  readonly root: FormNode;
  /** Which data values have been taken by a field, so same-named fields take successive ones. */
  private readonly taken = new Set<XNode>();
  /** Nodes made so far. A form (or its scripts) asking for more than MAX_FORM_NODES gets no more. */
  private made = 0;
  /** Lookup steps taken so far, against MAX_FORM_WORK. */
  private work = 0;
  /** A data value's or template default's text, read once however many nodes show it. */
  private readonly texts = new Map<XNode, string>();
  /** Characters read into `texts`, against MAX_FORM_TEXT. */
  private textUsed = 0;
  /** Set once a limit has left something out. */
  private cut = false;
  /** Each parent's children's [n] indices, worked out on first use (see indexOf). */
  private readonly siblingIndexes = new WeakMap<FormNode, Map<FormNode, number>>();
  /** How many of a same-named data list's first values are known to be taken. */
  private readonly passed = new WeakMap<XNode[], number>();
  /** Every data element below the root by name, in document order: all of them, and those without children. */
  private dataNames: { all: Map<string, XNode[]>; leaves: Map<string, XNode[]> } | null = null;

  constructor(
    readonly template: XfaTemplate,
    readonly dataRoot: XNode | null,
  ) {
    this.root = this.instance(template.root, null, dataRoot, false);
  }

  /**
   * Whether the node, work or text limit has left something out: nodes, bound values, choice items or
   * added instances. A form like this is incomplete, so warn rather than save it as if it were whole.
   */
  get truncated(): boolean {
    return this.cut;
  }

  /** Counts lookup steps; false once the form has spent them all. */
  private spend(steps: number): boolean {
    this.work += steps;
    if (this.work <= MAX_FORM_WORK) return true;
    this.cut = true;
    return false;
  }

  /** Asked before making a node: true when no more can be made. */
  private full(): boolean {
    if (this.made < MAX_FORM_NODES && this.work < MAX_FORM_WORK) return false;
    this.cut = true;
    return true;
  }

  /** An element's trimmed text, or "" once it would take the form past MAX_FORM_TEXT. */
  private textOf(n: XNode): string {
    let text = this.texts.get(n);
    if (text !== undefined) return text;
    const length = textLength(n);
    if (this.textUsed + length > MAX_FORM_TEXT) {
      this.cut = true;
      return '';
    }
    this.textUsed += length;
    this.texts.set(n, (text = allText(n).trim()));
    return text;
  }

  private dataIndex() {
    if (!this.dataNames) {
      const all: XNode[] = [];
      const visit = (n: XNode) => {
        for (const c of n.children) {
          all.push(c);
          visit(c);
        }
      };
      if (this.dataRoot) visit(this.dataRoot);
      this.dataNames = { all: byName(all), leaves: byName(all.filter((n) => !n.children.length)) };
    }
    return this.dataNames;
  }

  /** The first values (at most `want`) of a same-named data list that no field or subform has taken. */
  private untaken(list: XNode[] | undefined, want: number): XNode[] {
    const out: XNode[] = [];
    if (!list) return out;
    let i = this.passed.get(list) ?? 0;
    while (i < list.length && this.taken.has(list[i]!)) i++;
    this.passed.set(list, i);
    for (; i < list.length && out.length < want && this.spend(1); i++) if (!this.taken.has(list[i]!)) out.push(list[i]!);
    return out;
  }

  /** Makes one node (and its children) from a template element, bound to `group`. */
  private instance(tpl: XNode, parent: FormNode | null, group: XNode | null, repeated: boolean): FormNode {
    const tag = tpl.name as NodeTag;
    this.made++;
    const node: FormNode = { tag, tpl, name: tpl.attrs.name ?? '', parent, children: [], presence: presenceOf(tpl), value: null, data: null, readOnly: ['readOnly', 'protected', 'nonInteractive'].includes(tpl.attrs.access ?? ''), items: this.items(tpl) };
    if (tag === 'field' || tag === 'draw') {
      node.data = tag === 'field' ? this.bindField(tpl, group, repeated) : null;
      const fromTemplate = this.templateValue(tpl);
      node.value = storeValue(tpl, node.data ? this.textOf(node.data) : fromTemplate);
      return node;
    }
    if (tag === 'exclGroup') {
      node.data = this.bindField(tpl, group, repeated);
      this.children(node, group, repeated);
      if (node.data) this.setExclValue(node, storeValue(tpl, this.textOf(node.data)));
      else node.value = node.children.find((k) => k.value !== null && k.value === onValue(k))?.value ?? null;
      return node;
    }
    node.data = group;
    this.children(node, group, repeated);
    return node;
  }

  /** Each node gets its own item lists (scripts change them), counted as work. */
  private items(tpl: XNode): FormNode['items'] {
    const { display, save } = itemsOf(tpl);
    if (!this.spend(display.length + save.length)) return { display: [], save: [] };
    return { display: display.slice(), save: save.slice() };
  }

  private templateValue(tpl: XNode): FcValue {
    const v = child(tpl, 'value')?.children[0];
    if (!v || v.name === 'exData' || v.name === 'image' || v.name === 'rectangle' || v.name === 'line' || v.name === 'arc') return null;
    const t = this.textOf(v);
    return t === '' ? null : t;
  }

  /** Makes a container's children: subforms as many times as their occur and data say. */
  private children(node: FormNode, group: XNode | null, repeated: boolean) {
    for (const c of containersOf(node.tpl).list) {
      const repeats = c.name === 'subform' || c.name === 'subformSet';
      // Working out a subform's instances costs more than making one other node, even when there are none.
      if (this.full() || !this.spend(repeats ? 10 : 1)) return;
      // One at a time: spreading a very long array into push() overflows the stack.
      if (repeats) for (const k of this.subformInstances(c, node, group, repeated)) node.children.push(k);
      else node.children.push(this.instance(c, node, group, repeated));
    }
  }

  private subformInstances(tpl: XNode, parent: FormNode, group: XNode | null, repeated: boolean): FormNode[] {
    const occur = occurOf(tpl);
    const name = tpl.attrs.name;
    const match = child(tpl, 'bind')?.attrs.match ?? 'once';
    const many = repeated || occur.max !== 1;
    // Data groups for this subform: same-named children of the current group (or a dataRef).
    let groups: XNode[] = [];
    let transparent = !name || match === 'none';
    if (!transparent && group) {
      const want = occur.max === -1 ? MAX_FORM_NODES : occur.max;
      if (match === 'dataRef') groups = this.dataRef(child(tpl, 'bind')!.attrs.ref ?? '', group, want);
      else if (match === 'global') groups = this.dataIndex().all.get(name!) ?? [];
      else groups = this.untaken(childMap(group).get(name!), want);
      // A single (not repeating) subform with no data of its own sees its parent's data, as
      // simple forms whose data is not nested the same way as their subforms expect.
      if (!groups.length && occur.max === 1) transparent = true;
    }
    if (transparent) {
      const out: FormNode[] = [];
      for (let i = 0; i < occur.initial && !this.full(); i++) out.push(this.instance(tpl, parent, group, many));
      return out;
    }
    const limit = occur.max === -1 ? groups.length : Math.min(groups.length, occur.max);
    const count = groups.length ? Math.max(occur.min, limit) : occur.initial;
    const out: FormNode[] = [];
    for (let i = 0; i < count && !this.full(); i++) {
      const g = groups[i] ?? null;
      if (g) this.taken.add(g);
      out.push(this.instance(tpl, parent, g, many));
    }
    return out;
  }

  /** The data value a field binds to: by name in its group (the next one not yet taken), or by its <bind>. */
  private bindField(tpl: XNode, group: XNode | null, repeated: boolean): XNode | null {
    const bind = child(tpl, 'bind');
    const match = bind?.attrs.match ?? 'once';
    const name = tpl.attrs.name;
    if (match === 'none' || !this.dataRoot) return null;
    if (match === 'dataRef') return this.dataRef(bind!.attrs.ref ?? '', group ?? this.dataRoot, 1)[0] ?? null;
    if (!name) return null;
    if (match === 'global') return this.dataIndex().all.get(name)?.[0] ?? null;
    const hit = group ? this.untaken(childMap(group).get(name), 1)[0] : undefined;
    if (hit) {
      this.taken.add(hit);
      return hit;
    }
    // Outside repeating sections, a value anywhere in the data with the field's name (forms whose
    // data is flatter or deeper than their subforms).
    return repeated ? null : (this.untaken(this.dataIndex().leaves.get(name), 1)[0] ?? null);
  }

  /** A data reference: `$.a.b`, `$record.a`, `$data.root.a`, `a[*]` relative to the group. At most `want` of what it names. */
  private dataRef(ref: string, group: XNode, want: number): XNode[] {
    if (ref.length > SOM_MAX_LENGTH) {
      this.cut = true;
      return [];
    }
    if (!this.spend(ref.length)) return [];
    const parts = splitSom(ref.trim());
    if (!parts.length) return [];
    let cur: XNode[] = [group];
    const first = parts[0]!;
    if (first.name === '$') parts.shift();
    else if (first.name === '$record' || first.name === '$data') {
      parts.shift();
      cur = this.dataRoot ? [this.dataRoot] : [];
      if (first.name === '$data' && parts[0]?.name === this.dataRoot?.name) parts.shift();
    }
    for (const [at, p] of parts.entries()) {
      const next: XNode[] = [];
      const enough = at === parts.length - 1 ? want : Infinity;
      for (const c of cur) {
        if (next.length >= enough || !this.spend(1)) break;
        const kids = childMap(c).get(p.name);
        if (!kids) continue;
        const start = p.index === '*' ? 0 : (p.index ?? 0);
        const stop = p.index === '*' ? kids.length : Math.min(kids.length, start + 1);
        for (let i = start; i < stop && next.length < enough && this.spend(1); i++) next.push(kids[i]!);
      }
      cur = next;
    }
    return cur.slice(0, want);
  }

  /** Sets an exclusion group's value: the member whose on value it is is on, the others off. */
  setExclValue(group: FormNode, v: FcValue) {
    group.value = v;
    for (const k of group.children) {
      if (k.tag !== 'field') continue;
      const on = onValue(k);
      k.value = v !== null && on !== null && String(v) === String(on) ? on : offValue(k);
    }
  }

  /** Sets a field's value (as a script would), keeping an exclusion group and its members in step. */
  setValue(node: FormNode, v: FcValue) {
    if (node.tag === 'exclGroup') {
      this.setExclValue(node, storeValue(node.tpl, v));
      return;
    }
    node.value = storeValue(node.tpl, v);
    if (node.parent?.tag === 'exclGroup' && node.value !== null && node.value === onValue(node)) this.setExclValue(node.parent, node.value);
  }

  private readonly masters = new Map<XNode, FormNode>();

  /** A page area's own content (page furniture), as a positioned subform bound to the data root. */
  masterNode(pageArea: XNode): FormNode {
    let m = this.masters.get(pageArea);
    if (!m) {
      m = this.instance({ ...pageArea, name: 'subform', attrs: { ...pageArea.attrs, layout: 'position' } }, null, this.dataRoot, false);
      this.masters.set(pageArea, m);
    }
    return m;
  }

  // --- Instances ----------------------------------------------------------------------------

  /** The instances of a repeatable subform's template under a parent, in order. */
  instancesOf(parent: FormNode, tpl: XNode): FormNode[] {
    return parent.children.filter((c) => c.tpl === tpl);
  }

  /**
   * Adds an instance of a subform at the end of its run (or where its template puts it), or before
   * instance `at`; an `at` that is not a whole number is ignored.
   *
   * Each call spends one work step per child the parent already has, as it looks through them all. So
   * MAX_FORM_WORK ends adding one at a time well before MAX_FORM_NODES: an otherwise empty parent
   * takes 4,472 rows with no fields.
   */
  addInstance(parent: FormNode, tpl: XNode, at?: number): FormNode | null {
    const occur = occurOf(tpl);
    // Looking through the parent's children is work too: a script may add instances in a loop.
    if (this.full() || !this.spend(parent.children.length)) return null;
    const existing = this.instancesOf(parent, tpl);
    if (occur.max !== -1 && existing.length >= occur.max) return null;
    const node = this.instance(tpl, parent, null, true);
    let pos: number;
    if (at !== undefined && Number.isInteger(at) && at < existing.length) pos = parent.children.indexOf(existing[Math.max(0, at)]!);
    else if (existing.length) pos = parent.children.indexOf(existing.at(-1)!) + 1;
    else {
      // None yet: after the siblings whose template elements come before this one.
      const { order } = containersOf(parent.tpl);
      const mine = order.get(tpl) ?? -1;
      pos = parent.children.findIndex((c) => (order.get(c.tpl) ?? -1) > mine);
      if (pos < 0) pos = parent.children.length;
    }
    parent.children.splice(pos, 0, node);
    this.forgetIndexes(parent);
    return node;
  }

  removeInstance(parent: FormNode, tpl: XNode, index: number): boolean {
    if (!this.spend(parent.children.length)) return false;
    const existing = this.instancesOf(parent, tpl);
    // A fraction or NaN names no instance (and would splice out whatever is last).
    if (!Number.isInteger(index) || index < 0 || index >= existing.length || existing.length <= occurOf(tpl).min) return false;
    parent.children.splice(parent.children.indexOf(existing[index]!), 1);
    this.forgetIndexes(parent);
    return true;
  }

  /** Every node, parents before children. */
  *walk(n: FormNode = this.root): Generator<FormNode> {
    yield n;
    for (const c of n.children) yield* this.walk(c);
  }

  // --- SOM references -----------------------------------------------------------------------

  /** A node's index among its siblings of the same name (what [n] picks); -1 once removed. */
  indexOf(n: FormNode): number {
    if (!n.parent) return 0;
    let indexes = this.siblingIndexes.get(n.parent);
    if (!indexes) this.siblingIndexes.set(n.parent, (indexes = siblingIndexes(n.parent)));
    return indexes.get(n) ?? -1;
  }

  /** After a change to a parent's children. Ancestors count through nameless subforms, so theirs go too. */
  private forgetIndexes(parent: FormNode) {
    for (let n: FormNode | null = parent; n; n = n.parent) this.siblingIndexes.delete(n);
  }

  /** The node's SOM name: `form1[0].Table[0].Row[1].Amount[0]`, as Acrobat writes it. */
  somExpression(n: FormNode): string {
    const parts: string[] = [];
    for (let c: FormNode | null = n; c; c = c.parent) if (c.name) parts.unshift(`${c.name}[${this.indexOf(c)}]`);
    return `xfa[0].form[0].${parts.join('.')}`;
  }

  /**
   * Resolves a SOM expression from a node: `Name`, `Name[2]`, `Name[*]`, `a.b.c`, `$`, `$form`,
   * `xfa.form`, `..Name` (anywhere below), `this`, and `parent`. A name with no index picks the
   * instance in scope (the one the script's node is in), else the first.
   */
  resolve(from: FormNode, som: string): FormNode[] {
    const parts = splitSom(som.trim());
    if (!parts.length) return [];
    let cur: FormNode[];
    const first = parts.shift()!;
    if (first.name === '$' || first.name === 'this') cur = [from];
    else if (first.name === '$form' || (first.name === 'xfa' && parts[0]?.name === 'form')) {
      if (first.name === 'xfa') parts.shift();
      // xfa.form.<root>: the next name is the root subform's.
      const next = parts[0];
      if (next && next.name === this.root.name) {
        parts.shift();
        cur = [this.root];
      } else cur = [this.root];
    } else if (first.deep) cur = pick(descendants(this.scopeRoot(from), first.name), first.index, null);
    else cur = this.scoped(from, first.name, first.index);
    for (const p of parts) {
      const next: FormNode[] = [];
      for (const c of cur) {
        if (p.name === 'parent') {
          if (c.parent) next.push(c.parent);
          continue;
        }
        const kids = p.deep ? descendants(c, p.name) : sameName(c, p.name);
        for (const k of pick(kids, p.index, from)) next.push(k);
      }
      // Each node once: `a[*].parent.a[*].parent...` would otherwise multiply at every step.
      cur = [...new Set(next)];
    }
    return cur;
  }

  private scopeRoot(from: FormNode): FormNode {
    let r = from;
    while (r.parent) r = r.parent;
    return r;
  }

  /** An unqualified name: the node itself, its children, then each ancestor's children, upward. */
  private scoped(from: FormNode, name: string, index: number | '*' | null): FormNode[] {
    for (let n: FormNode | null = from; n; n = n.parent) {
      if (n === from && n.name === name && index === null) return [n];
      const kids = sameName(n, name);
      if (kids.length) return pick(kids, index, from);
      if (n.name === name && n !== from) return pick(n.parent ? sameName(n.parent, name) : [n], index, from);
    }
    return [];
  }
}

/** Whether sameName looks through a node for its parent's children. */
const seeThrough = (n: FormNode) => !n.name && (n.tag === 'subform' || n.tag === 'subformSet' || n.tag === 'area');

/** Each child's place in sameName(parent, its name), for all of them in one pass. */
function siblingIndexes(parent: FormNode): Map<FormNode, number> {
  const out = new Map<FormNode, number>();
  const counts = new Map<string, number>();
  const add = (c: FormNode) => {
    const i = counts.get(c.name) ?? 0;
    counts.set(c.name, i + 1);
    out.set(c, i);
  };
  const visit = (n: FormNode) => {
    for (const c of n.children) {
      if (c.name) add(c);
      else {
        // A nameless child is asked for by "" only directly under the parent.
        if (n === parent) add(c);
        if (seeThrough(c)) visit(c);
      }
    }
  };
  visit(parent);
  return out;
}

/** The members of a named child: children by name, looking through nameless subforms. */
export function sameName(n: FormNode, name: string): FormNode[] {
  const out: FormNode[] = [];
  for (const c of n.children) {
    if (c.name === name) out.push(c);
    else if (seeThrough(c)) for (const k of sameName(c, name)) out.push(k);
  }
  return out;
}

function descendants(n: FormNode, name: string, out: FormNode[] = []): FormNode[] {
  for (const c of n.children) {
    if (c.name === name) out.push(c);
    descendants(c, name, out);
  }
  return out;
}

/** Picks from same-named nodes: [n], [*], or (no index) the one that holds `from`, else the first. */
function pick(nodes: FormNode[], index: number | '*' | null, from: FormNode | null): FormNode[] {
  if (index === '*') return nodes;
  if (index !== null) return nodes[index] ? [nodes[index]!] : [];
  if (from) {
    const holder = nodes.find((n) => isAncestor(n, from));
    if (holder) return [holder];
  }
  return nodes.slice(0, 1);
}

function isAncestor(a: FormNode, b: FormNode | null): boolean {
  for (let n = b; n; n = n.parent) if (n === a) return true;
  return false;
}

export interface SomPart {
  name: string;
  index: number | '*' | null;
  deep: boolean;
}

/** Splits a SOM expression into its names: `a.b[2]..c[*]`. One past SOM_MAX_LENGTH names nothing. */
export function splitSom(som: string): SomPart[] {
  const out: SomPart[] = [];
  if (som.length > SOM_MAX_LENGTH) return out;
  const re = /(\.\.|\.|^)([^.[\]]+)(?:\[\s*(\*|[+-]?\d+)\s*\])?/g;
  for (const m of som.matchAll(re)) {
    const idx = m[3];
    out.push({ name: m[2]!.trim(), index: idx === undefined ? null : idx === '*' ? '*' : Math.max(0, Number(idx)), deep: m[1] === '..' });
  }
  return out;
}

/** A check box's value when on (its first item), and when off (its second). */
export function onValue(n: FormNode): FcValue {
  const v = n.items.save[0] ?? '1';
  return storeValue(n.tpl, v) ?? v;
}
export function offValue(n: FormNode): FcValue {
  const v = n.items.save[1];
  return v === undefined ? (valueKind(n.tpl) === 'number' ? 0 : null) : storeValue(n.tpl, v);
}

/** Whether a node takes part in the layout (hidden and inactive do not; invisible takes its space). */
export const laidOut = (n: FormNode) => n.presence === 'visible' || n.presence === 'invisible';
