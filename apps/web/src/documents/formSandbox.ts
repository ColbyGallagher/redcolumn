/**
 * A small JavaScript interpreter for PDF form scripts. It never hands a script to the browser's
 * own JavaScript (no eval, no Function, no worker running script text): it parses the script and
 * walks the tree itself. A script sees only the values and host objects given to it, nothing of the
 * page, and every step is counted, so a loop that never ends is stopped. Names a script uses that
 * the host does not provide are not run; they are reported (`ignored`). The interpreter itself runs
 * inside a Web Worker that is ended when one script takes too long (formScriptRunner.ts): steps do not
 * bound a regular expression, which the browser's engine runs and nothing can interrupt from inside.
 *
 * It covers the JavaScript that form scripts are written in: var/let/const, functions, if, for,
 * for-in, while, do, switch, try, the usual operators, strings, numbers, arrays, objects, regular
 * expressions and dates. Not covered (a syntax error, reported): classes, arrow functions,
 * template strings, destructuring, getters and setters, generators, async, labels.
 */

// --- Values -----------------------------------------------------------------------------------

/** A function provided by the host. `self` is the object it was called on. */
export class HostFunction {
  constructor(
    readonly name: string,
    readonly call: (args: unknown[], self: unknown, sandbox: Sandbox) => unknown,
  ) {}
}

/**
 * An object provided by the host: properties are read and written through `get` and `set`.
 * `get` returns MISSING for a property it does not have; `set` returns false for one it will not take.
 */
export class HostObject {
  constructor(
    readonly name: string,
    readonly get: (key: string) => unknown,
    readonly set: (key: string, value: unknown) => boolean = () => false,
    readonly keys: () => string[] = () => [],
  ) {}
}

/** A property or name the host does not have. */
export const MISSING: unique symbol = Symbol('missing');

/** A plain object made by a script ({} or new Object()). No prototype: only its own keys. */
class ScriptObject {
  readonly props = new Map<string, unknown>();
}

/** A function a script defines. */
class ScriptFunction {
  constructor(
    readonly name: string,
    readonly params: string[],
    readonly body: Node[],
    readonly scope: Scope,
  ) {}
}

class Scope {
  readonly vars = new Map<string, unknown>();
  constructor(readonly parent: Scope | null) {}
  lookup(name: string): Scope | null {
    for (let s: Scope | null = this; s; s = s.parent) if (s.vars.has(name)) return s;
    return null;
  }
}

/** Raised by `throw` in a script (caught by its own try/catch). */
class Thrown {
  constructor(readonly value: unknown) {}
}

/** Stops the script: a syntax error, a run that took too long, or an error the script did not catch. */
export class ScriptError extends Error {}

// --- Tokens -----------------------------------------------------------------------------------

type Tok = { t: 'num'; v: number; nl: boolean; at: number } | { t: 'str'; v: string; nl: boolean; at: number } | { t: 'name'; v: string; nl: boolean; at: number } | { t: 'punc'; v: string; nl: boolean; at: number } | { t: 're'; v: string; flags: string; nl: boolean; at: number } | { t: 'eof'; v: ''; nl: boolean; at: number };

const PUNCS = ['>>>=', '===', '!==', '>>>', '<<=', '>>=', '**', '==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '{', '}', '(', ')', '[', ']', ';', ',', '.', '?', ':', '+', '-', '*', '/', '%', '<', '>', '=', '!', '~', '&', '|', '^'];
const KEYWORDS_BEFORE_EXPR = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else']);

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let nl = false;
  const regexAllowed = () => {
    const last = out.at(-1);
    if (!last) return true;
    if (last.t === 'num' || last.t === 'str' || last.t === 're') return false;
    if (last.t === 'name') return KEYWORDS_BEFORE_EXPR.has(last.v);
    return !(last.v === ')' || last.v === ']' || last.v === '}' || last.v === '++' || last.v === '--');
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\n' || c === '\r' || c === ' ' || c === ' ') {
      nl = true;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw new ScriptError('A comment is not closed.');
      if (/[\n\r]/.test(src.slice(i, end))) nl = true;
      i = end + 2;
      continue;
    }
    const at = i;
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(src.slice(i))!;
      out.push({ t: 'num', v: Number(m[0]), nl, at });
      i += m[0].length;
    } else if (c === '"' || c === "'") {
      let s = '';
      i++;
      while (i < src.length && src[i] !== c) {
        let ch = src[i]!;
        if (ch === '\n') throw new ScriptError('A string is not closed.');
        if (ch === '\\') {
          i++;
          const e = src[i] ?? '';
          if (e === 'n') ch = '\n';
          else if (e === 't') ch = '\t';
          else if (e === 'r') ch = '\r';
          else if (e === 'b') ch = '\b';
          else if (e === 'f') ch = '\f';
          else if (e === 'v') ch = '\v';
          else if (e === '0' && !/[0-9]/.test(src[i + 1] ?? '')) ch = '\0';
          else if (e === 'x') {
            ch = String.fromCharCode(parseInt(src.slice(i + 1, i + 3), 16));
            i += 2;
          } else if (e === 'u') {
            ch = String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16));
            i += 4;
          } else if (e === '\r' || e === '\n') {
            ch = '';
            if (e === '\r' && src[i + 1] === '\n') i++;
          } else ch = e;
        }
        s += ch;
        i++;
      }
      if (src[i] !== c) throw new ScriptError('A string is not closed.');
      i++;
      out.push({ t: 'str', v: s, nl, at });
    } else if (/[A-Za-z_$À-￿]/.test(c)) {
      const m = /^[A-Za-z0-9_$À-￿]+/.exec(src.slice(i))!;
      out.push({ t: 'name', v: m[0], nl, at });
      i += m[0].length;
    } else if (c === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      for (; j < src.length; j++) {
        const ch = src[j];
        if (ch === '\\') j++;
        else if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) break;
        else if (ch === '\n') throw new ScriptError('A regular expression is not closed.');
      }
      const body = src.slice(i + 1, j);
      const flags = /^[a-z]*/.exec(src.slice(j + 1))![0];
      out.push({ t: 're', v: body, flags, nl, at });
      i = j + 1 + flags.length;
    } else if (c === '`') {
      throw new ScriptError('Template strings are not supported.');
    } else {
      const p = PUNCS.find((x) => src.startsWith(x, i));
      if (!p) throw new ScriptError(`Unexpected character "${c}".`);
      if (p === '=' && src[i + 1] === '>') throw new ScriptError('Arrow functions are not supported.');
      out.push({ t: 'punc', v: p, nl, at });
      i += p.length;
    }
    nl = false;
  }
  out.push({ t: 'eof', v: '', nl: true, at: src.length });
  return out;
}

// --- Syntax tree ------------------------------------------------------------------------------

export type Node =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 're'; source: string; flags: string }
  | { k: 'lit'; v: boolean | null | undefined }
  | { k: 'id'; name: string }
  | { k: 'this' }
  | { k: 'arr'; items: Node[] }
  | { k: 'obj'; props: [string, Node][] }
  | { k: 'fn'; name: string; params: string[]; body: Node[] }
  | { k: 'member'; obj: Node; prop: Node; computed: boolean }
  | { k: 'call'; callee: Node; args: Node[] }
  | { k: 'new'; callee: Node; args: Node[] }
  | { k: 'unary'; op: string; arg: Node }
  | { k: 'update'; op: string; prefix: boolean; arg: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'logic'; op: string; a: Node; b: Node }
  | { k: 'assign'; op: string; target: Node; value: Node }
  | { k: 'cond'; test: Node; yes: Node; no: Node }
  | { k: 'seq'; list: Node[] }
  | { k: 'var'; decls: [string, Node | null][] }
  | { k: 'expr'; e: Node }
  | { k: 'block'; body: Node[] }
  | { k: 'if'; test: Node; yes: Node; no: Node | null }
  | { k: 'for'; init: Node | null; test: Node | null; update: Node | null; body: Node }
  | { k: 'forin'; name: string; declare: boolean; obj: Node; body: Node; of: boolean }
  | { k: 'while'; test: Node; body: Node }
  | { k: 'do'; test: Node; body: Node }
  | { k: 'switch'; disc: Node; cases: { test: Node | null; body: Node[] }[] }
  | { k: 'break' }
  | { k: 'continue' }
  | { k: 'return'; arg: Node | null }
  | { k: 'throw'; arg: Node }
  | { k: 'try'; block: Node[]; param: string | null; handler: Node[] | null; finalizer: Node[] | null }
  | { k: 'empty' };

const BINARY: Record<string, number> = {
  '||': 1,
  '&&': 2,
  '|': 3,
  '^': 4,
  '&': 5,
  '==': 6,
  '!=': 6,
  '===': 6,
  '!==': 6,
  '<': 7,
  '>': 7,
  '<=': 7,
  '>=': 7,
  instanceof: 7,
  in: 7,
  '<<': 8,
  '>>': 8,
  '>>>': 8,
  '+': 9,
  '-': 9,
  '*': 10,
  '/': 10,
  '%': 10,
  '**': 11,
};
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=']);
const UNSUPPORTED = new Set(['class', 'yield', 'async', 'await', 'import', 'export', 'with', 'debugger', 'get', 'set']);

class Parser {
  private i = 0;
  private noIn = false;
  /** How deeply the text being read is nested (brackets, blocks, operators), so a hostile script cannot overflow the stack. */
  private nesting = 0;
  constructor(private readonly toks: Tok[]) {}

  /** Reads one more level of nesting, refused past MAX_NESTING. */
  private nest<T>(read: () => T): T {
    if (++this.nesting > MAX_NESTING) this.fail('The script is nested too deeply');
    try {
      return read();
    } finally {
      this.nesting--;
    }
  }

