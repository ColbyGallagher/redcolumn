/**
 * Runs an XFA form's scripts on its form DOM, as Acrobat does when it opens the form: the
 * initialize events, the ready events, the calculations (until they settle), then the validations.
 * JavaScript runs in the sandboxed interpreter of formSandbox.ts, FormCalc in formCalc.ts; both
 * see the same subset of the XFA object model:
 *
 * - every node: rawValue, formattedValue, isNull, presence, access, name, index, className,
 *   somExpression, parent, nodes, resolveNode(s), its children by name, `_Name` for a child's
 *   instance manager, execInitialize/execCalculate/execValidate;
 * - choice lists: addItem, clearItems, boundItem, getDisplayItem, getSaveItem, selectedIndex;
 * - instance managers: count, min, max, addInstance, removeInstance, setInstances, insertInstance;
 * - xfa.resolveNode(s), xfa.form, xfa.host (messageBox, name, version...), xfa.layout (stubs:
 *   one page), xfa.event; script objects (<variables><script name="utils">) by name.
 *
 * Interactive events (click, change, exit, enter) do not run: nobody is clicking during a
 * conversion. Anything else a script reaches for is not run and listed in `notes`.
 */

import { FcError, FormCalc, type FcHost, type FcValue } from './formCalc';
import { HostFunction, HostObject, MISSING, SCRIPT_STEPS, Sandbox, ScriptError, StepBudget, parseScript, type Node } from './formSandbox';
import { languageGlobals, plainHost } from './formRuntime';
import { allText, occurOf, sameName, valueText, xchild, type FormNode, type XfaForm } from './xfaForm';
import type { XNode } from './xfaXml';
import { escapeRegExp } from '@nb/i18n';

export type ScriptLanguage = 'javascript' | 'formcalc';

export interface XfaScript {
  language: ScriptLanguage;
  source: string;
}

/** A node's script for an event (initialize, ready, calculate, validate), if it has one. */
export function scriptOf(tpl: XNode, event: 'initialize' | 'ready' | 'calculate' | 'validate'): XfaScript | null {
  let el: XNode | undefined;
  if (event === 'calculate' || event === 'validate') el = xchild(xchild(tpl, event), 'script');
  else {
    const ev = tpl.children.find((c) => c.name === 'event' && (event === 'ready' ? ['ready', 'docReady'].includes(c.attrs.activity ?? '') && (c.attrs.ref ?? '$') !== '$layout' : c.attrs.activity === event));
    el = xchild(ev, 'script');
  }
  if (!el) return null;
  const source = allText(el);
  if (!source.trim()) return null;
  return { language: languageOf(el), source };
}

/** A script element's language: FormCalc unless it says JavaScript (as the spec has it). */
function languageOf(el: XNode): ScriptLanguage {
  return /javascript/i.test(el.attrs.contentType ?? '') ? 'javascript' : 'formcalc';
}

/** Something a script did not do, or could not: shown after a conversion. */
export interface XfaNote {
  node: string;
  event: string;
  text: string;
}

type Special = { special: 'xfa' | 'form' | 'host' | 'layout' | 'event' } | { manager: FormNode; tpl: XNode };

export class XfaScripts {
  /** Messages the scripts showed (xfa.host.messageBox, app.alert). */
  readonly messages: string[] = [];
  readonly notes: XfaNote[] = [];
  private current: FormNode;
  private readonly hosts = new WeakMap<FormNode, HostObject>();
  private readonly initialized = new WeakSet<FormNode>();
  private readonly sandbox: Sandbox;
  private readonly parsed = new Map<string, Node[] | ScriptError>();
  private initializing = true;
  private readonly scriptObjects = new Map<string, string>();
  /** Steps for the outermost script running and every script it starts (execCalculate, addInstance). */
  private budget: StepBudget | null = null;
  /** The scripts running now, by node and event: one that would start itself again is not run. */
  private readonly running = new Map<FormNode, Set<string>>();

  constructor(readonly form: XfaForm) {
    this.current = form.root;
    const base = new Map<string, unknown>();
    languageGlobals(base, () => this.sandbox);
    base.set('xfa', this.xfaObject());
    base.set('app', plainHost('app', { alert: new HostFunction('alert', (args) => this.message(args[0])), viewerType: 'Exchange-Pro', viewerVersion: 11 }));
    base.set('console', plainHost('console', { println: new HostFunction('println', () => undefined) }));
    base.set('event', this.eventObject());
    this.sandbox = new Sandbox(new ScopedGlobals(base, (name) => this.freeName(name)));
    for (const n of form.walk()) {
      for (const s of xchild(n.tpl, 'variables')?.children ?? []) if (s.name === 'script' && s.attrs.name && languageOf(s) === 'javascript') this.scriptObjects.set(s.attrs.name, allText(s));
    }
  }

