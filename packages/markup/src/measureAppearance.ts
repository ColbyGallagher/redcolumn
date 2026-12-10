/**
 * What a measurement's saved appearance stream draws: its labels, arrowheads and curves. Bluebeam
 * keeps no key for where a caption sits, which way it reads, whether each segment is captioned or
 * how big the arrowheads are; the appearance is the only record, so an imported measurement takes
 * them from it.
 */

type Point = [number, number];
/** A PDF matrix [a b c d e f]. */
export type Matrix = [number, number, number, number, number, number];

export interface DrawnText {
  /** Its lines, joined by newlines. */
  text: string;
  /** The middle of the text block. */
  at: Point;
  /** The unit vector the text reads along. */
  dir: Point;
}

export interface DrawnAppearance {
  texts: DrawnText[];
  /** Filled triangles (arrowheads): length from tip to base, and half the base. */
  arrows: [length: number, half: number][];
  /** Where each path that has a curve starts. */
  curves: Point[];
}

/** `m` then `n`. */
function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

const apply = (m: Matrix, x: number, y: number): Point => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

const TOKEN = /\((?:\\[\s\S]|[^\\()]|\((?:\\[\s\S]|[^\\()])*\))*\)|<<|>>|<[0-9a-fA-F\s]*>|\[|\]|%[^\r\n]*|\/[^\s()<>[\]{}/%]*|[^\s()<>[\]{}/%]+/g;

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

/** A literal `(...)` or hex `<...>` string's characters, one per byte. */
function decodeString(token: string): string {
  if (token.startsWith('<')) {
    const hex = token.slice(1, -1).replace(/\s/g, '');
    return (hex.match(/../g) ?? []).map((h) => String.fromCharCode(parseInt(h, 16))).join('');
  }
  return token.slice(1, -1).replace(/\\([0-7]{1,3}|\r\n|[\s\S])/g, (_, e: string) => {
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return e === '\r\n' || e === '\r' || e === '\n' ? '' : (ESCAPES[e] ?? e);
  });
}

/**
 * Reads an appearance's content stream. `place` maps its coordinates to the page's user space, and
 * `widthOf` measures a string (to find each text's middle). Null when it draws through another
 * form, whose contents are not seen here, so nothing can be said about what is missing.
 */
export function readAppearance(content: string, place: Matrix, widthOf: (text: string, size: number) => number): DrawnAppearance | null {
  const out: DrawnAppearance = { texts: [], arrows: [], curves: [] };
  let ctm = place;
  const saved: Matrix[] = [];
  let args: string[] = [];
  let size = 0;
  let leading = 0;
  let line: Matrix = IDENTITY;
  let lines: { text: string; at: Point }[] = [];
  let dir: Point = [1, 0];
  // The current subpath: its points, and whether it is only straight lines.
  let path: Point[] = [];
  let curved = false;

  const nums = (n: number) => args.slice(-n).map(Number);
  const show = (text: string) => {
    if (!text) return;
    const to = multiply(line, ctm);
    // The middle of the line: half its width along, a little above the baseline.
    lines.push({ text, at: apply(to, widthOf(text, size) / 2, size * 0.35) });
    const length = Math.hypot(to[0], to[1]) || 1;
    dir = [to[0] / length, to[1] / length];
  };
  const move = (x: number, y: number) => {
    line = multiply([1, 0, 0, 1, x, y], line);
  };
  const arrow = () => {
    if (curved || path.length !== 3) return;
    const [a, tip, b] = path as [Point, Point, Point];
    out.arrows.push([Math.hypot(tip[0] - (a[0] + b[0]) / 2, tip[1] - (a[1] + b[1]) / 2), Math.hypot(a[0] - b[0], a[1] - b[1]) / 2]);
  };

  for (const token of content.match(TOKEN) ?? []) {
    if (/^[(<[\]/+\-.\d]/.test(token)) {
      args.push(token);
      continue;
    }
    if (token.startsWith('%')) continue;
    switch (token) {
      case 'q':
        saved.push(ctm);
        break;
      case 'Q':
        ctm = saved.pop() ?? ctm;
        break;
      case 'cm':
        ctm = multiply(nums(6) as Matrix, ctm);
        break;
      case 'BT':
        line = IDENTITY;
        lines = [];
        break;
      case 'ET':
        if (lines.length) {
          const mean = (i: 0 | 1) => lines.reduce((s, l) => s + l.at[i], 0) / lines.length;
          out.texts.push({ text: lines.map((l) => l.text).join('\n'), at: [mean(0), mean(1)], dir });
        }
        lines = [];
        break;
      case 'Tf':
        size = nums(1)[0]!;
        break;
      case 'TL':
        leading = nums(1)[0]!;
        break;
      case 'Tm':
        line = nums(6) as Matrix;
        break;
      case 'Td':
      case 'TD': {
        const [x, y] = nums(2) as [number, number];
        if (token === 'TD') leading = -y;
        move(x, y);
        break;
      }
      case 'T*':
        move(0, -leading);
        break;
      case 'Tj':
        show(decodeString(args.at(-1) ?? '()'));
        break;
      case "'":
      case '"':
        move(0, -leading);
        show(decodeString(args.at(-1) ?? '()'));
        break;
      case 'TJ':
        show(args.filter((a) => a.startsWith('(') || (a.startsWith('<') && a !== '<<')).map(decodeString).join(''));
        break;
      case 'm': {
        const [x, y] = nums(2) as [number, number];
        path = [apply(ctm, x, y)];
        curved = false;
        break;
      }
      case 'l': {
        const [x, y] = nums(2) as [number, number];
        path.push(apply(ctm, x, y));
        break;
      }
      case 'c':
      case 'v':
      case 'y':
        if (!curved && path.length) out.curves.push(path[0]!);
        curved = true;
        break;
      case 'b':
      case 'b*':
      case 'B':
      case 'B*':
      case 'f':
      case 'f*':
        arrow();
        path = [];
        break;
      case 'S':
      case 's':
      case 'n':
        path = [];
        break;
      case 'Do':
        return null;
    }
    args = [];
  }
  return out;
}
