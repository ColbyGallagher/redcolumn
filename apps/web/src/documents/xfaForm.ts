/**
 * The XFA form DOM: an XFA template merged with its data (XFA 3.3, "Basic Data Binding"). Each
 * subform appears as many times as its <occur> and the data say (min, max, initial; one instance
 * per matching data group); fields take their values from the data group of the subform they sit
 * in. Scripts (xfaScripts.ts) then read and change it through SOM references (`Row[*].Amount`,
 * `$.presence`, `_Row.addInstance()`), and the layout (xfaLayout.ts) draws what is left visible.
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

const child = (n: XNode | undefined, name: string) => n?.children.find((c) => c.name === name);
export const xchild = child;

/** All the text in an element (paragraphs and line breaks as new lines). */
export const allText = (n: XNode | undefined): string => (n ? n.text + n.children.map(allText).join(n.name === 'p' || n.name === 'br' ? '\n' : '') : '');

export interface Occur {
  min: number;
  /** -1: no limit. */
  max: number;
  initial: number;
}

/** A subform's <occur>: min 1, max 1 and initial = min when not given. */
export function occurOf(tpl: XNode): Occur {
  const o = child(tpl, 'occur');
  const num = (v: string | undefined, d: number) => (v !== undefined && /^-?\d+$/.test(v.trim()) ? Number(v) : d);
  const min = Math.max(0, num(o?.attrs.min, 1));
  let max = num(o?.attrs.max, Math.max(1, min));
  if (max !== -1 && max < min) max = min;
  let initial = num(o?.attrs.initial, min);
  initial = Math.max(min, max === -1 ? initial : Math.min(max, initial));
  return { min, max, initial };
}

/** The kind of value a field holds, from its <value> element. */
export function valueKind(tpl: XNode): 'text' | 'number' | 'other' {
  const v = child(tpl, 'value')?.children[0]?.name;
  return v === 'decimal' || v === 'float' || v === 'integer' ? 'number' : v === 'text' || v === undefined ? 'text' : 'other';
}

/** A value as the field stores it: numbers for numeric fields (null when empty or not a number). */
export function storeValue(tpl: XNode, v: FcValue): FcValue {
  if (v === null || v === '') return null;
  if (valueKind(tpl) !== 'number') return typeof v === 'number' ? numberText(v) : v;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || String(v).trim() === '') return null;
  const digits = child(child(tpl, 'value'), 'decimal')?.attrs.fracDigits;
  if (digits !== undefined && /^\d+$/.test(digits) && Number(digits) >= 0) return Number(n.toFixed(Number(digits)));
  if (child(child(tpl, 'value'), 'integer')) return Math.trunc(n);
  return n;
}

const numberText = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(11))));

/** A value as text ("" for null). */
export function valueText(v: FcValue): string {
  return v === null ? '' : typeof v === 'number' ? numberText(v) : v;
}

function itemsOf(tpl: XNode): { display: string[]; save: string[] } {
  const lists = tpl.children.filter((c) => c.name === 'items');
  const texts = (n: XNode | undefined) => (n?.children ?? []).map((c) => allText(c).trim());
  const save = lists.find((l) => l.attrs.save === '1');
  const display = lists.find((l) => l !== save) ?? save;
  const d = texts(display);
  return { display: d, save: save ? texts(save) : d };
}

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

/** The data root: the first element in <xfa:data> (null when there is none). */
export function readData(datasets: string): XNode | null {
  if (!datasets) return null;
  const data = findDeep(parseXml(datasets), 'data');
  return data?.children.find((c) => c.name !== 'dataDescription') ?? null;
}

/**
 * The most nodes a form makes, counting every instance ever added: an <occur> or a script asking
 * for millions of instances (or nested repeats multiplying) stops here instead of freezing the page.
 */