  /** Runs everything Acrobat runs when the form opens. */
  runAll() {
    for (const n of this.form.walk()) this.initialize(n);
    this.initializing = false;
    for (const n of [...this.form.walk()]) {
      const s = scriptOf(n.tpl, 'ready');
      if (s) this.run(n, 'ready', s);
    }
    this.calculateAll();
    this.validateAll();
  }

  private initialize(n: FormNode) {
    if (this.initialized.has(n)) return;
    this.initialized.add(n);
    const s = scriptOf(n.tpl, 'initialize');
    if (s) this.run(n, 'initialize', s);
  }

  /** Runs the calculate scripts in document order until no value changes (at most a few passes). */
  calculateAll() {
    for (let pass = 0; pass < 10; pass++) {
      let changed = false;
      for (const n of [...this.form.walk()]) if (this.calculate(n)) changed = true;
      if (!changed) break;
    }
  }

  private calculate(n: FormNode): boolean {
    const s = scriptOf(n.tpl, 'calculate');
    if (!s || n.tag !== 'field' && n.tag !== 'draw' && n.tag !== 'exclGroup') return false;
    const before = n.value;
    const { ok, value } = this.run(n, 'calculate', s);
    if (ok && value !== undefined) this.form.setValue(n, toFc(value));
    return n.value !== before;
  }

  validateAll() {
    for (const n of this.form.walk()) {
      const s = scriptOf(n.tpl, 'validate');
      if (!s) continue;
      const { ok, value } = this.run(n, 'validate', s);
      if (ok && value !== undefined && !truthyResult(value)) {
        const msg = xchild(xchild(n.tpl, 'validate'), 'message')?.children.find((c) => c.attrs.name === 'scriptTest');
        n.invalid = (msg ? allText(msg).trim() : '') || `${n.name || 'A field'} is not valid.`;
      }
    }
  }

  /** Runs a script with `node` as `this` / `$`. `value` is its result (its last expression). */
  run(node: FormNode, event: string, s: XfaScript): { ok: boolean; value: unknown } {
    const events = this.running.get(node) ?? new Set<string>();
    if (events.has(event)) {
      this.note(node, event, 'not run: it started itself again');
      return { ok: false, value: undefined };
    }
    events.add(event);
    this.running.set(node, events);
    const outer = this.current;
    const top = !this.budget;
    if (top) this.budget = new StepBudget(SCRIPT_STEPS);
    this.current = node;
    try {
      if (s.language === 'formcalc') return { ok: true, value: new FormCalc(this.fcHost(), undefined, this.budget).run(s.source) };
      const body = this.parse(this.withScriptObjects(s.source));
      if (body instanceof ScriptError) throw body;
      const ignored = new Set(this.sandbox.ignored);
      this.sandbox.ignored.clear();
      try {
        return { ok: true, value: this.sandbox.run(body, this.host(node), this.budget) };
      } finally {
        for (const what of this.sandbox.ignored) this.note(node, event, `not run: ${what}`);
        // A script started by another's host call leaves the outer one's list as it was.
        this.sandbox.ignored.clear();
        for (const what of ignored) this.sandbox.ignored.add(what);
      }
    } catch (e) {
      this.note(node, event, `stopped: ${e instanceof FcError || e instanceof ScriptError || e instanceof Error ? e.message : String(e)}`);
      return { ok: false, value: undefined };
    } finally {
      this.current = outer;
      if (top) this.budget = null;
      events.delete(event);
      if (!events.size) this.running.delete(node);
    }
  }

  private parse(src: string): Node[] | ScriptError {
    let body = this.parsed.get(src);
    if (!body) {
      try {
        body = parseScript(src);
      } catch (e) {
        body = e instanceof ScriptError ? e : new ScriptError(String(e));
      }
      this.parsed.set(src, body);
    }
    return body;
  }

