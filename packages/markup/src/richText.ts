// Reads the mixed formatting of a FreeText annotation's /RC (rich text) into the plain text and
// the styled parts our text markups keep. Only what the model has is read: bold, italic,
// underline, strikethrough, colour, size, font and baseline rise (subscript / superscript), from
// `<p style>`, `<span style>` and the `<b>` `<i>` `<u>` `<s>` `<sub>` `<sup>` tags.

import { cssColor, fontFamilyOf } from './bluebeam';
import type { ParagraphStyle } from './model';
import { unescapeXml } from './xml';
import { normalizeSpans, type BaseTextStyle, type SpanStyle, type TextSpan } from './textSpans';

type TextAlign = NonNullable<ParagraphStyle['textAlign']>;

/** Default font-size ratio for subscript/superscript when `/RC` omits `font-size` (matches Bluebeam Revu). */
const SCRIPT_SIZE_RATIO = 0.5;
const SUB_RISE_RATIO = -0.125;
const SUPER_RISE_RATIO = 0.35;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** What a CSS declaration list (`font-weight:bold; color:#FF0000`) says about the styles we keep. */
function cssSpanStyle(css: string, baseSize: number): SpanStyle {
  const out: SpanStyle = {};
  let script: 'sub' | 'super' | null = null;
  for (const decl of css.slice(0, 2000).split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const key = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim().toLowerCase();
    if (key === 'font-weight') out.bold = /bold|^[6-9]00$/.test(value) ? true : value === 'normal' || /^[1-5]00$/.test(value) ? false : out.bold;
    else if (key === 'font-style') out.italic = /italic|oblique/.test(value) ? true : value === 'normal' ? false : out.italic;
    else if (key === 'text-decoration' || key === 'text-decoration-line') {
      if (value === 'none') {
        out.underline = false;
        out.strikethrough = false;
      } else {
        if (/underline/.test(value)) out.underline = true;
        if (/line-through/.test(value)) out.strikethrough = true;
      }
    } else if (key === 'font-size') {
      const pt = /^(\d+(?:\.\d+)?)\s*(?:pt)?$/.exec(value)?.[1];
      if (pt) out.size = Number(pt);
    } else if (key === 'font-family') {
      // Names keep their case.
      out.font = fontFamilyOf(decl.slice(i + 1).trim());
    } else if (key === 'color') {
      const c = cssColor(value);
      if (c) out.color = c;
    } else if (key === 'letter-spacing' || key === 'word-spacing') {
      const m = /^([+-]?\d+(?:\.\d+)?)\s*(pt|em)?$/.exec(value);
      if (m) {
        const n = Number(m[1]);
        const pts = round3(m[2] === 'em' ? n * baseSize : n);
        if (key === 'letter-spacing') out.charSpacing = pts;
        else out.wordSpacing = pts;
      }
    } else if (key === 'vertical-align') {
      if (value === 'sub') {
        script = 'sub';
        out.rise = round3(baseSize * SUB_RISE_RATIO);
      } else if (value === 'super') {
        script = 'super';
        out.rise = round3(baseSize * SUPER_RISE_RATIO);
      } else if (value === 'baseline') {
        out.rise = 0;
      } else if (/^-\s*0(?:\.0+)?\s*(?:pt|px|em|%)?$/.test(value)) {
        // Bluebeam Revu writes `vertical-align:-0.0pt` (without `font-size`) for subscript runs.
        script = 'sub';
        out.rise = round3(baseSize * SUB_RISE_RATIO);
      } else {
        const m = /^([+-]?\d+(?:\.\d+)?)\s*(pt|em|%)?$/.exec(value);
        if (m) {
          const n = Number(m[1]);
          const unit = m[2] ?? 'pt';
          out.rise = round3(unit === '%' ? (n / 100) * baseSize : unit === 'em' ? n * baseSize : n);
        }
      }
    }
  }
  if (script && out.size === undefined) out.size = round3(baseSize * SCRIPT_SIZE_RATIO);
  for (const k of Object.keys(out) as (keyof SpanStyle)[]) if (out[k] === undefined) delete out[k];
  return out;
}

