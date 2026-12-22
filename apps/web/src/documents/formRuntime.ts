/**
 * Runs a PDF form's field scripts (keystroke, validate, calculate, format: a field's /AA K, V, C
 * and F actions) the way Acrobat does, in the interpreter of formSandbox.ts. Scripts get the
 * subset of Acrobat's form API that real forms use: `event`, `this` / `getField` and field
 * values, `app.alert`, `util.printf` / `printd` / `printx` / `scand`, the AF* functions,
 * `display`, `color`, Math, Number, String, Date and RegExp. Anything else a script reaches for
 * (sending mail, opening pages, changing other fields' look) is not run and is reported in `notes`.
 */

import { HostFunction, HostObject, MISSING, MESSAGE_CHARS, NEW, Sandbox, SCRIPT_STEPS, ScriptError, StepBudget, parseScript, propOf, scriptObject, scriptRegExp, truthy, type Node } from './formSandbox';
import { DATE_FORMATS, TIME_FORMATS, dateFormat, dateProblem, makeNumber, maskKeystroke, numberFormat, numberKeystroke, parseDateEx, percentFormat, printd, printf, printfSize, printx, rangeProblem, specialFormat, specialKeystroke } from './afFormat';
import { calculate, numberValue, type CalcOp } from './formScripts';

export interface FieldScripts {
  calculate?: string;
  format?: string;
  keystroke?: string;
  validate?: string;
}

/** What the runtime needs to know of a field. */
export interface RuntimeField {
  name: string;
  type: string;
  value: string;
  scripts: FieldScripts;
  options?: readonly string[];
  readOnly?: boolean;
  required?: boolean;
  defaultValue?: string;
}

export type ScriptEvent = 'keystroke' | 'validate' | 'calculate' | 'format';

/** Something about a field's script: a part of it that was not run, or an error that stopped it. */
export interface ScriptNote {
  field: string;
  event: ScriptEvent;
  text: string;
}

/** Commits a value: whether it is accepted (and the value kept, which a keystroke script may change), or why not. */
export interface CommitResult {
  ok: boolean;
  value: string;
  message: string | null;
}

interface EventState {
  name: 'Keystroke' | 'Validate' | 'Calculate' | 'Format';
  target: string;
  value: unknown;
  change: string;
  selStart: number;
  selEnd: number;
  willCommit: boolean;
  rc: boolean;
  /** Red text asked for (AFNumber_Format's red negatives, or `event.target.textColor`). */
  textColor: string | null;
}

const FIELD_TYPES: Record<string, string> = { text: 'text', checkbox: 'checkbox', radio: 'radiobutton', dropdown: 'combobox', list: 'listbox', button: 'button', signature: 'signature' };

/** Acrobat's color arrays as CSS colours (for a format script's text colour). */
function cssColor(c: unknown): string | null {
  if (!Array.isArray(c)) return null;
  const n = (i: number) => Math.round(Math.max(0, Math.min(1, Number(c[i]) || 0)) * 255);
  const hex = (r: number, g: number, b: number) => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  switch (c[0]) {
    case 'G':
      return hex(n(1), n(1), n(1));
    case 'RGB':
      return hex(n(1), n(2), n(3));
    case 'CMYK': {
      const k = 1 - (Number(c[4]) || 0);
      return hex(...([1, 2, 3].map((i) => Math.round((1 - (Number(c[i]) || 0)) * k * 255)) as [number, number, number]));
    }
    default:
      return null;
  }
}

const COLORS: Record<string, unknown[]> = {
  transparent: ['T'],
  black: ['G', 0],
  white: ['G', 1],
  red: ['RGB', 1, 0, 0],
  green: ['RGB', 0, 1, 0],
  blue: ['RGB', 0, 0, 1],
  cyan: ['CMYK', 1, 0, 0, 0],
  magenta: ['CMYK', 0, 1, 0, 0],
  yellow: ['CMYK', 0, 0, 1, 0],
  dkGray: ['G', 0.25],
  gray: ['G', 0.5],
  ltGray: ['G', 0.75],
};