  /** Script objects a script uses, defined in front of it as objects of their functions and variables. */
  private withScriptObjects(src: string): string {
    let pre = '';
    for (const [name, code] of this.scriptObjects) {
      // The name comes from the PDF: only a plain identifier is a script object a script can use.
      if (!/^[A-Za-z_]\w*$/.test(name) || !new RegExp(`\\b${escapeRegExp(name)}\\s*\\.`).test(src)) continue;
      const body = this.parse(code);
      if (body instanceof ScriptError) continue;
      const names = body.flatMap((n) => (n.k === 'var' ? n.decls.map(([d]) => d) : []));
      pre += `var ${name} = (function () {\n${code}\nreturn { ${names.map((d) => `${d}: ${d}`).join(', ')} };\n})();\n`;
    }
    return pre + src;
  }

  private note(node: FormNode, event: string, text: string) {
    const name = node.name || node.tag;
    if (!this.notes.some((n) => n.node === name && n.event === event && n.text === text)) this.notes.push({ node: name, event, text });
  }

  private message(m: unknown): number {
    this.messages.push(valueText(toFc(m)));
    return 1;
  }

  // --- The object model for JavaScript ----------------------------------------------------

  /** A name a script uses without declaring it: a node in scope (a field, a subform), or `_Name`. */
  private freeName(name: string): unknown {
    if (name.startsWith('_') && name.length > 1) {
      const m = this.managerIn(this.current, name.slice(1), true);
      if (m) return this.managerHost(m.parent, m.tpl);
    }
    const hit = this.form.resolve(this.current, name)[0];
    return hit ? this.host(hit) : MISSING;
  }

  /** The instance manager for the repeating subform `name` seen from a node (its children, or upward). */
  private managerIn(from: FormNode, name: string, upward: boolean): { parent: FormNode; tpl: XNode } | null {
    for (let n: FormNode | null = from; n; n = upward ? n.parent : null) {
      const m = templateChild(n, name);
      if (m) return m;
    }
    return null;
  }

  host(n: FormNode): HostObject {
    let h = this.hosts.get(n);
    if (h) return h;
    const fn = (name: string, call: (args: unknown[]) => unknown) => new HostFunction(name, (args) => call(args));
    h = new HostObject(
      n.tag,
      (key) => {
        switch (key) {
          case 'rawValue':
            return n.value;
          case 'formattedValue':
            return valueText(n.value);
          case 'isNull':
            return n.value === null;
          case 'name':
            return n.name;
          case 'index':
            return this.form.indexOf(n);
          case 'className':
            return n.tag;
          case 'somExpression':
            return this.form.somExpression(n);
          case 'parent':
            return n.parent ? this.host(n.parent) : null;
          case 'presence':
            return n.presence;
          case 'access':
            return n.readOnly ? 'readOnly' : 'open';
          case 'mandatory':
            return xchild(n.tpl, 'validate')?.attrs.nullTest ?? 'disabled';
          case 'instanceManager': {
            const parent = n.parent;
            return parent ? this.managerHost(parent, n.tpl) : null;
          }
          case 'nodes':
            return this.listHost(n.children);
          case 'all':
            return this.listHost(n.parent ? sameName(n.parent, n.name) : [n]);
          case 'resolveNode':
            return fn(key, (args) => {
              const hit = this.form.resolve(n, String(args[0] ?? ''))[0];
              return hit ? this.host(hit) : null;
            });
          case 'resolveNodes':
            return fn(key, (args) => this.listHost(this.form.resolve(n, String(args[0] ?? ''))));
          case 'execInitialize':
          case 'execCalculate':
          case 'execValidate':
            return fn(key, () => {
              for (const d of this.form.walk(n)) {
                if (key === 'execCalculate') this.calculate(d);
                else if (key === 'execInitialize') {
                  const s = scriptOf(d.tpl, 'initialize');
                  if (s) this.run(d, 'initialize', s);
                }
              }
              if (key === 'execValidate') this.validateAll();
              return true;
            });
          case 'addItem':
            return fn(key, (args) => {
              n.items.display.push(valueText(toFc(args[0])));
              n.items.save.push(valueText(toFc(args[1] ?? args[0])));
            });
          case 'clearItems':
            return fn(key, () => {
              n.items = { display: [], save: [] };
            });
          case 'boundItem':
            return fn(key, (args) => {
              const i = n.items.display.indexOf(valueText(toFc(args[0])));
              return i >= 0 ? n.items.save[i] : args[0];
            });
          case 'getDisplayItem':
            return fn(key, (args) => n.items.display[Number(args[0])] ?? null);
          case 'getSaveItem':
            return fn(key, (args) => n.items.save[Number(args[0])] ?? null);
          case 'selectedIndex':
            return n.items.save.indexOf(valueText(n.value));
          case 'length':
            return n.items.save.length;
        }
        if (key.startsWith('_') && key.length > 1) {
          const m = templateChild(n, key.slice(1));
          if (m) return this.managerHost(m.parent, m.tpl);
        }
        const kid = sameName(n, key)[0];
        return kid ? this.host(kid) : MISSING;
      },
      (key, v) => {
        switch (key) {
          case 'rawValue':
            this.form.setValue(n, toFc(v));
            return true;
          case 'presence':
            if (['visible', 'hidden', 'invisible', 'inactive'].includes(String(v))) n.presence = String(v) as FormNode['presence'];
            return true;
          case 'access':
            n.readOnly = String(v) !== 'open';
            return true;
          case 'selectedIndex': {
            const i = Number(v);
            this.form.setValue(n, i >= 0 ? (n.items.save[i] ?? null) : null);
            return true;
          }
        }
        return false;
      },
      () => n.children.map((c) => c.name).filter(Boolean),
    );
    this.hosts.set(n, h);
    return h;
  }