/**
 * The text of a /RC (paragraphs joined by line breaks, no-break spaces as spaces) and the parts of
 * it styled apart from the body. Null when the markup is not well formed enough to trust.
 */
export function parseRichText(rc: string, baseSize = 12): { text: string; spans: TextSpan[] } | null {
  if (rc.length > 1_000_000) return null;
  let text = '';
  const spans: TextSpan[] = [];
  const stack: { tag: string; style: SpanStyle }[] = [];
  let inBody = false;
  let paragraphs = 0;
  let inParagraph = false;
  let paragraph: SpanStyle = {};
  const current = (): SpanStyle => Object.assign({}, paragraph, ...stack.map((s) => s.style)) as SpanStyle;
  const styleAttribute = (piece: string): SpanStyle => {
    const css = /style\s*=\s*"([^"]*)"|style\s*=\s*'([^']*)'/i.exec(piece);
    return cssSpanStyle(unescapeXml(css?.[1] ?? css?.[2] ?? ''), baseSize);
  };
  const newParagraph = () => {
    if (paragraphs > 0) text += '\n';
    paragraphs++;
  };
  for (const piece of rc.split(/(<[^>]*>)/)) {
    if (!piece) continue;
    if (piece[0] !== '<') {
      if (!inBody) continue;
      // Text outside any paragraph starts one.
      if (!inParagraph && piece.trim()) {
        newParagraph();
        inParagraph = true;
      }
      if (!inParagraph) continue;
      const t = unescapeXml(piece).replace(/ /g, ' ').replace(/[\r\n]+/g, ' ');
      const style = current();
      if (Object.keys(style).length) spans.push({ start: text.length, end: text.length + t.length, style });
      text += t;
      continue;
    }
    if (piece.startsWith('<?') || piece.startsWith('<!')) continue;
    const closing = piece.startsWith('</');
    const selfClosing = /\/\s*>$/.test(piece);
    const tag = /^<\/?\s*([\w:-]+)/.exec(piece)?.[1]?.toLowerCase();
    if (!tag) return null;
    if (tag === 'body') {
      inBody = !closing;
      continue;
    }
    if (!inBody) continue;
    if (tag === 'p') {
      paragraph = {};
      if (closing) inParagraph = false;
      else {
        newParagraph();
        inParagraph = !selfClosing;
        if (!selfClosing) paragraph = styleAttribute(piece);
      }
    } else if (tag === 'br') {
      text += '\n';
    } else if (closing) {
      const at = stack.map((s) => s.tag).lastIndexOf(tag);
      if (at >= 0) stack.splice(at);
    } else if (!selfClosing && ['span', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'sub', 'sup'].includes(tag)) {
      const own: SpanStyle =
        tag === 'span'
          ? styleAttribute(piece)
          : tag === 'sub'
            ? { size: round3(baseSize * SCRIPT_SIZE_RATIO), rise: round3(baseSize * SUB_RISE_RATIO), ...styleAttribute(piece) }
            : tag === 'sup'
              ? { size: round3(baseSize * SCRIPT_SIZE_RATIO), rise: round3(baseSize * SUPER_RISE_RATIO), ...styleAttribute(piece) }
              : tag === 'b' || tag === 'strong'
                ? { bold: true }
                : tag === 'i' || tag === 'em'
                  ? { italic: true }
                  : tag === 'u'
                    ? { underline: true }
                    : { strikethrough: true };
      stack.push({ tag, style: own });
    }
  }
  return { text, spans: normalizeSpans(spans, text.length) };
}

/**
 * The spans a /RC adds to a markup whose text is `text`: none when it says the same as the plain
 * markup or does not agree with the text (another program changed one but not the other). Styles
 * equal to the markup's own are left out.
 */