/** A text field's value as Acrobat hands it to scripts: a number when it reads as one. */
function scriptValue(v: string, type: string): string | number {
  if ((type === 'text' || type === 'dropdown') && /^\s*[+-]?(\d+\.?\d*|\.\d+)\s*$/.test(v)) return Number(v);
  return v;
}

/** What a script left in `event.value`, as a field value: numbers plain, with no needless decimals. */
function storedValue(v: unknown, sandbox: Sandbox): string {
  if (typeof v === 'number') return Number.isFinite(v) ? numberValue(v) : '';
  if (v === undefined || v === null) return '';
  return sandbox.toStr(v);
}

/** The most app.alert messages kept, and the most characters in all of them (the rest are dropped): they are shown to the user in one notice. */
export const ALERTS_MAX = 20;
export const ALERTS_CHARS = 10_000;
/** What one request may report about scripts: this many notes, this many characters in all (then a last one says how many more). */
export const NOTES_MAX = 100;
export const NOTES_CHARS = 20_000;

/** The longest value a script may leave in one field, and the most characters in all the values of one request (the script that would pass either is stopped, not stored). */
export const VALUE_CHARS = 1_000_000;
export const TOTAL_VALUE_CHARS = 16_000_000;
export const TOO_MUCH_DATA = 'The script made more field data than is allowed and was stopped.';

export interface RuntimeOptions {
  /** Scripts not to run, as `scriptKey(field, event)`: ones that took too long before. */
  skip?: ReadonlySet<string>;
  /** Told just before each script runs, so a caller can time them. */
  onScript?: (field: string, event: ScriptEvent) => void;
  /** Milliseconds one script may take on the clock (see Sandbox). */
  maxMs?: number;
}

/** Names one script of one field, for `RuntimeOptions.skip`. */
export const scriptKey = (field: string, event: ScriptEvent) => `${event}\u0000${field}`;

const clipMessage = (t: string) => (t.length > MESSAGE_CHARS + 40 ? `${t.slice(0, MESSAGE_CHARS + 40)}…` : t);

export const TOO_LONG = 'The script took too long and was stopped.';

export class FormRuntime {
  readonly values = new Map<string, string>();
  /** What the scripts did not do (at most NOTES_MAX, NOTES_CHARS characters in all, and a last one that counts the rest). Add through note(). */
  readonly notes: ScriptNote[] = [];
  private noteChars = 0;
  private notesLeftOut = 0;
  private noteMore: ScriptNote | null = null;
  /** app.alert messages, in order (at most ALERTS_MAX of them, ALERTS_CHARS characters in all). */
  readonly alerts: string[] = [];
  private alertChars = 0;
  /** The characters in all of `values`. */
  private valueChars = 0;
  /** The characters in all the texts `format` has returned. */
  private formatChars = 0;
  private readonly fields = new Map<string, RuntimeField>();
  private readonly parsed = new Map<string, Node[] | ScriptError>();
  private readonly sandbox: Sandbox;
  private ev: EventState | null = null;
  private readonly fieldObjects = new Map<string, HostObject>();
  private readonly doc: HostObject;

  constructor(
    fields: readonly RuntimeField[],
    private readonly calcOrder: readonly string[] = [],
    private readonly opts: RuntimeOptions = {},
  ) {
    for (const f of fields) {
      this.fields.set(f.name, f);
      this.values.set(f.name, f.value);
      this.valueChars += f.value.length;
    }
    this.doc = this.docObject();
    this.sandbox = new Sandbox(this.globals(), { maxMs: opts.maxMs });
  }

  /** Keeps an app.alert message, unless there are enough already; long ones are cut to what is left. */
  private addAlert(text: string) {
    if (this.alerts.length >= ALERTS_MAX || this.alertChars >= ALERTS_CHARS) return;
    const kept = text.slice(0, ALERTS_CHARS - this.alertChars);
    this.alertChars += kept.length;
    this.alerts.push(kept);
  }