  private listHost(nodes: FormNode[]): HostObject {
    return new HostObject(
      'list',
      (key) => {
        if (key === 'length') return nodes.length;
        if (key === 'item') return new HostFunction('item', (args) => (nodes[Number(args[0])] ? this.host(nodes[Number(args[0])]!) : null));
        if (/^\d+$/.test(key)) return nodes[Number(key)] ? this.host(nodes[Number(key)]!) : undefined;
        return MISSING;
      },
      () => false,
      () => nodes.map((_, i) => String(i)),
    );
  }

  /** What instance managers do, for both languages. */
  private manager(parent: FormNode, tpl: XNode) {
    const occur = occurOf(tpl);
    const list = () => this.form.instancesOf(parent, tpl);
    const add = (at?: number): FormNode | null => {
      // Adding looks through the parent's children: work that counts against the script's steps.
      this.budget?.spend(1 + Math.floor(parent.children.length / 1000));
      const node = this.form.addInstance(parent, tpl, at);
      if (node && !this.initializing) for (const d of this.form.walk(node)) this.initialize(d);
      return node;
    };
    const setCount = (n: number) => {
      const want = Math.max(occur.min, occur.max === -1 ? n : Math.min(occur.max, n));
      while (list().length < want && add()) {
        /* adding */
      }
      while (list().length > want && this.form.removeInstance(parent, tpl, list().length - 1)) {
        /* removing */
      }
    };
    return { occur, list, add, setCount, remove: (i: number) => this.form.removeInstance(parent, tpl, i) };
  }

  private managerHost(parent: FormNode, tpl: XNode): HostObject {
    const m = this.manager(parent, tpl);
    const fn = (name: string, call: (args: unknown[]) => unknown) => new HostFunction(name, (args) => call(args));
    return new HostObject('instanceManager', (key) => {
      switch (key) {
        case 'count':
          return m.list().length;
        case 'min':
          return m.occur.min;
        case 'max':
          return m.occur.max;
        case 'name':
          return `_${tpl.attrs.name ?? ''}`;
        case 'addInstance':
          return fn(key, () => {
            const node = m.add();
            return node ? this.host(node) : null;
          });
        case 'insertInstance':
          return fn(key, (args) => {
            const node = m.add(Number(args[0]));
            return node ? this.host(node) : null;
          });
        case 'removeInstance':
          return fn(key, (args) => void m.remove(Number(args[0])));
        case 'setInstances':
          return fn(key, (args) => void m.setCount(Number(args[0])));
      }
      return MISSING;
    });
  }

  private xfaObject(): HostObject {
    const fn = (name: string, call: (args: unknown[]) => unknown) => new HostFunction(name, (args) => call(args));
    const form = new HostObject('form', (key) => {
      if (key === this.form.root.name) return this.host(this.form.root);
      if (key === 'resolveNode') return fn(key, (args) => this.resolveHost(String(args[0] ?? '')));
      return MISSING;
    });
    return new HostObject('xfa', (key) => {
      switch (key) {
        case 'resolveNode':
          return fn(key, (args) => this.resolveHost(String(args[0] ?? '')));
        case 'resolveNodes':
          return fn(key, (args) => this.listHost(this.form.resolve(this.current, String(args[0] ?? ''))));
        case 'form':
          return form;
        case 'host':
          return this.hostObject();
        case 'layout':
          return plainHost('layout', {
            pageCount: fn('pageCount', () => 1),
            absPageCount: fn('absPageCount', () => 1),
            page: fn('page', () => 1),
            absPage: fn('absPage', () => 0),
            relayout: fn('relayout', () => undefined),
          });
        case 'event':
          return this.eventObject();
      }
      return MISSING;
    });
  }