  private get tok() {
    return this.toks[this.i]!;
  }
  private is(v: string) {
    const t = this.tok;
    return (t.t === 'punc' || t.t === 'name') && t.v === v;
  }
  private eat(v: string) {
    if (this.is(v)) {
      this.i++;
      return true;
    }
    return false;
  }
  private expect(v: string) {
    if (!this.eat(v)) this.fail(`Expected "${v}"`);
  }
  private fail(why: string): never {
    const t = this.tok;
    throw new ScriptError(`${why} at character ${t.at + 1}${t.t === 'eof' ? ' (end of script)' : ` ("${t.t === 're' ? '/' + clip(t.v) + '/' : clip(String(t.v))}")`}.`);
  }
  private name(): string {
    const t = this.tok;
    if (t.t !== 'name') this.fail('Expected a name');
    this.i++;
    return t.v;
  }
  /** Ends a statement: a semicolon, or (as JavaScript allows) a new line, a closing brace or the end. */
  private semi() {
    if (this.eat(';')) return;
    if (this.tok.nl || this.is('}') || this.tok.t === 'eof') return;
    this.fail('Expected ";"');
  }

  program(): Node[] {
    const body: Node[] = [];
    while (this.tok.t !== 'eof') {
      body.push(this.statement());
    }
    return body;
  }

  private block(): Node[] {
    this.expect('{');
    const body: Node[] = [];
    while (!this.eat('}')) {
      if (this.tok.t === 'eof') this.fail('Expected "}"');
      body.push(this.statement());
    }
    return body;
  }

  private statement(): Node {
    return this.nest(() => this.statementAt());
  }

  private statementAt(): Node {
    const t = this.tok;
    if (t.t === 'punc') {
      if (t.v === '{') return { k: 'block', body: this.block() };
      if (t.v === ';') {
        this.i++;
        return { k: 'empty' };
      }
    }
    if (t.t === 'name') {
      if (UNSUPPORTED.has(t.v) && this.toks[this.i + 1]?.t === 'name') this.fail(`"${t.v}" is not supported`);
      switch (t.v) {
        case 'var':
        case 'let':
        case 'const': {
          const d = this.declarations();
          this.semi();
          return d;
        }
        case 'function': {
          this.i++;
          const fn = this.functionRest(this.name());
          return { k: 'var', decls: [[fn.name, fn]] };
        }
        case 'if': {
          this.i++;
          this.expect('(');
          const test = this.expression();
          this.expect(')');
          const yes = this.statement();
          const no = this.eat('else') ? this.statement() : null;
          return { k: 'if', test, yes, no };
        }
        case 'for':
          return this.forStatement();
        case 'while': {
          this.i++;
          this.expect('(');
          const test = this.expression();
          this.expect(')');
          return { k: 'while', test, body: this.statement() };
        }
        case 'do': {
          this.i++;
          const body = this.statement();
          this.expect('while');
          this.expect('(');
          const test = this.expression();
          this.expect(')');
          this.eat(';');
          return { k: 'do', test, body };
        }
        case 'switch': {
          this.i++;
          this.expect('(');
          const disc = this.expression();
          this.expect(')');
          this.expect('{');
          const cases: { test: Node | null; body: Node[] }[] = [];
          while (!this.eat('}')) {
            let test: Node | null = null;
            if (this.eat('case')) test = this.expression();
            else this.expect('default');
            this.expect(':');
            const body: Node[] = [];
            while (!this.is('case') && !this.is('default') && !this.is('}')) {
              if (this.tok.t === 'eof') this.fail('Expected "}"');
              body.push(this.statement());
            }
            cases.push({ test, body });
          }
          return { k: 'switch', disc, cases };
        }
        case 'break':
        case 'continue': {
          this.i++;
          if (this.tok.t === 'name' && !this.tok.nl) this.fail('Labels are not supported');
          this.semi();
          return { k: t.v };
        }
        case 'return': {
          this.i++;
          const arg = this.tok.nl || this.is(';') || this.is('}') || this.tok.t === 'eof' ? null : this.expression();
          this.semi();
          return { k: 'return', arg };
        }
        case 'throw': {
          this.i++;
          const arg = this.expression();
          this.semi();
          return { k: 'throw', arg };
        }
        case 'try': {
          this.i++;
          const block = this.block();
          let param: string | null = null;
          let handler: Node[] | null = null;
          let finalizer: Node[] | null = null;
          if (this.eat('catch')) {
            if (this.eat('(')) {
              param = this.name();
              this.expect(')');
            }
            handler = this.block();
          }
          if (this.eat('finally')) finalizer = this.block();
          if (!handler && !finalizer) this.fail('Expected "catch" or "finally"');
          return { k: 'try', block, param, handler, finalizer };
        }
      }
    }
    const e = this.expression();
    this.semi();
    return { k: 'expr', e };
  }

  private declarations(): Node {
    this.i++;
    const decls: [string, Node | null][] = [];
    do {
      if (this.is('{') || this.is('[')) this.fail('Destructuring is not supported');
      const name = this.name();
      decls.push([name, this.eat('=') ? this.assignment() : null]);
    } while (this.eat(','));
    return { k: 'var', decls };
  }

  private forStatement(): Node {
    this.i++;
    this.expect('(');
    let init: Node | null = null;
    if (!this.is(';')) {
      const declare = this.is('var') || this.is('let') || this.is('const');
      const save = this.i;
      if (declare) this.i++;
      // for (x in obj) / for (var x of list)
      if (this.tok.t === 'name' && (this.toks[this.i + 1]?.v === 'in' || this.toks[this.i + 1]?.v === 'of')) {
        const name = this.name();
        const of = this.name() === 'of';
        const obj = this.expression();
        this.expect(')');
        return { k: 'forin', name, declare, obj, body: this.statement(), of };
      }
      this.i = save;
      this.noIn = true;
      init = declare ? this.declarations() : { k: 'expr', e: this.expression() };
      this.noIn = false;
    }
    this.expect(';');
    const test = this.is(';') ? null : this.expression();
    this.expect(';');
    const update = this.is(')') ? null : this.expression();
    this.expect(')');
    return { k: 'for', init, test, update, body: this.statement() };
  }

  private functionRest(name: string): Node & { k: 'fn' } {
    this.expect('(');
    const params: string[] = [];
    if (!this.eat(')')) {
      do params.push(this.name());
      while (this.eat(','));
      this.expect(')');
    }
    return { k: 'fn', name, params, body: this.block() };
  }

  expression(): Node {
    const first = this.assignment();
    if (!this.is(',')) return first;
    const list = [first];
    while (this.eat(',')) list.push(this.assignment());
    return { k: 'seq', list };
  }

  private assignment(): Node {
    return this.nest(() => this.assignmentAt());
  }

  private assignmentAt(): Node {
    const left = this.conditional();
    const t = this.tok;
    if (t.t === 'punc' && ASSIGN.has(t.v)) {
      if (left.k !== 'id' && left.k !== 'member') this.fail('Cannot assign to this');
      this.i++;
      return { k: 'assign', op: t.v, target: left, value: this.assignment() };
    }
    return left;
  }

  private conditional(): Node {
    const test = this.binary(1);
    if (!this.eat('?')) return test;
    const noIn = this.noIn;
    this.noIn = false;
    const yes = this.assignment();
    this.noIn = noIn;
    this.expect(':');
    return { k: 'cond', test, yes, no: this.assignment() };
  }

  private binary(min: number): Node {
    let left = this.unary();
    for (let terms = 0; ; terms++) {
      const t = this.tok;
      if (t.t !== 'punc' && t.t !== 'name') return left;
      const prec = Object.hasOwn(BINARY, t.v) ? BINARY[t.v]! : 0;
      if (!prec || prec < min || (this.noIn && t.v === 'in')) return left;
      // 1+1+1+… nests to the left: the tree is as deep as the line is long.
      if (terms >= MAX_CHAIN) this.fail('The script is nested too deeply');
      this.i++;
      // ** groups to the right; the rest to the left.
      const right = this.nest(() => this.binary(t.v === '**' ? prec : prec + 1));
      left = t.v === '&&' || t.v === '||' ? { k: 'logic', op: t.v, a: left, b: right } : { k: 'bin', op: t.v, a: left, b: right };
    }
  }

  private unary(): Node {
    const t = this.tok;
    if ((t.t === 'punc' && ['!', '-', '+', '~'].includes(t.v)) || (t.t === 'name' && ['typeof', 'void', 'delete'].includes(t.v))) {
      this.i++;
      return { k: 'unary', op: t.v, arg: this.nest(() => this.unary()) };
    }
    if (t.t === 'punc' && (t.v === '++' || t.v === '--')) {
      this.i++;
      const arg = this.nest(() => this.unary());
      if (arg.k !== 'id' && arg.k !== 'member') this.fail('Cannot change this');
      return { k: 'update', op: t.v, prefix: true, arg };
    }
    const e = this.postfix();
    return e;
  }

  private postfix(): Node {
    const e = this.callOrMember(this.primary(), true);
    const t = this.tok;
    if (t.t === 'punc' && (t.v === '++' || t.v === '--') && !t.nl) {
      if (e.k !== 'id' && e.k !== 'member') this.fail('Cannot change this');
      this.i++;
      return { k: 'update', op: t.v, prefix: false, arg: e };
    }
    return e;
  }

  private callOrMember(e: Node, calls: boolean): Node {
    for (let links = 0; ; links++) {
      // a.b.c.d… and a[0][0]… nest to the left too.
      if (links > MAX_CHAIN) this.fail('The script is nested too deeply');
      if (this.eat('.')) {
        const t = this.tok;
        if (t.t !== 'name') this.fail('Expected a property name');
        this.i++;
        e = { k: 'member', obj: e, prop: { k: 'str', v: t.v }, computed: false };
      } else if (this.eat('[')) {
        const prop = this.expression();
        this.expect(']');
        e = { k: 'member', obj: e, prop, computed: true };
      } else if (calls && this.is('(')) {
        e = { k: 'call', callee: e, args: this.args() };
      } else return e;
    }
  }

  private args(): Node[] {
    this.expect('(');
    const args: Node[] = [];
    if (!this.eat(')')) {
      do args.push(this.assignment());
      while (this.eat(','));
      this.expect(')');
    }
    return args;
  }