export function spansFromRichText(rc: string | null | undefined, text: string, base: BaseTextStyle): TextSpan[] {
  if (!rc || !text) return [];
  let parsed: ReturnType<typeof parseRichText>;
  try {
    parsed = parseRichText(rc, base.size ?? 12);
  } catch {
    return [];
  }
  if (!parsed || parsed.spans.length === 0) return [];
  const clean = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\n+$/, '').replace(/ /g, ' ');
  if (clean(parsed.text) !== clean(text)) return [];
  const own = parsed.spans.map((s) => {
    const style: SpanStyle = { ...s.style };
    for (const f of ['bold', 'italic', 'underline', 'strikethrough'] as const) if (style[f] !== undefined && style[f] === !!base[f]) delete style[f];
    if (style.color && style.color.toLowerCase() === base.color.toLowerCase()) delete style.color;
    // Sizes and fonts are only read against the markup's own.
    if (style.size !== undefined && (base.size === undefined || Math.abs(style.size - base.size) < 0.05)) delete style.size;
    if (style.font !== undefined && (base.font === undefined || style.font.toLowerCase() === base.font.toLowerCase())) delete style.font;
    if (style.rise !== undefined && Math.abs(style.rise) <= 1e-4) delete style.rise;
    if (style.charSpacing !== undefined && Math.abs(style.charSpacing) <= 1e-4) delete style.charSpacing;
    if (style.wordSpacing !== undefined && Math.abs(style.wordSpacing) <= 1e-4) delete style.wordSpacing;
    if (style.scaleX !== undefined && Math.abs(style.scaleX - 100) < 0.5) delete style.scaleX;
    return { ...s, style };
  });
  return normalizeSpans(own, text.length);
}

/** Parses CSS declarations on a `<p style="...">` for paragraph-level alignment, line height and indents. */
function cssParagraphStyle(css: string, baseSize: number): ParagraphStyle {
  const out: ParagraphStyle = {};
  let pSize = baseSize;
  let rawLineHeight: string | null = null;
  for (const decl of css.slice(0, 2000).split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const key = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim().toLowerCase();
    if (key === 'font-size') {
      const pt = /^(\d+(?:\.\d+)?)\s*(?:pt)?$/.exec(value)?.[1];
      if (pt && Number(pt) > 0) pSize = Number(pt);
    } else if (key === 'text-align') {
      if (value === 'left' || value === 'center' || value === 'right' || value === 'justify') out.textAlign = value as TextAlign;
    } else if (key === 'line-height') {
      rawLineHeight = value;
    } else if (key === 'margin-left' || key === 'padding-left') {
      const m = /^(\d+(?:\.\d+)?)\s*(pt|em)?$/.exec(value);
      if (m) {
        const pts = round3(m[2] === 'em' ? Number(m[1]) * pSize : Number(m[1]));
        if (pts > 0.05 && pts <= 500) out.indent = round3((out.indent ?? 0) + pts);
      }
    } else if (key === 'text-indent') {
      const m = /^([+-]?\d+(?:\.\d+)?)\s*(pt|em)?$/.exec(value);
      if (m) {
        const pts = round3(m[2] === 'em' ? Number(m[1]) * pSize : Number(m[1]));
        if (Math.abs(pts) > 0.05 && Math.abs(pts) <= 500) out.firstIndent = pts;
      }
    }
  }
  if (rawLineHeight) {
    const pt = /^(\d+(?:\.\d+)?)\s*pt$/.exec(rawLineHeight)?.[1];
    const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(rawLineHeight)?.[1];
    const mult = /^(\d+(?:\.\d+)?)$/.exec(rawLineHeight)?.[1];
    const lh = pt ? Number(pt) / pSize : pct ? Number(pct) / 100 : mult ? Number(mult) : NaN;
    if (Number.isFinite(lh) && lh >= 0.5 && lh <= 5) out.lineHeight = round3(lh);
  }
  return out;
}

/**
 * Per-paragraph layout overrides from a FreeText's `/RC` (`<p style="...">`), indexed to match
 * `text.split('\n')`. Returns `undefined` when every paragraph matches the markup's own style or
 * the paragraph count does not agree with `text`.
 */