  private resolveHost(som: string): HostObject | null {
    const s = som.replace(/^xfa\.form\./, '');
    const hit = this.form.resolve(this.current, s)[0];
    return hit ? this.host(hit) : null;
  }

  private hostObject(): HostObject {
    return plainHost('host', {
      name: 'Acrobat',
      appType: 'Exchange-Pro',
      version: '11.0',
      platform: 'WIN',
      language: 'en_US',
      numPages: 1,
      currentPage: 0,
      validationsEnabled: true,
      calculationsEnabled: true,
      // Yes/no questions are answered No (3), so nothing is removed without anyone asking.
      messageBox: new HostFunction('messageBox', (args) => {
        this.message(args[0]);
        return Number(args[3]) >= 2 ? 3 : 1;
      }),
      setFocus: new HostFunction('setFocus', () => undefined),
      beep: new HostFunction('beep', () => undefined),
    });
  }

  private eventObject(): HostObject {
    return new HostObject('event', (key) => {
      switch (key) {
        case 'target':
          return this.host(this.current);
        case 'newText':
        case 'prevText':
          return valueText(this.current.value);
        case 'change':
          return '';
      }
      return MISSING;
    });
  }

  // --- The object model for FormCalc ------------------------------------------------------

  private fcHost(): FcHost {
    const specials = new Map<string, Special>([
      ['xfa', { special: 'xfa' }],
      ['$host', { special: 'host' }],
      ['$layout', { special: 'layout' }],
      ['$event', { special: 'event' }],
    ]);
    const isNode = (o: unknown): o is FormNode => !!o && typeof o === 'object' && 'tpl' in o && 'tag' in o;
    const manager = (o: unknown) => (o && typeof o === 'object' && 'manager' in o ? (o as { manager: FormNode; tpl: XNode }) : null);
    const special = (o: unknown) => (o && typeof o === 'object' && 'special' in o ? (o as { special: string }).special : null);
    const som = (name: string, index: number | '*' | null) => `${name}${index === null ? '' : `[${index}]`}`;
    return {
      lookup: (name, index) => {
        if (name === '$') return [this.current];
        if (name === '$form') return [this.form.root];
        const s = specials.get(name);
        if (s) return [s];
        if (name.startsWith('_') && name.length > 1) {
          const m = this.managerIn(this.current, name.slice(1), true);
          if (m) return [{ manager: m.parent, tpl: m.tpl }];
        }
        return this.form.resolve(this.current, som(name, index));
      },
      child: (obj, name, index, deep) => {
        const sp = special(obj);
        if (sp === 'xfa') return name === 'form' ? [{ special: 'form' }] : name === 'host' ? [{ special: 'host' }] : name === 'layout' ? [{ special: 'layout' }] : name === 'event' ? [{ special: 'event' }] : null;
        if (sp === 'form') return name === this.form.root.name ? [this.form.root] : null;
        if (!isNode(obj)) return null;
        if (name.startsWith('_') && name.length > 1) {
          const m = templateChild(obj, name.slice(1));
          return m ? [{ manager: m.parent, tpl: m.tpl }] : null;
        }
        const hits = this.form.resolve(obj, `${deep ? '..' : '$.'}${som(name, index)}`);
        return hits.length || sameName(obj, name).length ? hits : null;
      },
      get: (obj, prop) => {
        const m = manager(obj);
        if (m) {
          const list = this.form.instancesOf(m.manager, m.tpl);
          const o = occurOf(m.tpl);
          return prop === 'count' ? list.length : prop === 'min' ? o.min : prop === 'max' ? o.max : null;
        }
        if (special(obj) === 'host') return prop === 'name' ? 'Acrobat' : prop === 'version' ? '11.0' : prop === 'appType' ? 'Exchange-Pro' : null;
        if (!isNode(obj)) return null;
        switch (prop) {
          case 'rawValue':
          case 'value':
            return obj.value;
          case 'formattedValue':
            return valueText(obj.value);
          case 'isNull':
            return obj.value === null ? 1 : 0;
          case 'presence':
            return obj.presence;
          case 'name':
            return obj.name;
          case 'index':
            return this.form.indexOf(obj);
          case 'access':
            return obj.readOnly ? 'readOnly' : 'open';
          case 'className':
            return obj.tag;
          case 'instanceManager':
            return obj.parent ? { objects: [{ manager: obj.parent, tpl: obj.tpl }] } : null;
          case 'parent':
            return { objects: obj.parent ? [obj.parent] : [] };
        }
        this.note(this.current, 'formcalc', `not run: ${prop}`);
        return null;
      },
      set: (obj, prop, value) => {
        if (!isNode(obj)) return;
        if (prop === null || prop === 'rawValue' || prop === 'value') this.form.setValue(obj, value);
        else if (prop === 'presence') {
          if (['visible', 'hidden', 'invisible', 'inactive'].includes(String(value))) obj.presence = String(value) as FormNode['presence'];
        } else if (prop === 'access') obj.readOnly = String(value) !== 'open';
        else this.note(this.current, 'formcalc', `not run: ${prop} =`);
      },
      value: (obj) => (isNode(obj) ? obj.value : manager(obj) ? this.form.instancesOf(manager(obj)!.manager, manager(obj)!.tpl).length : null),
      call: (obj, method, args) => {
        const m = manager(obj);
        if (m) {
          const im = this.manager(m.manager, m.tpl);
          const lower = method.toLowerCase();
          if (lower === 'addinstance' || lower === 'insertinstance') {
            const node = im.add(lower === 'insertinstance' ? Number(args[0]) : undefined);
            return { objects: node ? [node] : [] };
          }
          if (lower === 'removeinstance') im.remove(Number(args[0]));
          else if (lower === 'setinstances') im.setCount(Number(args[0]));
          else this.note(this.current, 'formcalc', `not run: ${method}()`);
          return null;
        }
        const sp = special(obj);
        if (sp === 'host' && method === 'messageBox') {
          this.message(args[0] ?? '');
          return Number(args[3]) >= 2 ? 3 : 1;
        }
        if (sp === 'layout') return method === 'absPage' ? 0 : 1;
        if ((sp === 'xfa' || sp === 'form' || isNode(obj)) && (method === 'resolveNode' || method === 'resolveNodes')) {
          const from = isNode(obj) ? obj : this.current;
          const hits = this.form.resolve(from, valueText(args[0] ?? null));
          return { objects: method === 'resolveNode' ? hits.slice(0, 1) : hits };
        }
        if (isNode(obj) && method === 'execCalculate') {
          for (const d of this.form.walk(obj)) this.calculate(d);
          return null;
        }
        this.note(this.current, 'formcalc', `not run: ${method}()`);
        return null;
      },
    };
  }
}