  private primary(): Node {
    const t = this.tok;
    switch (t.t) {
      case 'num':
        this.i++;
        return { k: 'num', v: t.v };
      case 'str':
        this.i++;
        return { k: 'str', v: t.v };
      case 're':
        this.i++;
        return { k: 're', source: t.v, flags: t.flags };
      case 'eof':
        this.fail('Unexpected end of script');
    }
    if (t.t === 'punc') {
      if (t.v === '(') {
        this.i++;
        const noIn = this.noIn;
        this.noIn = false;
        const e = this.expression();
        this.noIn = noIn;
        this.expect(')');
        return e;
      }
      if (t.v === '[') {
        this.i++;
        const items: Node[] = [];
        while (!this.eat(']')) {
          items.push(this.assignment());
          if (!this.is(']')) this.expect(',');
        }
        return { k: 'arr', items };
      }
      if (t.v === '{') {
        this.i++;
        const props: [string, Node][] = [];
        while (!this.eat('}')) {
          const key = this.tok;
          if (key.t !== 'name' && key.t !== 'str' && key.t !== 'num') this.fail('Expected a property name');
          this.i++;
          this.expect(':');
          props.push([String(key.v), this.assignment()]);
          if (!this.is('}')) this.expect(',');
        }
        return { k: 'obj', props };
      }
      this.fail('Unexpected');
    }
    // A name.
    this.i++;
    switch (t.v) {
      case 'true':
        return { k: 'lit', v: true };
      case 'false':
        return { k: 'lit', v: false };
      case 'null':
        return { k: 'lit', v: null };
      case 'undefined':
        return { k: 'lit', v: undefined };
      case 'this':
        return { k: 'this' };
      case 'function':
        return this.functionRest(this.tok.t === 'name' ? this.name() : '');
      case 'new': {
        const callee = this.callOrMember(this.nest(() => this.primary()), false);
        return { k: 'new', callee, args: this.is('(') ? this.args() : [] };
      }
    }
    if (UNSUPPORTED.has(t.v) && t.v !== 'get' && t.v !== 'set') this.fail(`"${t.v}" is not supported`);
    return { k: 'id', name: t.v };
  }
}

/** Parses a script; throws ScriptError for a syntax error or something the interpreter does not cover. */
export function parseScript(src: string): Node[] {
  try {
    return new Parser(tokenize(src)).program();
  } catch (e) {
    // Text nested so deeply that the reader itself ran out of room.
    if (e instanceof RangeError) throw new ScriptError('The script is nested too deeply');
    throw e;
  }
}

// --- Running ----------------------------------------------------------------------------------

/** How deeply script functions may call each other (each call is many frames of the interpreter). */
const MAX_DEPTH = 150;
/** The deepest nesting of brackets, blocks and operators a script's text may have. */
const MAX_NESTING = 200;
/** The longest run of operators or member steps in a row (1+1+1…, a.b.c…): each makes the tree one level deeper to the left. */
const MAX_CHAIN = 500;
const BREAK = { k: 'break' } as const;
const CONTINUE = { k: 'continue' } as const;
type Completion = typeof BREAK | typeof CONTINUE | { k: 'return'; value: unknown } | null;

/** Property names no script may read or write on anything (they reach the real objects' internals). */
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__', 'caller', 'callee', 'arguments']);

const STRING_METHODS = new Set(['charAt', 'charCodeAt', 'concat', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'localeCompare', 'match', 'padEnd', 'padStart', 'repeat', 'replace', 'search', 'slice', 'split', 'startsWith', 'substr', 'substring', 'toLowerCase', 'toUpperCase', 'toLocaleLowerCase', 'toLocaleUpperCase', 'toString', 'trim', 'trimEnd', 'trimStart', 'valueOf']);
const NUMBER_METHODS = new Set(['toFixed', 'toPrecision', 'toString', 'toExponential', 'valueOf']);
const DATE_METHODS = new Set(['getDate', 'getDay', 'getFullYear', 'getYear', 'getHours', 'getMilliseconds', 'getMinutes', 'getMonth', 'getSeconds', 'getTime', 'getTimezoneOffset', 'setDate', 'setFullYear', 'setHours', 'setMilliseconds', 'setMinutes', 'setMonth', 'setSeconds', 'setTime', 'toDateString', 'toISOString', 'toString', 'toTimeString', 'valueOf']);
const REGEXP_PROPS = new Set(['source', 'global', 'ignoreCase', 'multiline', 'lastIndex']);

/** The longest string and list a script may make (the same caps a list's `length` already had). */
const MAX_STRING = 10_000_000;
const MAX_ITEMS = 100_000;
/** The most characters and list items one run may make in all (what it makes is kept alive until it ends, if the script holds on to it). */
const MAX_ALLOC = 20_000_000;
/** Characters or list items one step covers: work on long strings and lists counts as many steps. */
const WORK_PER_STEP = 1000;
/** Strings up to this long made by + are not counted. */
const JOIN_FREE = 256;

/**
 * Steps shared by several runs, so a script whose host calls run other scripts (a calculate script and
 * the ones it triggers) cannot multiply its allowance. Spending past `max` stops them all.
 */
export class StepBudget {
  used = 0;
  constructor(readonly max: number) {}
  spend(n = 1) {
    this.used += n;
    if (this.used > this.max) throw new ScriptError('The script ran too long and was stopped.');
  }
}

/** The longest regular expression a script may ask for, and the most a repeat may count ({n,m}: n and m). */
const PATTERN_MAX = 500;
const REPEAT_MAX = 100;
/** The most repeats a pattern may have that can match many times over (*, +, {n,} and {n,m} with m above 1). */
const REGEX_REPEATS_MAX = 6;
/** About how many steps the engine may take on a text: a pattern with k open-ended repeats can take length^(k+1) of them. */
const REGEX_WORK = 2e8;
/** The most "bits of choice" a pattern may have: each optional part, each choice that can match the same text two ways, and each count range adds some; the engine may try 2^bits ways. */
const REGEX_BITS_MAX = 16;
/** Only these flags are run (v and any other are refused). */
const REGEX_FLAGS = /^[dgimsuy]*$/;

/** One choice (the part between | signs) of a group while a pattern is read. */
interface PatternChoice {
  started: boolean;
  /** The first character it must match (folded for /i), or null when that is not one fixed character. */
  first: string | null;
  /** All of it when it is plain characters only, else null. */
  text: string | null;
}

/** A group while a pattern is read. */
interface PatternGroup {
  /** About log2 of the number of ways its repeats and choices can split a text. */
  bits: number;
  /** Open-ended repeats in it (and ranges like {1,3}), counted once for each time it can repeat. */
  reps: number;
  /** Holds a repeat that matches a varying number of times (including ?). */
  varying: boolean;
  /** A group (not a plain atom) is inside. */
  hasGroup: boolean;
  /** A | was seen. */
  bar: boolean;
  done: PatternChoice[];
  cur: PatternChoice;
  /** The atoms directly in it, for telling whether a repeat of it ends where each round ends. */
  atoms: { src: string; lit: string | null; quantified: boolean; variable: boolean }[];
}

const newChoice = (): PatternChoice => ({ started: false, first: null, text: '' });
const newGroup = (): PatternGroup => ({ bits: 0, reps: 0, varying: false, hasGroup: false, bar: false, done: [], cur: newChoice(), atoms: [] });

interface PatternInfo {
  /** Why the pattern is refused; null when it may run. */
  problem: string | null;
  /** How many characters of text it may be run on. */
  inputMax: number;
  /** The text length is raised to this, times `factor`, to count the work of a run. */
  exponent: number;
  factor: number;
}

/**
 * A character as `/iu` compares it: one representative for every character the engine treats as equal. Upper case
 * then lower case, except where upper case makes two letters (`ß` is `SS`): then lower case, so `ß` and `ẞ` (U+1E9E)
 * meet, as do `ſ` and `s`, and the Kelvin sign and `k`.
 */
export function foldChar(c: string): string {
  const u = c.toUpperCase();
  return u.length === 1 ? u.toLowerCase() : c.toLowerCase();
}

/** Whether one pattern atom (a character, escape or class) matches the character `ch`; true when unsure. */
function atomMatches(atom: string, ch: string, flags: string): boolean {
  if (/^\\[1-9k]/.test(atom)) return true;
  try {
    // unsafe-ok: a single character, escape or class, run on one character: cannot take long
    return new RegExp(`^(?:${atom})$`, flags.replace(/[gy]/g, '')).test(ch);
  } catch {
    return true;
  }
}

/**
 * A conservative reading of a pattern's source, for the shapes that take exponential or very long
 * polynomial time on a short text. It counts "bits": every optional part, every count range, every
 * choice that can match the same text two ways ((a|aa)); repeating a group multiplies its bits, and
 * the pattern is refused past REGEX_BITS_MAX. A group repeated without end that holds a repeat or
 * overlapping choices ((a+)+, (a|aa)*) is refused unless each round ends in a character the round's
 * own parts cannot match ((\d{1,3},)*), so every round has one place to end. Modifier groups ((?i:...)),
 * other group forms and flags other than dgimsuy are refused. What is left is run only on text short
 * enough for its repeats and bits (see `inputMax`), and its work is counted from them.
 *
 * This is the first line of defence only: a pattern it lets through can still be slow, so scripts run in
 * a Worker that is stopped when one takes too long (formWorker.ts).
 */