export function paragraphStylesFromRichText(
  rc: string | null | undefined,
  text: string,
  base: { textAlign?: TextAlign; lineHeight?: number; fontSize?: number },
): (ParagraphStyle | null)[] | undefined {
  if (!rc || !text || rc.length > 1_000_000) return undefined;
  const baseSize = base.fontSize ?? 12;
  const baseAlign: TextAlign = base.textAlign ?? 'left';
  const baseLh = base.lineHeight;
  const paras: (ParagraphStyle | null)[] = [];
  let inBody = false;
  let inParagraph = false;
  for (const piece of rc.split(/(<[^>]*>)/)) {
    if (!piece) continue;
    if (piece[0] !== '<') {
      if (!inBody) continue;
      if (!inParagraph && piece.trim()) {
        paras.push(null);
        inParagraph = true;
      }
      continue;
    }
    if (piece.startsWith('<?') || piece.startsWith('<!')) continue;
    const closing = piece.startsWith('</');
    const selfClosing = /\/\s*>$/.test(piece);
    const tag = /^<\/?\s*([\w:-]+)/.exec(piece)?.[1]?.toLowerCase();
    if (!tag) return undefined;
    if (tag === 'body') {
      inBody = !closing;
      continue;
    }
    if (!inBody) continue;
    if (tag === 'p') {
      if (closing) {
        inParagraph = false;
      } else {
        const css = /style\s*=\s*"([^"]*)"|style\s*=\s*'([^']*)'/i.exec(piece);
        const st = css ? cssParagraphStyle(unescapeXml(css[1] ?? css[2] ?? ''), baseSize) : {};
        if (st.textAlign === baseAlign) delete st.textAlign;
        if (st.lineHeight !== undefined && baseLh !== undefined && Math.abs(st.lineHeight - baseLh) < 0.02) delete st.lineHeight;
        paras.push(Object.keys(st).length ? st : null);
        inParagraph = !selfClosing;
      }
    } else if (tag === 'br') {
      paras.push(null);
    }
  }
  const textParas = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
  if (paras.length !== textParas.length || !paras.some(Boolean)) return undefined;
  return paras;
}

/** One text run read from a FreeText annotation's `/AP /N` stream. */
export interface ApTextRun {
  text: string;
  size: number;
  rise: number;
  charSpacing?: number;
  wordSpacing?: number;
  scaleX?: number;
}

/** Parsed `/ToUnicode` CMap: maps glyph code integers (by byte length) to Unicode strings. */
export interface ToUnicodeMap {
  /** Byte lengths of codes in this map (e.g. `[2]` for CID, `[1]` for single-byte, or `[2, 1]`). */
  codeLengths: number[];
  /** `key = (byteLen << 24) | code` -> decoded Unicode string. */
  map: Map<number, string>;
}

function hexToUtf16(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length < 2) return '';
  // Single byte (2 hex digits) -> Latin-1 code unit; 4+ hex digits -> UTF-16BE code units.
  if (clean.length === 2) return String.fromCharCode(parseInt(clean, 16));
  let out = '';
  for (let i = 0; i + 4 <= clean.length; i += 4) out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
  return out;
}

/** Parses a PDF `/ToUnicode` CMap stream (`beginbfchar`/`beginbfrange`) into a lookup table. */
export function parseToUnicodeCMap(cmap: string): ToUnicodeMap | null {
  const map = new Map<number, string>();
  const lengths = new Set<number>();
  const put = (codeHex: string, unicode: string) => {
    const clean = codeHex.replace(/\s+/g, '');
    const byteLen = Math.ceil(clean.length / 2);
    if (byteLen < 1 || byteLen > 2 || !unicode) return;
    const code = parseInt(clean, 16);
    if (!Number.isFinite(code)) return;
    lengths.add(byteLen);
    map.set((byteLen << 24) | code, unicode);
  };

  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1]!.matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g)) {
      put(pair[1]!, hexToUtf16(pair[2]!));
    }
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const entry of block[1]!.matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>\s*(?:<([0-9a-fA-F\s]+)>|\[([\s\S]*?)\])/g)) {
      const startHex = entry[1]!.replace(/\s+/g, '');
      const endHex = entry[2]!.replace(/\s+/g, '');
      const byteLen = Math.ceil(startHex.length / 2);
      const start = parseInt(startHex, 16);
      const end = parseInt(endHex, 16);
      if (byteLen < 1 || byteLen > 2 || !Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 4096) continue;
      if (entry[3] !== undefined) {
        const baseHex = entry[3].replace(/\s+/g, '');
        const baseCode = parseInt(baseHex.slice(-4), 16);
        const prefix = baseHex.length > 4 ? hexToUtf16(baseHex.slice(0, -4)) : '';
        lengths.add(byteLen);
        for (let c = start; c <= end; c++) {
          map.set((byteLen << 24) | c, prefix + String.fromCharCode(baseCode + (c - start)));
        }
      } else if (entry[4] !== undefined) {
        const targets = [...entry[4].matchAll(/<([0-9a-fA-F\s]+)>/g)].map((m) => hexToUtf16(m[1]!));
        lengths.add(byteLen);
        for (let i = 0; i < targets.length && start + i <= end; i++) {
          if (targets[i]) map.set((byteLen << 24) | (start + i), targets[i]!);
        }
      }
    }
  }
  if (!map.size) return null;
  return { codeLengths: [...lengths].sort((a, b) => b - a), map };
}