/**
 * A repeating child subform of a node by name, for its instance manager (even with no instances):
 * its template, and the node its instances go in (the node, or a nameless subform in it).
 */
function templateChild(n: FormNode, name: string): { parent: FormNode; tpl: XNode } | null {
  for (const c of n.tpl.children) if ((c.name === 'subform' || c.name === 'subformSet') && c.attrs.name === name) return { parent: n, tpl: c };
  for (const c of n.children) {
    if (c.name || (c.tag !== 'subform' && c.tag !== 'subformSet')) continue;
    const deeper = templateChild(c, name);
    if (deeper) return deeper;
  }
  return null;
}

/** A script's result as a form value. */
export function toFc(v: unknown): FcValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') return v;
  return null;
}

/** Whether a validate script passed: false, 0 and "0" fail. */
function truthyResult(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v !== '0' && v.toLowerCase() !== 'false';
  return true;
}

/** Globals that also hold the names in scope of the node a script runs on. */
class ScopedGlobals extends Map<string, unknown> {
  constructor(
    base: Map<string, unknown>,
    private readonly free: (name: string) => unknown,
  ) {
    super(base);
  }
  override has(name: string): boolean {
    return super.has(name) || this.free(name) !== MISSING;
  }
  override get(name: string): unknown {
    if (super.has(name)) return super.get(name);
    const v = this.free(name);
    return v === MISSING ? undefined : v;
  }
}

/** Runs a form's scripts; the form is changed in place. */
export function runXfaScripts(form: XfaForm): { messages: string[]; notes: XfaNote[] } {
  const s = new XfaScripts(form);
  s.runAll();
  return { messages: s.messages, notes: s.notes };
}