function readPattern(src: string, flags: string): PatternInfo {
  const refuse = (problem: string): PatternInfo => ({ problem, inputMax: 0, exponent: 1, factor: 1 });
  if (src.length > PATTERN_MAX) return refuse(`is longer than ${PATTERN_MAX} characters`);
  if (!REGEX_FLAGS.test(flags)) return refuse('has flags that are not supported');
  const fold = flags.includes('i');
  const canon = (c: string) => (fold ? foldChar(c) : c);
  const groups: PatternGroup[] = [newGroup()];
  /** The quantifier at i: its counts and where it ends, or null when there is none (a `{` that is no count is a plain character). */
  const quantifier = (i: number): { min: number; max: number; end: number } | null => {
    const c = src[i];
    let min: number;
    let max: number;
    let end: number;
    if (c === '*') [min, max, end] = [0, Infinity, i + 1];
    else if (c === '+') [min, max, end] = [1, Infinity, i + 1];
    else if (c === '?') [min, max, end] = [0, 1, i + 1];
    else if (c === '{') {
      const count = /\{(\d+)(?:(,)(\d*))?\}/y;
      count.lastIndex = i;
      const m = count.exec(src);
      if (!m) return null;
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3]);
      end = i + m[0].length;
    } else return null;
    if (src[end] === '?') end++;
    return { min, max, end };
  };
  const tooMany = () => refuse(`repeats more than ${REPEAT_MAX} times`);
  const overCounted = (q: { min: number; max: number } | null) => !!q && (q.min > REPEAT_MAX || (q.max !== Infinity && q.max > REPEAT_MAX));
  /** The bits a count range adds: log2 of how many counts it allows. */
  const rangeBits = (q: { min: number; max: number }) => (q.max === Infinity || q.min === q.max ? 0 : Math.ceil(Math.log2(q.max - q.min + 1)));
  /** A choice ended (by | or the end of its group). */
  const endChoice = (g: PatternGroup) => {
    g.done.push(g.cur.started ? g.cur : { started: true, first: null, text: '' });
    g.cur = newChoice();
  };
  /** The bits of ways to match a group's own choices can add up to: log2 of how many there are, when any of them overlap (at least 1). */
  const choiceBits = (g: PatternGroup): number => (g.bar && overlapping(g) ? Math.max(1, Math.ceil(Math.log2(g.done.length))) : 0);
  /** Choices that could match the same text in more than one way: one is the start of another, or they start alike. */
  const overlapping = (g: PatternGroup): boolean => {
    for (let a = 0; a < g.done.length; a++) {
      for (let b = a + 1; b < g.done.length; b++) {
        const x = g.done[a]!;
        const y = g.done[b]!;
        if (x.text !== null && y.text !== null) {
          if (x.text.startsWith(y.text) || y.text.startsWith(x.text)) return true;
        } else if (x.first === null || y.first === null || x.first === y.first) return true;
      }
    }
    return false;
  };
  /** Each round of a group ends in one fixed character that nothing else in the round can match, with one varying part at most. */
  const delimited = (g: PatternGroup): boolean => {
    if (g.hasGroup || g.bar || g.atoms.length < 2) return false;
    const last = g.atoms[g.atoms.length - 1]!;
    if (last.lit === null || last.quantified) return false;
    if (g.atoms.filter((a) => a.variable).length > 1) return false;
    return g.atoms.slice(0, -1).every((a) => !atomMatches(a.src, last.lit!, flags));
  };
  let i = 0;
  while (i < src.length) {
    const g = groups[groups.length - 1]!;
    const c = src[i]!;
    if (c === '|') {
      endChoice(g);
      g.bar = true;
      i++;
    } else if (c === '(') {
      g.cur.started = true;
      g.cur.first = null;
      g.cur.text = null;
      i++;
      if (src[i] === '?') {
        const after = src.slice(i + 1, i + 3);
        if (after[0] === ':' || after[0] === '=' || after[0] === '!') i += 2;
        else if (after === '<=' || after === '<!') i += 3;
        else if (after[0] === '<' && /^<[A-Za-z_$][\w$]*>/.test(src.slice(i + 1))) i = src.indexOf('>', i) + 1;
        else return refuse('uses a group form that is not supported');
      }
      groups.push(newGroup());
    } else if (c === ')') {
      if (groups.length === 1) return refuse('is not valid');
      endChoice(g);
      const ownBits = choiceBits(g);
      const own = ownBits > 0;
      groups.pop();
      const parent = groups[groups.length - 1]!;
      const q = quantifier(i + 1);
      if (overCounted(q)) return tooMany();
      const open = !!q && q.max === Infinity;
      const rounds = open && (g.varying || g.reps > 0 || own);
      if (rounds && !delimited(g)) return refuse('repeats a repeat or choices that can match the same text in more than one way and could take too long');
      const times = q && q.max !== Infinity ? Math.max(1, q.max) : 1;
      const bits = (g.bits + ownBits) * times + (q ? rangeBits(q) : 0);
      if (bits > REGEX_BITS_MAX) return refuse('could take too long (it can match a text in too many ways)');
      parent.bits += bits;
      // Each round of a delimited group ends in one place, so the rounds cost one repeat between them, whatever is inside.
      parent.reps += (rounds ? 0 : g.reps * times) + (q && (open || (q.max > 1 && q.min !== q.max)) ? 1 : 0);
      parent.varying ||= g.varying || (!!q && q.min !== q.max);
      parent.hasGroup = true;
      i = q ? q.end : i + 1;
    } else {
      let literal: string | null = null;
      let end = i + 1;
      if (c === '\\') {
        const e = src[i + 1] ?? '';
        end = i + 2;
        if ((e === 'p' || e === 'P' || e === 'u') && src[end] === '{') end = src.indexOf('}', end) + 1 || src.length;
        else if (e === 'k' && src[end] === '<') end = src.indexOf('>', end) + 1 || src.length;
        else if (!/[A-Za-z0-9]/.test(e)) literal = e;
      } else if (c === '[') {
        for (end = i + 1; end < src.length && src[end] !== ']'; end++) if (src[end] === '\\') end++;
        end++;
      } else if (c === '^' || c === '$') {
        i++;
        continue;
      } else if (c !== '.') literal = c;
      const q = quantifier(end);
      if (overCounted(q)) return tooMany();
      if (!g.cur.started) {
        g.cur.started = true;
        g.cur.first = literal !== null && !(q && q.min === 0) ? canon(literal) : null;
      }
      if (g.cur.text !== null) g.cur.text = literal !== null && !q ? g.cur.text + canon(literal) : null;
      const variable = !!q && q.min !== q.max;
      if (q && variable) {
        g.varying = true;
        g.bits += rangeBits(q);
      }
      if (q && (q.max === Infinity || (q.max > 1 && variable))) g.reps++;
      g.atoms.push({ src: src.slice(i, end), lit: literal !== null && literal.length === 1 ? literal : null, quantified: !!q, variable });
      i = q ? q.end : end;
    }
  }
  const top = groups[0]!;
  if (groups.length > 1) return refuse('is not valid');
  endChoice(top);
  const bits = top.bits + choiceBits(top);
  if (bits > REGEX_BITS_MAX) return refuse('could take too long (it can match a text in too many ways)');
  if (top.reps > REGEX_REPEATS_MAX) return refuse(`has more than ${REGEX_REPEATS_MAX} repeats and could take too long`);
  // Anchored at the start, a pattern tries one place; otherwise it tries each, one more factor of the text's length.
  const anchored = src.startsWith('^') && !top.bar && !flags.includes('m');
  const exponent = Math.max(1, top.reps + (anchored ? 0 : 1));
  const factor = 2 ** bits;
  return { problem: null, exponent, factor, inputMax: Math.min(MAX_STRING, Math.floor((REGEX_WORK / factor) ** (1 / exponent))) };
}

/** What readPattern found, kept for each regular expression a script made. */
const infoOf = new WeakMap<RegExp, PatternInfo>();
/** readPattern's answers for the sources seen lately (a regular expression written in a loop is read once). */
const readCache = new Map<string, PatternInfo>();

/**
 * A regular expression a script asks for. Refused when the pattern is long, counts past 100, can match in too many
 * ways, or repeats a repeat or overlapping choices such as (a+)+, (x*)*, (.*a){20} or (a|aa)+: since such patterns can
 * take exponential time on a short string and the engine cannot be stopped once it starts, they would freeze the page.
 * The pattern is read before it is compiled, so a huge one never reaches the engine. Run what is left through
 * `checkRegExpInput`, which keeps long text away from patterns with many repeats.
 */
export function scriptRegExp(source: string, flags: string): RegExp {
  const key = `${flags}/${source}`;
  let info = source.length > PATTERN_MAX ? undefined : readCache.get(key);
  if (!info) {
    info = readPattern(source, flags);
    if (source.length <= PATTERN_MAX) {
      if (readCache.size > 500) readCache.clear();
      readCache.set(key, info);
    }
  }
  if (info.problem) throw new ScriptError(`The regular expression /${source.slice(0, 80)}/ ${info.problem}, so it is not run.`);
  let re: RegExp;
  try {
    // unsafe-ok: this is the guard: a pattern a PDF's script asks for, compiled only once readPattern() has passed it
    re = new RegExp(source, flags);
  } catch {
    throw new ScriptError(`The regular expression /${source.slice(0, 80)}/ is not valid.`);
  }
  infoOf.set(re, info);
  return re;
}

/** Refuses text too long for the pattern to be run on safely; the pattern comes from scriptRegExp. */
export function checkRegExpInput(re: RegExp, text: string): void {
  if (text.length > (infoOf.get(re)?.inputMax ?? 1000)) throw new ScriptError('The text is too long for this regular expression to be run on it, so the script was stopped.');
}

/** The work of running the pattern on `length` characters, in characters (counted as steps by the sandbox). */
export function regExpWork(re: RegExp, length: number): number {
  const info = infoOf.get(re);
  return info ? Math.min(REGEX_WORK, length ** info.exponent * info.factor) : length;
}


/** Steps one run may take unless the host says otherwise. */
export const SCRIPT_STEPS = 200_000;

export interface SandboxOptions {
  /** Steps (expressions and statements) a run may take before it is stopped. */
  maxSteps?: number;
  /** Milliseconds a run may take on the clock (checked between steps; a worker's timeout covers what is not). */
  maxMs?: number;
}