const PDF_TOKEN = /\((?:\\[\s\S]|[^\\()]|\((?:\\[\s\S]|[^\\()])*\))*\)|<<|>>|<[0-9a-fA-F\s]*>|\[|\]|%[^\r\n]*|\/[^\s()<>[\]{}/%]*|[^\s()<>[\]{}/%]+/g;
const PDF_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

function decodePdfBytes(token: string): number[] {
  if (token.startsWith('<')) {
    const hex = token.slice(1, -1).replace(/\s/g, '');
    const padded = hex.length % 2 ? `${hex}0` : hex;
    const out: number[] = [];
    for (let i = 0; i < padded.length; i += 2) out.push(parseInt(padded.slice(i, i + 2), 16));
    return out;
  }
  const str = token.slice(1, -1).replace(/\\([0-7]{1,3}|\r\n|[\s\S])/g, (_, e: string) => {
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return e === '\r\n' || e === '\r' || e === '\n' ? '' : (PDF_ESCAPES[e] ?? e);
  });
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) out.push(str.charCodeAt(i) & 0xff);
  return out;
}

function decodePdfString(token: string, cmap?: ToUnicodeMap): string {
  const bytes = decodePdfBytes(token);
  if (!cmap) return String.fromCharCode(...bytes);
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    let hit: string | undefined;
    let used = 1;
    for (const len of cmap.codeLengths) {
      if (i + len > bytes.length) continue;
      const code = len === 2 ? (bytes[i]! << 8) | bytes[i + 1]! : bytes[i]!;
      const mapped = cmap.map.get((len << 24) | code);
      if (mapped !== undefined) {
        hit = mapped;
        used = len;
        break;
      }
    }
    out += hit ?? String.fromCharCode(bytes[i]!);
    i += used;
  }
  return out;
}

/**
 * Extracts text runs with their font size (`Tf`), baseline rise (`Ts`), character/word spacing
 * (`Tc`/`Tw`) and horizontal scaling (`Tz`) from a FreeText `/AP /N` stream. Returns null when
 * the stream has no per-run variation or delegates via `Do`.
 */