  /** Sets a value (no scripts run). */
  set(name: string, value: string) {
    this.valueChars += value.length - (this.values.get(name)?.length ?? 0);
    this.values.set(name, value);
  }

  /** Stores a value, or throws when it is too long or the values of the request would pass their total. */
  private store(name: string, value: string) {
    const old = this.values.get(name)?.length ?? 0;
    if (value.length > VALUE_CHARS || this.valueChars - old + value.length > TOTAL_VALUE_CHARS) throw new ScriptError(TOO_MUCH_DATA);
    this.values.set(name, value);
    this.valueChars += value.length - old;
  }

  /**
   * A keystroke while typing: `before` became `after`. Runs the field's keystroke script with the
   * change Acrobat would report; false when the script refuses it.
   */
  keystroke(name: string, before: string, after: string): boolean {
    const src = this.fields.get(name)?.scripts.keystroke;
    if (!src) return true;
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let endB = before.length;
    let endA = after.length;
    while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) {
      endB--;
      endA--;
    }
    const ev = this.event('Keystroke', name, before, { change: after.slice(start, endA), selStart: start, selEnd: endB });
    this.run(name, 'keystroke', src, ev);
    return ev.rc;
  }

  /** Commits a typed value: the keystroke script on commit, then the validate script. Does not store it. */
  commit(name: string, value: string): CommitResult {
    const f = this.fields.get(name);
    if (!f) return { ok: true, value, message: null };
    const alertsBefore = this.alerts.length;
    let v = value;
    const refuse = (fallback: string): CommitResult => ({ ok: false, value, message: this.alerts.slice(alertsBefore).at(-1) ?? fallback });
    if (f.scripts.keystroke) {
      const ev = this.event('Keystroke', name, v, { willCommit: true });
      this.run(name, 'keystroke', f.scripts.keystroke, ev);
      if (!ev.rc) return refuse(`The value entered does not match the format of the field [ ${name} ]`);
      v = storedValue(ev.value, this.sandbox);
    }
    if (f.scripts.validate) {
      const ev = this.event('Validate', name, v, {});
      this.run(name, 'validate', f.scripts.validate, ev);
      if (!ev.rc) return refuse('That value is not accepted.');
    }
    return { ok: true, value: v, message: null };
  }

  /**
   * Runs the calculate scripts, calculation order (/CO) first then any others, until no value
   * changes (a total of totals settles in two passes). Returns the values that changed.
   */
  recalculate(): Map<string, string> {
    const changed = new Map<string, string>();
    const withCalc = [...this.fields.values()].filter((f) => f.scripts.calculate).map((f) => f.name);
    const names = [...this.calcOrder.filter((n) => withCalc.includes(n)), ...withCalc.filter((n) => !this.calcOrder.includes(n))];
    // All the passes together get one pass's worth of steps, so values that never settle cannot
    // run every script once per field.
    const budget = new StepBudget(SCRIPT_STEPS * names.length);
    for (let pass = 0; pass < names.length + 1; pass++) {
      let any = false;
      for (const name of names) {
        const f = this.fields.get(name)!;
        const current = this.values.get(name) ?? '';
        const ev = this.event('Calculate', name, scriptValue(current, f.type), {});
        if (!this.run(name, 'calculate', f.scripts.calculate!, ev, budget) || !ev.rc) continue;
        const next = storedValue(ev.value, this.sandbox);
        if (next !== current) {
          try {
            this.store(name, next);
          } catch {
            this.note(name, 'calculate', `stopped: ${TOO_MUCH_DATA}`);
            continue;
          }
          changed.set(name, next);
          any = true;
        }
      }
      if (!any) break;
    }
    return changed;
  }

  /** How a field's value is shown: its format script's result (and red text, if asked for). */
  format(name: string): { text: string; color: string | null } {
    const raw = this.values.get(name) ?? '';
    const src = this.fields.get(name)?.scripts.format;
    if (!src) return { text: raw, color: null };
    const ev = this.event('Format', name, raw, {});
    if (!this.run(name, 'format', src, ev)) return { text: raw, color: null };
    const text = storedValue(ev.value, this.sandbox);
    if (text.length > VALUE_CHARS || this.formatChars + text.length > TOTAL_VALUE_CHARS) {
      this.note(name, 'format', `stopped: ${TOO_MUCH_DATA}`);
      return { text: raw, color: null };
    }
    this.formatChars += text.length;
    return { text, color: ev.textColor };
  }

  /**
   * Runs every script once against the current values, changing nothing, to find what in them is
   * not run (and scripts that do not parse). For listing in the Forms panel.
   */
  check(): ScriptNote[] {
    const saved = new Map(this.values);
    for (const f of this.fields.values()) {
      const v = this.values.get(f.name) ?? '';
      if (f.scripts.keystroke) this.run(f.name, 'keystroke', f.scripts.keystroke, this.event('Keystroke', f.name, v, { willCommit: true }));
      if (f.scripts.validate) this.run(f.name, 'validate', f.scripts.validate, this.event('Validate', f.name, v, {}));
      if (f.scripts.calculate) this.run(f.name, 'calculate', f.scripts.calculate, this.event('Calculate', f.name, scriptValue(v, f.type), {}));
      if (f.scripts.format) this.run(f.name, 'format', f.scripts.format, this.event('Format', f.name, v, {}));
    }
    this.values.clear();
    this.valueChars = 0;
    for (const [k, v] of saved) {
      this.values.set(k, v);
      this.valueChars += v.length;
    }
    this.alerts.length = 0;
    this.alertChars = 0;
    return this.notes;
  }

  private event(name: EventState['name'], target: string, value: unknown, more: Partial<EventState>): EventState {
    return { name, target, value, change: '', selStart: 0, selEnd: 0, willCommit: false, rc: true, textColor: null, ...more };
  }

  /** Runs one script for one event; false if it could not run (a syntax error, or an error that stopped it). */
  private run(field: string, event: ScriptEvent, src: string, ev: EventState, budget: StepBudget | null = null): boolean {
    let body = this.parsed.get(src);
    if (!body) {
      try {
        body = parseScript(src);
      } catch (e) {
        body = e instanceof ScriptError ? e : new ScriptError(String(e));
      }
      this.parsed.set(src, body);
    }
    if (body instanceof ScriptError) {
      this.note(field, event, `not run: ${body.message}`);
      return false;
    }
    if (this.opts.skip?.has(scriptKey(field, event))) {
      this.note(field, event, `stopped: ${TOO_LONG}`);
      return false;
    }
    this.opts.onScript?.(field, event);
    const outer = this.ev;
    this.ev = ev;
    this.sandbox.ignored.clear();
    try {
      this.sandbox.run(body, this.doc, budget);
      return true;
    } catch (e) {
      this.note(field, event, `stopped: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally {
      for (const what of this.sandbox.ignored) this.note(field, event, `not run: ${what}`);
      this.ev = outer;
    }
  }

  /** Adds a note. Every note goes through here: its text is cut short, and past the caps the rest are only counted. */
  note(field: string, event: ScriptEvent, text: string) {
    field = clipMessage(field);
    text = clipMessage(text);
    if (this.notes.some((n) => n.field === field && n.event === event && n.text === text)) return;
    if (this.notesLeftOut === 0 && this.notes.length < NOTES_MAX - 1 && this.noteChars + text.length <= NOTES_CHARS) {
      this.notes.push({ field, event, text });
      this.noteChars += text.length;
      return;
    }
    this.notesLeftOut++;
    const more = `... ${this.notesLeftOut} more`;
    if (this.noteMore) this.noteMore.text = more;
    else this.notes.push((this.noteMore = { field: '', event, text: more }));
  }

  /** The value with the event's change spliced in (AFMergeChange). */
  private merged(ev: EventState): string {
    const v = this.sandbox.toStr(ev.value ?? '');
    if (ev.willCommit) return v;
    return v.slice(0, ev.selStart) + ev.change + v.slice(ev.selEnd);
  }

  private fieldObject(name: string): HostObject | null {
    const f = this.fields.get(name);
    // A name with no field of its own may be the parent of some ("total" of "total.1", "total.2").
    const kids = f ? [] : [...this.fields.keys()].filter((k) => k.startsWith(name + '.'));
    if (!f && !kids.length) return null;
    let o = this.fieldObjects.get(name);
    if (o) return o;
    const value = () => (f ? scriptValue(this.values.get(name) ?? '', f.type) : '');
    o = new HostObject(
      'Field',
      (key) => {
        switch (key) {
          case 'name':
            return name;
          case 'value':
            return value();
          case 'valueAsString':
            return f ? (this.values.get(name) ?? '') : '';
          case 'type':
            return f ? (FIELD_TYPES[f.type] ?? 'text') : 'text';
          case 'readonly':
            return !!f?.readOnly;
          case 'required':
            return !!f?.required;
          case 'defaultValue':
            return f?.defaultValue ?? '';
          case 'display':
            return 0;
          case 'hidden':
            return false;
          case 'numItems':
            return f?.options?.length ?? 0;
          case 'textColor':
            return this.ev?.target === name && this.ev.textColor ? ['RGB', ...[1, 3, 5].map((i) => parseInt(this.ev!.textColor!.slice(i, i + 2), 16) / 255)] : ['G', 0];
          case 'getArray':
            return new HostFunction('getArray', () => (f ? [this.fieldObject(name)] : kids.map((k) => this.fieldObject(k))));
          case 'getItemAt':
            return new HostFunction('getItemAt', (args) => f?.options?.[makeNumber(args[0]) ?? 0] ?? '');
          case 'isBoxChecked':
            return new HostFunction('isBoxChecked', () => {
              const v = this.values.get(name) ?? '';
              return v !== '' && v !== 'Off';
            });
          case 'toString':
            return new HostFunction('toString', () => `[object Field]`);
          case 'valueOf':
            return new HostFunction('valueOf', () => value());
        }
        return MISSING;
      },
      (key, v) => {
        if (key === 'value' && f) {
          this.store(name, storedValue(v, this.sandbox));
          return true;
        }
        if (key === 'textColor' && this.ev?.target === name && this.ev.name === 'Format') {
          this.ev.textColor = cssColor(v);
          return true;
        }
        return false;
      },
    );
    this.fieldObjects.set(name, o);
    return o;
  }

  private docObject(): HostObject {
    const getField = new HostFunction('getField', (args) => this.fieldObject(this.sandbox.toStr(args[0] ?? '')));
    return new HostObject(
      'Doc',
      (key) => {
        switch (key) {
          case 'getField':
            return getField;
          case 'numFields':
            return this.fields.size;
          case 'getNthFieldName':
            return new HostFunction('getNthFieldName', (args) => [...this.fields.keys()][makeNumber(args[0]) ?? 0] ?? '');
          case 'calculateNow':
            // Values are calculated after every change anyway.
            return new HostFunction('calculateNow', () => undefined);
          case 'dirty':
            return true;
        }
        return MISSING;
      },
      (key) => key === 'dirty',
    );
  }

  private globals(): Map<string, unknown> {
    const g = new Map<string, unknown>();
    const fn = (name: string, call: (args: unknown[], self: unknown) => unknown) => g.set(name, new HostFunction(name, (args, self) => call(args, self)));
    const num = (v: unknown, d = 0) => makeNumber(v) ?? d;
    const str = (v: unknown) => this.sandbox.toStr(v ?? '');
    const bool = (v: unknown) => truthy(v);
    const ev = () => this.ev!;
    const name = () => this.ev?.target ?? '';
    const refuse = (message: string | null) => {
      if (message) this.addAlert(message);
      ev().rc = false;
    };
    const formatError = () => `The value entered does not match the format of the field [ ${name()} ]`;

    g.set('event', this.eventObject());
    g.set('getField', this.doc.get('getField'));
    g.set('app', this.appObject());
    g.set('util', this.utilObject());
    g.set('display', plainHost('display', { visible: 0, hidden: 1, noPrint: 2, noView: 3 }));
    g.set('color', plainHost('color', Object.fromEntries(Object.entries(COLORS).map(([k, v]) => [k, [...v]]))));
    g.set('console', plainHost('console', { println: new HostFunction('println', () => undefined), show: new HostFunction('show', () => undefined), clear: new HostFunction('clear', () => undefined) }));
    languageGlobals(g, () => this.sandbox);

    // --- Acrobat's AF functions ---
    fn('AFMakeNumber', (args) => makeNumber(args[0]));
    fn('AFMergeChange', () => this.merged(ev()));
    fn('AFParseDateEx', (args) => parseDateEx(str(args[0]), str(args[1])));
    fn('AFSimple_Calculate', (args) => {
      const op = str(args[0]).toUpperCase() as CalcOp;
      let names = Array.isArray(args[1]) ? args[1].map(str) : [str(args[1])];
      if (names.length === 1 && names[0]!.includes(',')) names = names[0]!.split(',');
      // A parent name stands for its kids.
      const all = names.map((n) => n.trim()).filter(Boolean).flatMap((n) => (this.fields.has(n) ? [n] : [...this.fields.keys()].filter((k) => k.startsWith(n + '.'))));
      if (!['SUM', 'PRD', 'AVG', 'MIN', 'MAX'].includes(op)) return;
      ev().value = calculate({ op, fields: all }, (n) => this.values.get(n) ?? '');
    });
    const numberFormatFn = (args: unknown[]) => {
      // Acrobat's AFNumber_Format shows a value that is not a number as blank (pdf.js's aform.js does the same).
      if (makeNumber(ev().value) === null) {
        ev().value = '';
        return;
      }
      const r = numberFormat(ev().value, num(args[0]), num(args[1]), num(args[2]), str(args[4] ?? ''), bool(args[5]));
      ev().value = r.text;
      if (r.red) ev().textColor = '#ff0000';
    };
    const numberKeystrokeFn = (args: unknown[]) => {
      const e = ev();
      const r = numberKeystroke(this.merged(e), num(args[1]), e.willCommit);
      if (!r.ok) refuse(e.willCommit ? formatError() : null);
      else if (e.willCommit) e.value = r.value;
    };
    fn('AFNumber_Format', numberFormatFn);
    fn('AFNumber_Keystroke', numberKeystrokeFn);
    fn('AFPercent_Format', (args) => {
      ev().value = percentFormat(ev().value, num(args[0]), num(args[1]), bool(args[2]));
    });
    fn('AFPercent_Keystroke', numberKeystrokeFn);
    const dateFormatFn = (format: string) => {
      ev().value = dateFormat(ev().value, format);
    };
    const dateKeystrokeFn = (format: string) => {
      const e = ev();
      if (!e.willCommit) return;
      const problem = dateProblem(str(e.value), format, name());
      if (problem) refuse(problem);
    };
    fn('AFDate_Format', (args) => dateFormatFn(DATE_FORMATS[num(args[0])] ?? 'mm/dd/yyyy'));
    fn('AFDate_FormatEx', (args) => dateFormatFn(str(args[0])));
    fn('AFDate_Keystroke', (args) => dateKeystrokeFn(DATE_FORMATS[num(args[0])] ?? 'mm/dd/yyyy'));
    fn('AFDate_KeystrokeEx', (args) => dateKeystrokeFn(str(args[0])));
    fn('AFTime_Format', (args) => dateFormatFn(TIME_FORMATS[num(args[0])] ?? 'HH:MM'));
    fn('AFTime_FormatEx', (args) => dateFormatFn(str(args[0])));
    fn('AFTime_Keystroke', (args) => dateKeystrokeFn(TIME_FORMATS[num(args[0])] ?? 'HH:MM'));
    fn('AFTime_KeystrokeEx', (args) => dateKeystrokeFn(str(args[0])));
    fn('AFSpecial_Format', (args) => {
      ev().value = specialFormat(ev().value, num(args[0]));
    });
    fn('AFSpecial_Keystroke', (args) => {
      const e = ev();
      if (!specialKeystroke(this.merged(e), num(args[0]), e.willCommit)) refuse(e.willCommit ? formatError() : null);
    });
    fn('AFSpecial_KeystrokeEx', (args) => {
      const e = ev();
      // Format events run the same call in Acrobat; there it changes nothing.
      if (e.name === 'Format') return;
      if (!maskKeystroke(this.merged(e), str(args[0]), e.willCommit)) refuse(e.willCommit ? formatError() : null);
    });
    fn('AFRange_Validate', (args) => {
      const problem = rangeProblem(ev().value, bool(args[0]), num(args[1]), bool(args[2]), num(args[3]));
      if (problem) refuse(problem);
    });
    return g;
  }

  private eventObject(): HostObject {
    return new HostObject(
      'event',
      (key) => {
        const e = this.ev;
        if (!e) return MISSING;
        switch (key) {
          case 'value':
            return e.value;
          case 'change':
          case 'changeEx':
            return e.change;
          case 'selStart':
            return e.selStart;
          case 'selEnd':
            return e.selEnd;
          case 'willCommit':
            return e.willCommit;
          case 'rc':
            return e.rc;
          case 'name':
            return e.name;
          case 'type':
            return 'Field';
          case 'target':
          case 'source':
            return this.fieldObject(e.target);
          case 'targetName':
            return e.target;
          case 'commitKey':
            return e.willCommit ? 2 : 0;
          case 'keyDown':
          case 'modifier':
          case 'shift':
          case 'fieldFull':
            return false;
        }
        return MISSING;
      },
      (key, v) => {
        const e = this.ev;
        if (!e) return false;
        switch (key) {
          case 'value':
            // A list becomes its text now, so the script cannot change it into something huge after it is set.
            e.value = Array.isArray(v) ? this.sandbox.toStr(v) : v;
            return true;
          case 'change':
            e.change = this.sandbox.toStr(v ?? '');
            return true;
          case 'rc':
            e.rc = truthy(v);
            return true;
          case 'selStart':
          case 'selEnd':
            e[key] = makeNumber(v) ?? 0;
            return true;
        }
        return false;
      },
    );
  }

  private appObject(): HostObject {
    const alert = new HostFunction('alert', (args) => {
      const a = args[0];
      const text = propOf(a, 'cMsg') ?? a;
      this.addAlert(this.sandbox.toStr(text ?? ''));
      return 1;
    });
    return plainHost('app', {
      alert,
      beep: new HostFunction('beep', () => undefined),
      viewerType: 'Reader',
      viewerVariation: 'Reader',
      viewerVersion: 11,
      formsVersion: 11,
      platform: 'UNIX',
      language: 'ENU',
    });
  }

  private utilObject(): HostObject {
    const str = (v: unknown) => this.sandbox.toStr(v ?? '');
    return plainHost('util', {
      // Each is counted (from the size its text can have) before it is made.
      printf: new HostFunction('printf', (args) => {
        const format = str(args[0]);
        const rest = args.slice(1).map((a) => (Array.isArray(a) ? str(a) : a));
        this.sandbox.charge(printfSize(format, rest));
        return printf(format, rest);
      }),
      printd: new HostFunction('printd', (args) => {
        if (!(args[1] instanceof Date)) return '';
        const format = typeof args[0] === 'number' ? args[0] : str(args[0]);
        // A format's words grow to at most three times their length ("mmmm" is "September").
        this.sandbox.charge(typeof format === 'string' ? format.length * 3 + 64 : 64);
        return printd(format, args[1]);
      }),
      printx: new HostFunction('printx', (args) => {
        const mask = str(args[0]);
        const value = str(args[1]);
        this.sandbox.charge(mask.length + value.length);
        return printx(mask, value);
      }),
      scand: new HostFunction('scand', (args) => parseDateEx(str(args[1]), str(args[0]))),
    });
  }
}

/** A host object with fixed properties (read-only to scripts). */

/** JavaScript's own globals for a sandbox: Math, Number, String, parseInt, Array, Date, RegExp and the like. */
export function languageGlobals(g: Map<string, unknown>, sandbox: () => Sandbox): void {
  const fn = (name: string, call: (args: unknown[], self: unknown) => unknown) => g.set(name, new HostFunction(name, (args, self) => call(args, self)));
  const num = (v: unknown, d = 0) => makeNumber(v) ?? d;
  const str = (v: unknown) => sandbox().toStr(v ?? '');
    g.set('Math', mathObject());
    g.set('NaN', NaN);
    g.set('Infinity', Infinity);

    // --- The language's own functions ---
    const numberFn = new HostFunction('Number', (args) => (args.length ? sandbox().toNum(args[0]) : 0));
    g.set('Number', numberFn);
    fn('String', (args) => (args.length ? str(args[0]) : ''));
    fn('Boolean', (args) => truthy(args[0]));
    fn('parseInt', (args) => parseInt(str(args[0]), args[1] === undefined ? undefined : num(args[1])));
    fn('parseFloat', (args) => parseFloat(str(args[0])));
    fn('isNaN', (args) => Number.isNaN(sandbox().toNum(args[0])));
    fn('isFinite', (args) => Number.isFinite(sandbox().toNum(args[0])));
    fn('Array', (args) => {
      if (args.length !== 1 || typeof args[0] !== 'number') {
        // Array.apply(null, list) and Array(a, b, c) copy their arguments into a new list: counted before they are.
        sandbox().charge(args.length);
        return [...args];
      }
      // The size is counted before the list is made.
      const size = Math.max(0, Math.min(100_000, Number.isNaN(args[0]) ? 0 : Math.floor(args[0])));
      sandbox().charge(size);
      return new Array(size).fill(undefined);
    });
    fn('Object', () => scriptObject({}));
    fn('Error', (args) => scriptObject({ name: 'Error', message: str(args[0]) }));
    fn('RegExp', (args) =>
      args[0] instanceof RegExp ? scriptRegExp(args[0].source, args[1] === undefined ? args[0].flags : str(args[1])) : scriptRegExp(str(args[0]), args[1] === undefined ? '' : str(args[1])),
    );
    fn('Date', (args, self) => {
      if (self !== NEW) return new Date().toString();
      if (!args.length) return new Date();
      if (args.length === 1) return args[0] instanceof Date ? new Date(args[0].getTime()) : typeof args[0] === 'number' ? new Date(args[0]) : new Date(str(args[0]));
      const [y, m, d = 1, h = 0, mi = 0, s = 0, ms = 0] = args.map((a) => sandbox().toNum(a));
      return new Date(y!, m!, d, h, mi, s, ms);
    });
}

export function plainHost(name: string, props: Record<string, unknown>): HostObject {
  return new HostObject(
    name,
    (key) => (Object.hasOwn(props, key) ? props[key] : MISSING),
    () => false,
    () => Object.keys(props),
  );
}

function mathObject(): HostObject {
  const props: Record<string, unknown> = { PI: Math.PI, E: Math.E, LN2: Math.LN2, LN10: Math.LN10, LOG2E: Math.LOG2E, LOG10E: Math.LOG10E, SQRT2: Math.SQRT2, SQRT1_2: Math.SQRT1_2 };
  for (const k of ['abs', 'acos', 'asin', 'atan', 'atan2', 'ceil', 'cos', 'exp', 'floor', 'log', 'log10', 'max', 'min', 'pow', 'random', 'round', 'sign', 'sin', 'sqrt', 'tan', 'trunc'] as const) {
    const f = Math[k] as (...a: number[]) => number;
    props[k] = new HostFunction(k, (args, _self, sandbox) => f(...args.map((a) => sandbox.toNum(a))));
  }
  return plainHost('Math', props);
}