/**
 * Runs scripts against host globals. Each `run` starts a fresh top-level scope (a script's
 * variables do not leak into the next), with `self` as `this`.
 */
export class Sandbox {
  /** Names and properties a script used that the host does not have; each listed once. */
  readonly ignored = new Set<string>();
  /** Lists something the host does not have: cut short, and at most IGNORED_MAX of them (a script cannot make this grow without end). */
  private ignore(what: string) {
    if (this.ignored.size < IGNORED_MAX) this.ignored.add(clip(what));
  }
  private steps = 0;
  /** Characters and list items made so far by this run (see charge). */
  private allocated = 0;
  private depth = 0;
  /** The call depth a run's own top level is at (above 0 for a run started by a host call). */
  private base = 0;
  /** Runs in progress: more than one when a host function a script called starts another. */
  private running = 0;
  /** A budget shared with other runs (see StepBudget), for the outermost run and those it starts. */
  private shared: StepBudget | null = null;
  private completion: unknown = undefined;
  private readonly maxSteps: number;
  private readonly maxMs: number | null;
  /** When the outermost run in progress must be done (the clock time), or null for no limit. */
  private deadline: number | null = null;

  constructor(
    private readonly globals: ReadonlyMap<string, unknown>,
    opts: SandboxOptions = {},
  ) {
    this.maxSteps = opts.maxSteps ?? SCRIPT_STEPS;
    this.maxMs = opts.maxMs ?? null;
  }

  /**
   * Runs a script. Returns its completion value: the value of the last expression statement run
   * outside a function (a script's result, as an expression).
   */
  run(src: string | Node[], self: unknown = undefined, budget: StepBudget | null = null): unknown {
    // A run started from inside another (a host function running more scripts) keeps the outer
    // run's steps and counts as one call deeper, so the two together stay within the limits.
    const nested = this.running > 0;
    const saved = { depth: this.depth, base: this.base, completion: this.completion };
    if (nested) {
      if (this.depth >= MAX_DEPTH) throw new ScriptError('The script called functions too deeply and was stopped.');
      this.depth++;
    } else {
      this.steps = 0;
      this.allocated = 0;
      this.depth = 0;
      this.shared = budget;
      this.deadline = this.maxMs === null ? null : Date.now() + this.maxMs;
    }
    this.base = this.depth;
    this.completion = undefined;
    this.running++;
    try {
      const body = typeof src === 'string' ? parseScript(src) : src;
      const scope = new Scope(null);
      this.hoist(body, scope);
      const c = this.execList(body, scope, self);
      if (c && c.k !== 'return') throw new ScriptError(`"${c.k}" outside a loop.`);
      return this.completion;
    } catch (e) {
      if (e instanceof Thrown) throw new ScriptError(`The script stopped with an error: ${clip(this.toStr(e.value instanceof ScriptObject ? (e.value.props.get('message') ?? 'Error') : e.value))}`);
      // The engine's own refusals: too much text or too many items made at once, or the script's tree too deep to walk.
      if (e instanceof RangeError) throw new ScriptError(/length/i.test(e.message) ? 'The script used too much memory and was stopped.' : 'The script is nested too deeply and was stopped.');
      if (e instanceof TypeError) throw new ScriptError(clip(e.message));
      throw e;
    } finally {
      this.running--;
      this.depth = saved.depth;
      this.base = saved.base;
      this.completion = saved.completion;
      if (!nested) this.shared = null;
    }
  }

  /** Calls a value as a function (a host callback calling back into a script function). */
  callValue(fn: unknown, args: unknown[], self: unknown = undefined): unknown {
    return this.invoke(fn, args, self, 'a callback');
  }

  private tick(n = 1) {
    this.steps += n;
    if (this.steps > this.maxSteps) throw new ScriptError('The script ran too long and was stopped.');
    this.shared?.spend(n);
    // Steps are not time: the clock is read now and then too (a run of steps that each take long).
    if (this.deadline !== null && (this.steps & 1023) < n && Date.now() > this.deadline) throw new ScriptError('The script took too long and was stopped.');
  }

  /** Counts the work of handling `size` characters or items, and refuses a string or list over the caps. */
  private work(size: number) {
    const n = Math.floor(size / WORK_PER_STEP);
    if (n > 0 && this.running > 0) this.tick(n);
  }

  /** Counts `n` characters or items as made by this run, refused past what one run may keep. */
  private alloc(n: number) {
    this.allocated += n;
    if (this.allocated > MAX_ALLOC) throw new ScriptError('The script used too much memory and was stopped.');
  }

  /**
   * For a host function to call BEFORE it makes a string or list of `cells` characters or items (from its size
   * worked out first): refused when that is past the caps, and counted against the run's memory and steps.
   */
  charge(cells: number) {
    if (!(cells <= MAX_STRING)) throw new ScriptError('The script made a string too long to keep and was stopped.');
    this.alloc(cells);
    this.work(cells);
  }