export function readFreeTextRuns(content: string, scale = 1, fontMaps?: ReadonlyMap<string, ToUnicodeMap>): ApTextRun[] | null {
  const runs: ApTextRun[] = [];
  let ctmScale = scale;
  let tmScale = 1;
  let fontName = '';
  let fontSize = 0;
  let textRise = 0;
  let charSpacing = 0;
  let wordSpacing = 0;
  let scaleX = 100;
  const saved: { ctmScale: number; fontName: string; fontSize: number; textRise: number; charSpacing: number; wordSpacing: number; scaleX: number }[] = [];
  let args: string[] = [];

  const push = (text: string) => {
    if (!text || !(fontSize > 0)) return;
    const effScale = tmScale * ctmScale;
    const size = round3(fontSize * effScale);
    const rise = round3(textRise * effScale);
    const cs = round3(charSpacing * effScale);
    const ws = round3(wordSpacing * effScale);
    const sx = round3(scaleX);
    const prev = runs[runs.length - 1];
    if (
      prev &&
      Math.abs(prev.size - size) < 1e-3 &&
      Math.abs(prev.rise - rise) < 1e-3 &&
      Math.abs((prev.charSpacing ?? 0) - cs) < 1e-3 &&
      Math.abs((prev.wordSpacing ?? 0) - ws) < 1e-3 &&
      Math.abs((prev.scaleX ?? 100) - sx) < 0.1
    ) {
      prev.text += text;
    } else {
      runs.push({
        text,
        size,
        rise,
        ...(Math.abs(cs) > 1e-3 ? { charSpacing: cs } : {}),
        ...(Math.abs(ws) > 1e-3 ? { wordSpacing: ws } : {}),
        ...(Math.abs(sx - 100) >= 0.5 ? { scaleX: sx } : {}),
      });
    }
  };

  for (const token of content.match(PDF_TOKEN) ?? []) {
    if (/^[(<[\]/+\-.\d]/.test(token)) {
      args.push(token);
      continue;
    }
    if (token.startsWith('%')) continue;
    switch (token) {
      case 'q':
        saved.push({ ctmScale, fontName, fontSize, textRise, charSpacing, wordSpacing, scaleX });
        break;
      case 'Q': {
        const s = saved.pop();
        if (s) {
          ctmScale = s.ctmScale;
          fontName = s.fontName;
          fontSize = s.fontSize;
          textRise = s.textRise;
          charSpacing = s.charSpacing;
          wordSpacing = s.wordSpacing;
          scaleX = s.scaleX;
        }
        break;
      }
      case 'cm': {
        if (args.length >= 6) {
          const [, , c, d] = args.slice(-6).map(Number);
          const s = Math.hypot(c!, d!);
          if (Number.isFinite(s) && s > 0) ctmScale *= s;
        }
        break;
      }
      case 'BT':
        tmScale = 1;
        break;
      case 'Tm': {
        if (args.length >= 6) {
          const [, , c, d] = args.slice(-6).map(Number);
          const s = Math.hypot(c!, d!);
          if (Number.isFinite(s) && s > 0) tmScale = s;
        }
        break;
      }
      case 'Tf': {
        const name = args[args.length - 2];
        const s = Number(args[args.length - 1]);
        if (name?.startsWith('/')) fontName = name.slice(1);
        if (Number.isFinite(s) && s > 0) fontSize = s;
        break;
      }
      case 'Ts': {
        const r = Number(args[args.length - 1]);
        if (Number.isFinite(r)) textRise = r;
        break;
      }
      case 'Tc': {
        const c = Number(args[args.length - 1]);
        if (Number.isFinite(c)) charSpacing = c;
        break;
      }
      case 'Tw': {
        const w = Number(args[args.length - 1]);
        if (Number.isFinite(w)) wordSpacing = w;
        break;
      }
      case 'Tz': {
        const z = Number(args[args.length - 1]);
        if (Number.isFinite(z) && z >= 10 && z <= 500) scaleX = z;
        break;
      }
      case 'Tj':
      case "'":
      case '"': {
        if (token === '"' && args.length >= 3) {
          const w = Number(args[args.length - 3]);
          const c = Number(args[args.length - 2]);
          if (Number.isFinite(w)) wordSpacing = w;
          if (Number.isFinite(c)) charSpacing = c;
        }
        const strToken = args[args.length - 1];
        if (strToken && (strToken.startsWith('(') || strToken.startsWith('<'))) push(decodePdfString(strToken, fontMaps?.get(fontName)));
        break;
      }
      case 'TJ': {
        const open = args.lastIndexOf('[');
        if (open >= 0) {
          const cmap = fontMaps?.get(fontName);
          let combined = '';
          for (const t of args.slice(open + 1)) {
            if (t.startsWith('(') || t.startsWith('<')) combined += decodePdfString(t, cmap);
          }
          push(combined);
        }
        break;
      }
      case 'Do':
        return null;
    }
    args = [];
  }

  if (!runs.length) return null;
  const hasRise = runs.some((r) => Math.abs(r.rise) > 0.05);
  const hasSpacingOrScale = runs.some((r) => Math.abs(r.charSpacing ?? 0) > 0.01 || Math.abs(r.wordSpacing ?? 0) > 0.01 || Math.abs((r.scaleX ?? 100) - 100) >= 0.5);
  const sizes = runs.map((r) => r.size);
  const hasMixedSize = Math.max(...sizes) - Math.min(...sizes) > 0.05;
  return hasRise || hasSpacingOrScale || hasMixedSize ? runs : null;
}

/**
 * Refines `/RC` spans with exact per-run `size`, `rise`, `charSpacing`, `wordSpacing` and `scaleX`
 * from `/AP /N` when the appearance text matches `text` character-for-character (ignoring line-wrap
 * whitespace). Keeps `spans` unchanged if the appearance text disagrees.
 */
export function mergeApTextRuns(spans: TextSpan[], apRuns: readonly ApTextRun[], text: string, base: BaseTextStyle): TextSpan[] {
  if (!apRuns.length || !text) return spans;
  type CharRun = { size: number; rise: number; charSpacing: number; wordSpacing: number; scaleX: number };
  const apChars: { ch: string; run: CharRun }[] = [];
  for (const r of apRuns) {
    const run: CharRun = { size: r.size, rise: r.rise, charSpacing: r.charSpacing ?? 0, wordSpacing: r.wordSpacing ?? 0, scaleX: r.scaleX ?? 100 };
    for (const ch of r.text) apChars.push({ ch, run });
  }
  const matched: (CharRun | undefined)[] = new Array(text.length);
  let ai = 0;
  for (let ti = 0; ti < text.length; ti++) {
    const ch = text[ti]!;
    if (/\s/.test(ch)) {
      if (ai < apChars.length && /\s/.test(apChars[ai]!.ch)) {
        matched[ti] = apChars[ai]!.run;
        ai++;
      }
      continue;
    }
    while (ai < apChars.length && /\s/.test(apChars[ai]!.ch)) ai++;
    if (ai >= apChars.length || apChars[ai]!.ch !== ch) return spans;
    matched[ti] = apChars[ai]!.run;
    ai++;
  }
  while (ai < apChars.length && /\s/.test(apChars[ai]!.ch)) ai++;
  if (ai < apChars.length) return spans;

  const sameRun = (a: CharRun, b: CharRun) =>
    Math.abs(a.size - b.size) < 0.05 &&
    Math.abs(a.rise - b.rise) < 0.05 &&
    Math.abs(a.charSpacing - b.charSpacing) < 0.01 &&
    Math.abs(a.wordSpacing - b.wordSpacing) < 0.01 &&
    Math.abs(a.scaleX - b.scaleX) < 0.5;

  // Fill whitespace inside a uniform run (e.g. wrapped line break) so it doesn't split the span.
  for (let i = 1; i < matched.length - 1; i++) {
    if (!matched[i] && matched[i - 1] && matched[i + 1] && sameRun(matched[i - 1]!, matched[i + 1]!)) {
      matched[i] = matched[i - 1];
    }
  }

  const apHasRise = apRuns.some((r) => Math.abs(r.rise) >= 0.05);
  const per: (SpanStyle | undefined)[] = new Array(text.length);
  for (const sp of normalizeSpans(spans, text.length)) {
    for (let i = sp.start; i < sp.end; i++) per[i] = { ...sp.style };
  }
  for (let i = 0; i < text.length; i++) {
    const m = matched[i];
    if (!m) continue;
    const style: SpanStyle = { ...per[i] };
    if (base.size !== undefined && Math.abs(m.size - base.size) >= 0.05) style.size = m.size;
    else delete style.size;
    if (apHasRise) {
      if (Math.abs(m.rise) >= 0.05) style.rise = m.rise;
      else delete style.rise;
    }
    if (Math.abs(m.charSpacing) >= 0.01) style.charSpacing = m.charSpacing;
    if (Math.abs(m.wordSpacing) >= 0.01) style.wordSpacing = m.wordSpacing;
    if (Math.abs(m.scaleX - 100) >= 0.5) style.scaleX = m.scaleX;
    per[i] = Object.keys(style).length ? style : undefined;
  }
  const merged: TextSpan[] = [];
  for (let i = 0; i < per.length; i++) {
    if (per[i]) merged.push({ start: i, end: i + 1, style: per[i]! });
  }
  return normalizeSpans(merged, text.length);
}