export const MAX_FORM_NODES = 100_000;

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

  constructor(
    readonly template: XfaTemplate,
    readonly dataRoot: XNode | null,
  ) {
    this.root = this.instance(template.root, null, dataRoot, false);
  }

  /** Makes one node (and its children) from a template element, bound to `group`. */
  private instance(tpl: XNode, parent: FormNode | null, group: XNode | null, repeated: boolean): FormNode {
    const tag = tpl.name as NodeTag;
    this.made++;
    const node: FormNode = { tag, tpl, name: tpl.attrs.name ?? '', parent, children: [], presence: presenceOf(tpl), value: null, data: null, readOnly: ['readOnly', 'protected', 'nonInteractive'].includes(tpl.attrs.access ?? ''), items: itemsOf(tpl) };
    if (tag === 'field' || tag === 'draw') {
      node.data = tag === 'field' ? this.bindField(tpl, group, repeated) : null;
      const fromTemplate = this.templateValue(tpl);
      node.value = storeValue(tpl, node.data ? allText(node.data).trim() : fromTemplate);
      return node;
    }
    if (tag === 'exclGroup') {
      node.data = this.bindField(tpl, group, repeated);
      this.children(node, group, repeated);
      if (node.data) this.setExclValue(node, storeValue(tpl, allText(node.data).trim()));
      else node.value = node.children.find((k) => k.value !== null && k.value === onValue(k))?.value ?? null;
      return node;
    }
    node.data = group;
    this.children(node, group, repeated);
    return node;
  }

  private templateValue(tpl: XNode): FcValue {
    const v = child(tpl, 'value')?.children[0];
    if (!v || v.name === 'exData' || v.name === 'image' || v.name === 'rectangle' || v.name === 'line' || v.name === 'arc') return null;
    const t = allText(v).trim();
    return t === '' ? null : t;
  }

  /** Makes a container's children: subforms as many times as their occur and data say. */
  private children(node: FormNode, group: XNode | null, repeated: boolean) {
    for (const c of node.tpl.children) {
      if (!CONTAINERS.has(c.name)) continue;
      if (c.name === 'subform' || c.name === 'subformSet') node.children.push(...this.subformInstances(c, node, group, repeated));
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
      if (match === 'dataRef') groups = this.dataRef(child(tpl, 'bind')!.attrs.ref ?? '', group);
      else if (match === 'global') groups = this.dataRoot ? findAll(this.dataRoot, name!) : [];
      else groups = group.children.filter((c) => c.name === name && !this.taken.has(c));
      // A single (not repeating) subform with no data of its own sees its parent's data, as
      // simple forms whose data is not nested the same way as their subforms expect.
      if (!groups.length && occur.max === 1) transparent = true;
    }
    if (transparent) {
      const out: FormNode[] = [];
      for (let i = 0; i < occur.initial && this.made < MAX_FORM_NODES; i++) out.push(this.instance(tpl, parent, group, many));
      return out;
    }
    const limit = occur.max === -1 ? groups.length : Math.min(groups.length, occur.max);
    const count = groups.length ? Math.max(occur.min, limit) : occur.initial;
    const out: FormNode[] = [];
    for (let i = 0; i < count && this.made < MAX_FORM_NODES; i++) {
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
    if (match === 'dataRef') return this.dataRef(bind!.attrs.ref ?? '', group ?? this.dataRoot)[0] ?? null;
    if (!name) return null;
    if (match === 'global') return findAll(this.dataRoot, name)[0] ?? null;
    const hit = group?.children.find((c) => c.name === name && !this.taken.has(c));
    if (hit) {
      this.taken.add(hit);
      return hit;
    }
    // Outside repeating sections, a value anywhere in the data with the field's name (forms whose
    // data is flatter or deeper than their subforms).
    return repeated ? null : (findAll(this.dataRoot, name).find((c) => !this.taken.has(c) && !c.children.length) ?? null);
  }

  /** A data reference: `$.a.b`, `$record.a`, `$data.root.a`, `a[*]` relative to the group. */
  private dataRef(ref: string, group: XNode): XNode[] {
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
    for (const p of parts) {
      const next: XNode[] = [];
      for (const c of cur) {
        const kids = c.children.filter((k) => k.name === p.name);
        next.push(...(p.index === '*' ? kids : kids.slice(p.index ?? 0, (p.index ?? 0) + 1)));
      }
      cur = next;
    }
    return cur;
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

  /** Adds an instance of a subform at the end of its run (or where its template puts it). */
  addInstance(parent: FormNode, tpl: XNode, at?: number): FormNode | null {
    const occur = occurOf(tpl);
    const existing = this.instancesOf(parent, tpl);
    if ((occur.max !== -1 && existing.length >= occur.max) || this.made >= MAX_FORM_NODES) return null;
    const node = this.instance(tpl, parent, null, true);
    let pos: number;
    if (at !== undefined && at < existing.length) pos = parent.children.indexOf(existing[Math.max(0, at)]!);
    else if (existing.length) pos = parent.children.indexOf(existing.at(-1)!) + 1;
    else {
      // None yet: after the siblings whose template elements come before this one.
      const order = parent.tpl.children;
      const mine = order.indexOf(tpl);
      pos = parent.children.findIndex((c) => order.indexOf(c.tpl) > mine);
      if (pos < 0) pos = parent.children.length;
    }
    parent.children.splice(pos, 0, node);
    return node;
  }

  removeInstance(parent: FormNode, tpl: XNode, index: number): boolean {
    const existing = this.instancesOf(parent, tpl);
    if (index < 0 || index >= existing.length || existing.length <= occurOf(tpl).min) return false;
    parent.children.splice(parent.children.indexOf(existing[index]!), 1);
    return true;
  }

  /** Every node, parents before children. */
  *walk(n: FormNode = this.root): Generator<FormNode> {
    yield n;
    for (const c of n.children) yield* this.walk(c);
  }

  // --- SOM references -----------------------------------------------------------------------

  /** A node's index among its siblings of the same name (what [n] picks). */
  indexOf(n: FormNode): number {
    if (!n.parent) return 0;
    return sameName(n.parent, n.name).indexOf(n);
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
        next.push(...pick(kids, p.index, from));
      }
      cur = next;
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

/** The members of a named child: children by name, looking through nameless subforms. */
export function sameName(n: FormNode, name: string): FormNode[] {
  const out: FormNode[] = [];
  for (const c of n.children) {
    if (c.name === name) out.push(c);
    else if (!c.name && (c.tag === 'subform' || c.tag === 'subformSet' || c.tag === 'area')) out.push(...sameName(c, name));
  }
  return out;
}

function descendants(n: FormNode, name: string): FormNode[] {
  const out: FormNode[] = [];
  for (const c of n.children) {
    if (c.name === name) out.push(c);
    out.push(...descendants(c, name));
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

function findAll(n: XNode, name: string): XNode[] {
  const out: XNode[] = [];
  for (const c of n.children) {
    if (c.name === name) out.push(c);
    out.push(...findAll(c, name));
  }
  return out;
}

export interface SomPart {
  name: string;
  index: number | '*' | null;
  deep: boolean;
}

/** Splits a SOM expression into its names: `a.b[2]..c[*]`. */
export function splitSom(som: string): SomPart[] {
  const out: SomPart[] = [];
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