  /**
   * Reads a list a script handed to the host (or put in a host object) the way turning it to text would,
   * refusing one that is too large that way. A list nested in itself many times over (a = [a, a], again and
   * again) has more items to read than there are atoms in the world, and the host's own String() would try.
   */
  private checkList(list: unknown[]) {
    let items = 0;
    let length = 0;
    const path = new Set<unknown[]>([list]);
    const stack: { a: unknown[]; i: number }[] = [{ a: list, i: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      if (top.i >= top.a.length) {
        path.delete(top.a);
        stack.pop();
        continue;
      }
      const x = top.a[top.i++];
      if (++items > MAX_ITEMS) throw new ScriptError('The script made a list too long to keep and was stopped.');
      if (typeof x === 'string') {
        length += x.length + 1;
        if (length > MAX_STRING) throw new ScriptError('The script made a string too long to keep and was stopped.');
      } else if (Array.isArray(x) && !path.has(x)) {
        path.add(x);
        stack.push({ a: x, i: 0 });
      }
    }
    this.work(items);
  }

  /** Calls a host function. Lists passed to it are checked first: it may turn them to text with the host's own String(). */
  private callHost(fn: HostFunction, args: unknown[], self: unknown): unknown {
    for (const a of args) if (Array.isArray(a)) this.checkList(a);
    return fn.call(args, self, this);
  }

  /** A string or list a script made, refused when it is longer than the caps. */
  private sized<T>(v: T): T {
    if (typeof v === 'string') {
      if (v.length > MAX_STRING) throw new ScriptError('The script made a string too long to keep and was stopped.');
      this.work(v.length);
    } else if (Array.isArray(v)) {
      if (v.length > MAX_ITEMS) throw new ScriptError('The script made a list too long to keep and was stopped.');
      this.work(v.length);
    }
    return v;
  }

  /** var and function declarations are known from the top of their function, as in JavaScript. */
  private hoist(body: Node[], scope: Scope) {
    const visit = (n: Node | null) => {
      if (!n) return;
      switch (n.k) {
        case 'var':
          for (const [name, init] of n.decls) {
            if (init?.k === 'fn' && init.name === name && !scope.vars.has(name)) scope.vars.set(name, new ScriptFunction(name, init.params, init.body, scope));
            else if (!scope.vars.has(name)) scope.vars.set(name, undefined);
          }
          return;
        case 'block':
          n.body.forEach(visit);
          return;
        case 'if':
          visit(n.yes);
          visit(n.no);
          return;
        case 'for':
          visit(n.init);
          visit(n.body);
          return;
        case 'forin':
          if (n.declare && !scope.vars.has(n.name)) scope.vars.set(n.name, undefined);
          visit(n.body);
          return;
        case 'while':
        case 'do':
          visit(n.body);
          return;
        case 'switch':
          n.cases.forEach((c) => c.body.forEach(visit));
          return;
        case 'try':
          n.block.forEach(visit);
          n.handler?.forEach(visit);
          n.finalizer?.forEach(visit);
          return;
      }
    };
    body.forEach(visit);
  }

  private execList(body: Node[], scope: Scope, self: unknown): Completion {
    for (const n of body) {
      const c = this.exec(n, scope, self);
      if (c) return c;
    }
    return null;
  }

  private loopBody(body: Node, scope: Scope, self: unknown): Completion | 'break' {
    const c = this.exec(body, scope, self);
    if (c === BREAK) return 'break';
    if (c && c.k === 'return') return c;
    return null;
  }

  private exec(n: Node, scope: Scope, self: unknown): Completion {
    this.tick();
    switch (n.k) {
      case 'expr': {
        const v = this.eval(n.e, scope, self);
        if (this.depth === this.base) this.completion = v;
        return null;
      }
      case 'var':
        for (const [name, init] of n.decls) {
          if (init?.k === 'fn' && init.name === name) {
            scope.lookup(name)!.vars.set(name, new ScriptFunction(name, init.params, init.body, scope));
          } else if (init) this.setName(name, this.eval(init, scope, self), scope);
        }
        return null;
      case 'block':
        return this.execList(n.body, scope, self);
      case 'empty':
        return null;
      case 'if':
        if (truthy(this.eval(n.test, scope, self))) return this.exec(n.yes, scope, self);
        return n.no ? this.exec(n.no, scope, self) : null;
      case 'for': {
        if (n.init) this.exec(n.init, scope, self);
        while (!n.test || truthy(this.eval(n.test, scope, self))) {
          const c = this.loopBody(n.body, scope, self);
          if (c === 'break') break;
          if (c) return c;
          if (n.update) this.eval(n.update, scope, self);
          this.tick();
        }
        return null;
      }
      case 'forin': {
        const obj = this.eval(n.obj, scope, self);
        // A string is read as it goes, not copied into a list first; the work of reading it is counted up front.
        if (n.of && typeof obj === 'string') this.work(obj.length);
        const items: Iterable<unknown> = n.of ? (Array.isArray(obj) ? [...obj] : typeof obj === 'string' ? obj : []) : this.keysOf(obj);
        for (const item of items) {
          this.setName(n.name, item, scope);
          const c = this.loopBody(n.body, scope, self);
          if (c === 'break') break;
          if (c) return c;
        }
        return null;
      }
      case 'while':
        while (truthy(this.eval(n.test, scope, self))) {
          const c = this.loopBody(n.body, scope, self);
          if (c === 'break') break;
          if (c) return c;
          this.tick();
        }
        return null;
      case 'do':
        do {
          const c = this.loopBody(n.body, scope, self);
          if (c === 'break') break;
          if (c) return c;
          this.tick();
        } while (truthy(this.eval(n.test, scope, self)));
        return null;
      case 'switch': {
        const v = this.eval(n.disc, scope, self);
        let at = n.cases.findIndex((c) => c.test && this.eval(c.test, scope, self) === v);
        if (at < 0) at = n.cases.findIndex((c) => !c.test);
        if (at < 0) return null;
        for (let i = at; i < n.cases.length; i++) {
          const c = this.execList(n.cases[i]!.body, scope, self);
          if (c === BREAK) return null;
          if (c) return c;
        }
        return null;
      }
      case 'break':
        return BREAK;
      case 'continue':
        return CONTINUE;
      case 'return':
        return { k: 'return', value: n.arg ? this.eval(n.arg, scope, self) : undefined };
      case 'throw':
        throw new Thrown(this.eval(n.arg, scope, self));
      case 'try': {
        try {
          return this.execList(n.block, scope, self);
        } catch (e) {
          if (!n.handler || (!(e instanceof Thrown) && !(e instanceof TypeError) && !(e instanceof RangeError))) throw e;
          const inner = new Scope(scope);
          if (n.param) inner.vars.set(n.param, e instanceof Thrown ? e.value : errorObject(e.message));
          return this.execList(n.handler, inner, self);
        } finally {
          if (n.finalizer) {
            const c = this.execList(n.finalizer, scope, self);
            // A return in finally wins, as in JavaScript.
            if (c) return c; // eslint-disable-line no-unsafe-finally
          }
        }
      }
      default:
        this.eval(n, scope, self);
        return null;
    }
  }

  private keysOf(obj: unknown): string[] {
    if (obj instanceof ScriptObject) return [...obj.props.keys()];
    if (Array.isArray(obj)) return obj.map((_, i) => String(i));
    if (obj instanceof HostObject) return obj.keys();
    return [];
  }

  private lookupName(name: string, scope: Scope): unknown {
    const s = scope.lookup(name);
    if (s) return s.vars.get(name);
    if (this.globals.has(name)) return this.globals.get(name);
    return MISSING;
  }

  private setName(name: string, value: unknown, scope: Scope) {
    const s = scope.lookup(name);
    if (s) s.vars.set(name, value);
    else if (this.globals.has(name)) {
      // Host globals are fixed; an undeclared name becomes the script's own top-level variable.
      this.ignore(`${name} =`);
    } else {
      let top = scope;
      while (top.parent) top = top.parent;
      top.vars.set(name, value);
    }
  }

  private eval(n: Node, scope: Scope, self: unknown): unknown {
    this.tick();
    switch (n.k) {
      case 'num':
      case 'str':
        return n.v;
      case 'lit':
        return n.v;
      case 're':
        return scriptRegExp(n.source, n.flags);
      case 'this':
        return self;
      case 'id': {
        const v = this.lookupName(n.name, scope);
        if (v === MISSING) {
          this.ignore(n.name);
          return undefined;
        }
        return v;
      }
      case 'arr':
        return n.items.map((x) => this.eval(x, scope, self));
      case 'obj': {
        const o = new ScriptObject();
        for (const [k, v] of n.props) {
          if (FORBIDDEN.has(k)) throw new ScriptError(`The property "${k}" is not allowed.`);
          o.props.set(k, this.eval(v, scope, self));
        }
        return o;
      }
      case 'fn':
        return new ScriptFunction(n.name, n.params, n.body, scope);
      case 'member': {
        const obj = this.eval(n.obj, scope, self);
        const key = n.computed ? this.eval(n.prop, scope, self) : (n.prop as { v: string }).v;
        return this.getMember(obj, key, describe(n.obj));
      }
      case 'call': {
        let fn: unknown;
        let target: unknown = undefined;
        const label = describe(n.callee);
        if (n.callee.k === 'member') {
          target = this.eval(n.callee.obj, scope, self);
          const key = n.callee.computed ? this.eval(n.callee.prop, scope, self) : (n.callee.prop as { v: string }).v;
          fn = this.getMember(target, key, describe(n.callee.obj), true);
        } else if (n.callee.k === 'id') {
          fn = this.lookupName(n.callee.name, scope);
          if (fn === MISSING) fn = undefined;
        } else fn = this.eval(n.callee, scope, self);
        const args = n.args.map((a) => this.eval(a, scope, self));
        if (fn === undefined || fn === null) {
          // Not something the host provides: not run, reported.
          this.ignore(`${label}()`);
          return undefined;
        }
        return this.invoke(fn, args, target, label);
      }
      case 'new': {
        const ctor = n.callee.k === 'id' ? this.lookupName(n.callee.name, scope) : this.eval(n.callee, scope, self);
        const args = n.args.map((a) => this.eval(a, scope, self));
        const label = describe(n.callee);
        if (ctor instanceof HostFunction) return this.callHost(ctor, args, NEW);
        if (ctor instanceof ScriptFunction) {
          const o = new ScriptObject();
          const r = this.invoke(ctor, args, o, label);
          return r instanceof ScriptObject ? r : o;
        }
        this.ignore(`new ${label}()`);
        return undefined;
      }
      case 'unary': {
        if (n.op === 'typeof') {
          if (n.arg.k === 'id' && this.lookupName(n.arg.name, scope) === MISSING) return 'undefined';
          return typeOf(this.eval(n.arg, scope, self));
        }
        if (n.op === 'delete') {
          if (n.arg.k === 'member') {
            const obj = this.eval(n.arg.obj, scope, self);
            const key = this.toStr(n.arg.computed ? this.eval(n.arg.prop, scope, self) : (n.arg.prop as { v: string }).v);
            if (obj instanceof ScriptObject) return obj.props.delete(key);
          }
          return false;
        }
        const v = this.eval(n.arg, scope, self);
        switch (n.op) {
          case '!':
            return !truthy(v);
          case '-':
            return -this.toNum(v);
          case '+':
            return this.toNum(v);
          case '~':
            return ~this.toNum(v);
          case 'void':
            return undefined;
        }
        throw new ScriptError(`Unknown operator ${n.op}.`);
      }
      case 'update': {
        const old = this.toNum(this.eval(n.arg, scope, self));
        const next = n.op === '++' ? old + 1 : old - 1;
        this.assignTo(n.arg, next, scope, self);
        return n.prefix ? next : old;
      }
      case 'bin':
        return this.binary(n.op, this.eval(n.a, scope, self), this.eval(n.b, scope, self));
      case 'logic': {
        const a = this.eval(n.a, scope, self);
        if (n.op === '&&') return truthy(a) ? this.eval(n.b, scope, self) : a;
        return truthy(a) ? a : this.eval(n.b, scope, self);
      }
      case 'assign': {
        let v: unknown;
        if (n.op === '=') v = this.eval(n.value, scope, self);
        else v = this.binary(n.op.slice(0, -1), this.eval(n.target, scope, self), this.eval(n.value, scope, self));
        this.assignTo(n.target, v, scope, self);
        return v;
      }
      case 'cond':
        return truthy(this.eval(n.test, scope, self)) ? this.eval(n.yes, scope, self) : this.eval(n.no, scope, self);
      case 'seq': {
        let v: unknown;
        for (const x of n.list) v = this.eval(x, scope, self);
        return v;
      }
    }
    throw new ScriptError(`Unexpected ${n.k}.`);
  }

  private assignTo(target: Node, value: unknown, scope: Scope, self: unknown) {
    if (target.k === 'id') {
      this.setName(target.name, value, scope);
      return;
    }
    if (target.k !== 'member') throw new ScriptError('Cannot assign to this.');
    const obj = this.eval(target.obj, scope, self);
    const key = this.toStr(target.computed ? this.eval(target.prop, scope, self) : (target.prop as { v: string }).v);
    if (FORBIDDEN.has(key)) throw new ScriptError(`The property "${clip(key)}" is not allowed.`);
    if (obj instanceof ScriptObject) obj.props.set(key, value);
    else if (Array.isArray(obj)) {
      // A list that grows is counted before it does (a hole costs as much as an item), and refused past the cap.
      const grow = (to: number) => {
        if (!(to <= MAX_ITEMS)) throw new ScriptError('The script made a list too long to keep and was stopped.');
        if (to > obj.length) this.charge(to - obj.length);
      };
      if (key === 'length') {
        const to = Math.max(0, Math.floor(this.toNum(value)) || 0);
        grow(to);
        obj.length = to;
      } else if (/^\d+$/.test(key)) {
        grow(Number(key) + 1);
        obj[Number(key)] = value;
      } else this.ignore(`${describe(target.obj)}.${key} =`);
    } else if (obj instanceof HostObject) {
      if (Array.isArray(value)) this.checkList(value);
      if (!obj.set(key, value)) this.ignore(`${obj.name}.${key} =`);
    } else if (obj instanceof RegExp && key === 'lastIndex') obj.lastIndex = this.toNum(value);
    else if (obj === undefined || obj === null) throw new TypeError(`Cannot set "${clip(key)}" of ${String(obj)} (${describe(target.obj)}).`);
    else this.ignore(`${describe(target.obj)}.${key} =`);
  }

  /** A property of a value, through the allowed lists only: never the real objects' prototypes. */
  getMember(obj: unknown, rawKey: unknown, label: string, forCall = false): unknown {
    const key = typeof rawKey === 'number' ? String(rawKey) : this.toStr(rawKey);
    if (FORBIDDEN.has(key)) throw new ScriptError(`The property "${key}" is not allowed.`);
    if (obj === undefined || obj === null) throw new TypeError(`Cannot read "${clip(key)}" of ${String(obj)} (${label}).`);
    const method = (name: string, impl: (args: unknown[]) => unknown) => new HostFunction(name, (args) => impl(args));
    if (typeof obj === 'string') {
      if (key === 'length') return obj.length;
      if (/^\d+$/.test(key)) return obj[Number(key)];
      if (STRING_METHODS.has(key))
        return method(key, (args) => {
          this.work(obj.length);
          const r = this.sized(this.stringMethod(obj, key, args));
          if (typeof r === 'string') this.alloc(r.length);
          else if (Array.isArray(r)) this.alloc(r.length);
          return r;
        });
    } else if (typeof obj === 'number') {
      if (NUMBER_METHODS.has(key))
        return method(key, (args) => {
          const a = args.map((x) => (x === undefined ? undefined : this.toNum(x)));
          const n = obj as number;
          if (key === 'toFixed') return n.toFixed(Math.max(0, Math.min(100, a[0] ?? 0)));
          if (key === 'toPrecision') return a[0] === undefined ? String(n) : n.toPrecision(Math.max(1, Math.min(100, a[0])));
          if (key === 'toExponential') return n.toExponential(a[0] === undefined ? undefined : Math.max(0, Math.min(100, a[0])));
          if (key === 'toString') return n.toString(a[0] === undefined ? 10 : Math.max(2, Math.min(36, a[0])));
          return n;
        });
    } else if (typeof obj === 'boolean') {
      if (key === 'toString') return method(key, () => String(obj));
      if (key === 'valueOf') return method(key, () => obj);
    } else if (Array.isArray(obj)) {
      if (key === 'length') return obj.length;
      if (/^\d+$/.test(key)) return obj[Number(key)];
      const m = this.arrayMethod(obj, key);
      if (m) return m;
    } else if (obj instanceof ScriptObject) {
      if (obj.props.has(key)) return obj.props.get(key);
      if (key === 'hasOwnProperty') return method(key, (args) => obj.props.has(this.toStr(args[0])));
      if (key === 'toString') return method(key, () => '[object Object]');
      return undefined;
    } else if (obj instanceof HostObject) {
      const v = obj.get(key);
      if (v !== MISSING) return v;
      // A call is reported where it is made, as the script wrote it.
      if (!forCall) this.ignore(`${label}.${key}`);
      return undefined;
    } else if (obj instanceof RegExp) {
      if (REGEXP_PROPS.has(key)) return obj[key as 'source'];
      if (key === 'test') return method(key, (args) => obj.test(this.regExpInput(obj, args[0])));
      if (key === 'exec') return method(key, (args) => execResult(obj.exec(this.regExpInput(obj, args[0]))));
      if (key === 'toString') return method(key, () => String(obj));
    } else if (obj instanceof Date) {
      if (DATE_METHODS.has(key))
        return method(key, (args) => {
          const d = obj as unknown as Record<string, (...a: number[]) => unknown>;
          if (key === 'getYear') return obj.getFullYear() - 1900;
          return d[key]!.apply(obj, args.map((x) => this.toNum(x)));
        });
    } else if (obj instanceof ScriptFunction || obj instanceof HostFunction) {
      if (key === 'call') return method(key, (args) => this.invoke(obj, args.slice(1), args[0], label));
      if (key === 'apply')
        return method(key, (args) => {
          // The list is spread into the call's arguments: each one is counted as made.
          const list = Array.isArray(args[1]) ? args[1] : [];
          this.charge(list.length);
          return this.invoke(obj, list, args[0], label);
        });
      if (key === 'name') return obj.name;
      if (key === 'length') return obj instanceof ScriptFunction ? obj.params.length : 0;
    }
    if (forCall) return undefined;
    this.ignore(`${label}.${key}`);
    return undefined;
  }

  private invoke(fn: unknown, args: unknown[], self: unknown, label: string): unknown {
    this.tick();
    if (fn instanceof HostFunction) return this.callHost(fn, args, self);
    if (fn instanceof ScriptFunction) {
      if (this.depth >= MAX_DEPTH) throw new ScriptError('The script called functions too deeply and was stopped.');
      this.depth++;
      try {
        return this.callScript(fn, args, self);
      } finally {
        this.depth--;
      }
    }
    throw new TypeError(`${label} is not a function.`);
  }

  private callScript(fn: ScriptFunction, args: unknown[], self: unknown): unknown {
    {
      const scope = new Scope(fn.scope);
      fn.params.forEach((p, i) => scope.vars.set(p, args[i]));
      this.alloc(args.length);
      scope.vars.set('arguments', [...args]);
      this.hoist(fn.body, scope);
      const c = this.execList(fn.body, scope, self);
      return c && c.k === 'return' ? c.value : undefined;
    }
  }

  /** The text a pattern is to be run on, refused when too long for it, and counted as work. */
  private regExpInput(re: RegExp, value: unknown): string {
    const text = typeof value === 'string' ? value : this.toStr(value);
    checkRegExpInput(re, text);
    this.work(regExpWork(re, text.length));
    return text;
  }

  private stringMethod(s: string, key: string, args: unknown[]): unknown {
    const str = (i: number) => this.toStr(args[i]);
    const num = (i: number, d?: number) => (args[i] === undefined ? d : this.toNum(args[i]));
    switch (key) {
      case 'replace': {
        const re = args[0] instanceof RegExp ? args[0] : null;
        if (re) this.regExpInput(re, s);
        const pattern = re ?? str(0);
        const rep = args[1];
        // How many matches there can be: one for a string pattern or a pattern without g, else at most one per place.
        const matches = re && re.global ? s.length + 1 : 1;
        let grown = s.length;
        const grow = (by: number) => {
          grown += by;
          if (grown > MAX_STRING) throw new ScriptError('The script made a string too long to keep and was stopped.');
        };
        if (rep instanceof ScriptFunction || rep instanceof HostFunction)
          return s.replace(pattern, (...m: unknown[]) => {
            const made = this.toStr(this.invoke(rep, m.filter((x) => typeof x === 'string' || typeof x === 'number'), undefined, 'replace'));
            grow(made.length - String(m[0]).length);
            return made;
          });
        const text = str(1);
        if (!text.includes('$')) {
          // Counted as each match is made, so the result is not built once it is known to be too long.
          return s.replace(pattern, (m: string) => {
            grow(text.length - m.length);
            return text;
          });
        }
        // $&, $`, $', $1 to $99 and $<name> put the match, the text around it or a group of it in again, each as long as the text at most.
        let again = 0;
        for (let at = text.indexOf('$'); at >= 0; at = text.indexOf('$', at + 1)) if (/[&`'0-9<]/.test(text[at + 1] ?? ' ')) again++;
        if (matches * (text.length + again * s.length) + s.length > MAX_STRING) throw new ScriptError('The script made a string too long to keep and was stopped.');
        return s.replace(pattern, text);
      }
      case 'match': {
        const re = args[0] instanceof RegExp ? args[0] : scriptRegExp(str(0), '');
        this.regExpInput(re, s);
        return execResult(s.match(re));
      }
      case 'search': {
        const re = args[0] instanceof RegExp ? args[0] : scriptRegExp(str(0), '');
        this.regExpInput(re, s);
        return s.search(re);
      }
      case 'split': {
        if (args[0] === undefined) return [s];
        if (args[0] instanceof RegExp) this.regExpInput(args[0], s);
        // No more pieces than a list may hold are made: more is refused (by the check on the result) without being made.
        const asked = num(1);
        const limit = asked === undefined ? MAX_ITEMS + 1 : Number.isNaN(asked) ? 0 : asked >= 0 && asked <= MAX_ITEMS ? asked : MAX_ITEMS + 1;
        return s.split(args[0] instanceof RegExp ? args[0] : str(0), limit);
      }
      case 'concat': {
        // Each part is read as text and counted before they are put together.
        let total = s.length;
        const parts: string[] = [];
        for (const a of args) {
          const t = this.toStr(a);
          total += t.length;
          if (total > MAX_STRING) throw new ScriptError('The script made a string too long to keep and was stopped.');
          parts.push(t);
        }
        return s + parts.join('');
      }
      case 'repeat': {
        const count = Math.max(0, Math.min(10_000, num(0, 0)!));
        if (s.length * count > MAX_STRING) throw new ScriptError('The script made a string too long to keep and was stopped.');
        return s.repeat(count);
      }
      case 'padStart':
      case 'padEnd':
        return s[key](Math.min(10_000, num(0, 0)!), args[1] === undefined ? ' ' : str(1));
      case 'charAt':
      case 'charCodeAt':
      case 'substr':
      case 'substring':
      case 'slice':
        return (s[key] as (...a: (number | undefined)[]) => unknown)(...args.map((_, i) => num(i)));
      case 'indexOf':
      case 'lastIndexOf':
      case 'includes':
      case 'startsWith':
      case 'endsWith':
        return (s[key] as (a: string, b?: number) => unknown)(str(0), num(1));
      case 'localeCompare':
        return s.localeCompare(str(0));
      default:
        return (s[key as 'trim'] as () => unknown)();
    }
  }

  private arrayMethod(a: unknown[], key: string): HostFunction | null {
    const fnArg = (f: unknown) => (x: unknown, i: number) => this.invoke(f, [x, i, a], undefined, key);
    const impl: Record<string, (args: unknown[]) => unknown> = {
      push: (args) => (this.growBy(a, args.length), a.push(...args)),
      pop: () => a.pop(),
      shift: () => a.shift(),
      unshift: (args) => (this.growBy(a, args.length), a.unshift(...args)),
      join: (args) => this.joinList(a, args[0] === undefined ? ',' : this.toStr(args[0])),
      indexOf: (args) => a.indexOf(args[0]),
      lastIndexOf: (args) => a.lastIndexOf(args[0]),
      includes: (args) => a.includes(args[0]),
      slice: (args) => a.slice(args[0] === undefined ? undefined : this.toNum(args[0]), args[1] === undefined ? undefined : this.toNum(args[1])),
      splice: (args) => (this.growBy(a, Math.max(0, args.length - 2)), a.splice(this.toNum(args[0]), args[1] === undefined ? a.length : this.toNum(args[1]), ...args.slice(2))),
      concat: (args) => {
        // The size of the result is worked out first.
        let total = a.length;
        for (const x of args) total += Array.isArray(x) ? x.length : 1;
        if (total > MAX_ITEMS) throw new ScriptError('The script made a list too long to keep and was stopped.');
        return a.concat(...args.map((x) => (Array.isArray(x) ? x : [x])));
      },
      reverse: () => a.reverse(),
      sort: (args) => (args[0] ? a.sort((x, y) => this.toNum(this.invoke(args[0], [x, y], undefined, 'sort'))) : a.sort((x, y) => (this.toStr(x) < this.toStr(y) ? -1 : this.toStr(x) > this.toStr(y) ? 1 : 0))),
      forEach: (args) => void a.forEach(fnArg(args[0])),
      map: (args) => a.map(fnArg(args[0])),
      filter: (args) => a.filter((x, i) => truthy(fnArg(args[0])(x, i))),
      some: (args) => a.some((x, i) => truthy(fnArg(args[0])(x, i))),
      every: (args) => a.every((x, i) => truthy(fnArg(args[0])(x, i))),
      reduce: (args) => (args.length > 1 ? a.reduce((acc, x, i) => this.invoke(args[0], [acc, x, i, a], undefined, 'reduce'), args[1]) : a.reduce((acc, x, i) => this.invoke(args[0], [acc, x, i, a], undefined, 'reduce'))),
      toString: () => this.joinList(a, ','),
    };
    const f = Object.hasOwn(impl, key) ? impl[key] : undefined;
    return f
      ? new HostFunction(key, (args) => {
          this.work(a.length);
          const r = f(args);
          // The list itself may have grown (push, unshift, splice), or a new one been made (concat, map).
          this.sized(a);
          if ((Array.isArray(r) && r !== a) || typeof r === 'string') this.alloc(r.length);
          return this.sized(r);
        })
      : null;
  }

  /** Counts `n` items about to be added to a list, refused when it would pass the cap (before they are made). */
  private growBy(a: unknown[], n: number) {
    if (!(a.length + n <= MAX_ITEMS)) throw new ScriptError('The script made a list too long to keep and was stopped.');
    this.alloc(n);
  }

  binary(op: string, a: unknown, b: unknown): unknown {
    switch (op) {
      case '+': {
        const pa = this.toPrimitive(a);
        const pb = this.toPrimitive(b);
        if (typeof pa === 'string' || typeof pb === 'string') {
          const sa = this.toStr(pa);
          const sb = this.toStr(pb);
          const length = sa.length + sb.length;
          if (length > MAX_STRING) throw new ScriptError('The script made a string too long to keep and was stopped.');
          // A long string made by joining two is counted: it is kept as long as the script holds it, and copied when read in full.
          if (length > JOIN_FREE) this.charge(length);
          return sa + sb;
        }
        return this.toNum(pa) + this.toNum(pb);
      }
      case '-':
        return this.toNum(a) - this.toNum(b);
      case '*':
        return this.toNum(a) * this.toNum(b);
      case '/':
        return this.toNum(a) / this.toNum(b);
      case '%':
        return this.toNum(a) % this.toNum(b);
      case '**':
        return this.toNum(a) ** this.toNum(b);
      case '==':
        return this.looseEquals(a, b);
      case '!=':
        return !this.looseEquals(a, b);
      case '===':
        return a === b || (typeof a === 'number' && typeof b === 'number' && a === b);
      case '!==':
        return a !== b;
      case '<':
      case '>':
      case '<=':
      case '>=': {
        const pa = this.toPrimitive(a);
        const pb = this.toPrimitive(b);
        const [x, y] = typeof pa === 'string' && typeof pb === 'string' ? [pa, pb] : [this.toNum(pa), this.toNum(pb)];
        return op === '<' ? x < y : op === '>' ? x > y : op === '<=' ? x <= y : x >= y;
      }
      case '&':
        return this.toNum(a) & this.toNum(b);
      case '|':
        return this.toNum(a) | this.toNum(b);
      case '^':
        return this.toNum(a) ^ this.toNum(b);
      case '<<':
        return this.toNum(a) << this.toNum(b);
      case '>>':
        return this.toNum(a) >> this.toNum(b);
      case '>>>':
        return this.toNum(a) >>> this.toNum(b);
      case 'in':
        return b instanceof ScriptObject ? b.props.has(this.toStr(a)) : Array.isArray(b) ? this.toNum(a) < b.length : b instanceof HostObject ? b.get(this.toStr(a)) !== MISSING : false;
      case 'instanceof':
        return (b === this.globals.get('Array') && Array.isArray(a)) || (b === this.globals.get('Date') && a instanceof Date) || (b === this.globals.get('RegExp') && a instanceof RegExp);
    }
    throw new ScriptError(`Unknown operator ${op}.`);
  }

  private looseEquals(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
    if (a === null || a === undefined || b === null || b === undefined) return false;
    const pa = this.toPrimitive(a);
    const pb = this.toPrimitive(b);
    if (typeof pa === typeof pb) return pa === pb;
    return this.toNum(pa) === this.toNum(pb);
  }

  private toPrimitive(v: unknown): unknown {
    if (v instanceof Date) return v.toString();
    if (Array.isArray(v) || v instanceof ScriptObject || v instanceof RegExp || v instanceof HostObject || v instanceof HostFunction || v instanceof ScriptFunction) return this.toStr(v);
    return v;
  }

  toNum(v: unknown): number {
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v === null) return 0;
    if (v === undefined) return NaN;
    if (typeof v === 'string') {
      const t = v.trim();
      return t === '' ? 0 : Number(t);
    }
    if (v instanceof Date) return v.getTime();
    if (Array.isArray(v)) return this.toNum(this.toStr(v));
    if (v instanceof HostObject) {
      const valueOf = v.get('valueOf');
      if (valueOf instanceof HostFunction) return this.toNum(valueOf.call([], v, this));
    }
    return NaN;
  }

  /**
   * A list's items as text, joined by `sep` (lists inside it by commas, as in JavaScript). Counts the
   * items it reads, so lists nested in themselves many times over cannot take forever; a list that
   * holds itself reads as empty there, as in JavaScript.
   */
  private joinList(list: unknown[], sep: string): string {
    let items = 0;
    let length = 0;
    const path = new Set<unknown[]>();
    const walk = (a: unknown[], by: string): string => {
      if (path.has(a)) return '';
      path.add(a);
      const parts: string[] = [];
      for (const x of a) {
        if (++items > MAX_ITEMS) throw new ScriptError('The script made a list too long to keep and was stopped.');
        const t = x === undefined || x === null ? '' : Array.isArray(x) ? walk(x, ',') : this.toStr(x);
        length += t.length + by.length;
        if (length > MAX_STRING) throw new ScriptError('The script made a string too long to keep and was stopped.');
        parts.push(t);
      }
      path.delete(a);
      return parts.join(by);
    };
    const s = walk(list, sep);
    this.work(items);
    return s;
  }

  toStr(v: unknown): string {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined) return String(v);
    if (Array.isArray(v)) return this.joinList(v, ',');
    if (v instanceof Date || v instanceof RegExp) return String(v);
    if (v instanceof ScriptObject) return '[object Object]';
    if (v instanceof HostObject) {
      const toString = v.get('toString');
      if (toString instanceof HostFunction) return this.toStr(toString.call([], v, this));
      return `[object ${v.name}]`;
    }
    if (v instanceof ScriptFunction || v instanceof HostFunction) return `function ${v.name}() {}`;
    return '';
  }
}

/** Passed as `self` to a host function called with `new`. */
export const NEW: unique symbol = Symbol('new');

export function truthy(v: unknown): boolean {
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (typeof v === 'string') return v !== '';
  return v !== false && v !== null && v !== undefined;
}

function typeOf(v: unknown): string {
  if (v === null) return 'object';
  if (v instanceof ScriptFunction || v instanceof HostFunction) return 'function';
  if (typeof v === 'object') return 'object';
  return typeof v;
}

/** A regular expression match as a plain list (its extra fields are not reachable). */
function execResult(m: RegExpMatchArray | RegExpExecArray | null): unknown[] | null {
  return m ? [...m] : null;
}

function errorObject(message: string): ScriptObject {
  const o = new ScriptObject();
  o.props.set('message', message);
  o.props.set('name', 'Error');
  return o;
}

/** A script object for host code: `{ message: ... }` and the like. */
export function scriptObject(entries: Record<string, unknown>): unknown {
  const o = new ScriptObject();
  for (const [k, v] of Object.entries(entries)) o.props.set(k, v);
  return o;
}

/** A property of a script object, or undefined (for host functions that take `{cMsg: ...}` style arguments). */
export function propOf(v: unknown, key: string): unknown {
  return v instanceof ScriptObject ? v.props.get(key) : undefined;
}

/** How an expression reads in a report: `app.alert`, `this.getField`, `util.printf`. */
/** The most characters of script text that go into a message. */
export const MESSAGE_CHARS = 200;
/** At most this many things the host does not have are listed for one run. */
const IGNORED_MAX = 100;

/** Text a script made, cut short for a message: a script may make a string of millions of characters. */
export function clip(text: string): string {
  return text.length > MESSAGE_CHARS ? `${text.slice(0, MESSAGE_CHARS)}…` : text;
}

function describe(n: Node): string {
  switch (n.k) {
    case 'id':
      return n.name;
    case 'this':
      return 'this';
    case 'member':
      return `${describe(n.obj)}${n.computed ? (n.prop.k === 'str' ? `["${n.prop.v}"]` : '[…]') : `.${(n.prop as { v: string }).v}`}`;
    case 'call':
      return `${describe(n.callee)}(…)`;
    case 'str':
      return JSON.stringify(n.v);
    default:
      return n.k;
  }
}
