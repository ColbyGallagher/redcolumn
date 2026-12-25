/**
 * A small XML reader for XFA packets, and XFA measurements. The packets come from files that may be
 * hostile, so the reader makes one pass (no backtracking over the source), refuses input past the
 * limits below, and never expands a DTD's entities.
 */

export interface XNode {
  name: string;
  attrs: Record<string, string>;
  children: XNode[];
  text: string;
  /** Text and elements in document order (for rich text, where the order of runs matters). */
  content?: (string | XNode)[];
}

/** The longest XML (characters) that is read. */
export const XML_MAX_LENGTH = 20_000_000;
/** The most elements and text runs, together, in one document. */
export const XML_MAX_NODES = 500_000;
/** The most attributes, over the whole document. */
export const XML_MAX_ATTRS = 500_000;
/** How deeply elements may nest: the form code walks the tree recursively, so this keeps it off the stack limit. */
export const XML_MAX_DEPTH = 200;
/** The longest element or attribute name. */
export const XML_MAX_NAME = 1_000;

/** XML past one of the limits above. */
export class XmlError extends Error {}

const unxml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k[0] === '#') {
      // A number past the last character (&#x110000;) is the replacement character, as XML readers show it.
      const cp = k[1] === 'x' ? parseInt(k.slice(2), 16) : Number(k.slice(1));
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : '�';
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[k]!;
  });

const NAME_AT = /[\w:.-]+/y;
const SPACE_AT = /\s*/y;

interface Tag {
  /** Just past the '>' of a tag, or (when this is no tag) where reading it failed. */
  end: number;
  tag?: { name: string; attrs: [string, string][]; closing: boolean; empty: boolean };
}

const local = (name: string) => name.slice(name.lastIndexOf(':') + 1);

/** Elements (namespace prefixes dropped), attributes and text. Throws XmlError past a limit. */
export function parseXml(xml: string): XNode {
  if (xml.length > XML_MAX_LENGTH) throw new XmlError('The XML is too long.');
  const root: XNode = { name: '#root', attrs: {}, children: [], text: '', content: [] };
  const stack = [root];
  let nodes = 0;
  let attributes = 0;
  const count = () => {
    if (++nodes > XML_MAX_NODES) throw new XmlError('The XML has too many elements.');
  };
  const addText = (t: string) => {
    if (!t) return;
    count();
    const top = stack.at(-1)!;
    top.text += t;
    top.content!.push(t);
  };

  // A terminator (or quote) not found once is not there further on either: remember it, so that
  // many unclosed openings do not each search to the end of the document.
  const gone = new Set<string>();
  const find = (s: string, from: number) => {
    if (gone.has(s)) return -1;
    const i = xml.indexOf(s, from);
    if (i < 0) gone.add(s);
    return i;
  };
  const skipSpace = (i: number) => {
    SPACE_AT.lastIndex = i;
    SPACE_AT.test(xml);
    return SPACE_AT.lastIndex;
  };
  const name = (i: number): string => {
    NAME_AT.lastIndex = i;
    const m = NAME_AT.exec(xml)?.[0] ?? '';
    if (m.length > XML_MAX_NAME) throw new XmlError('A name in the XML is too long.');
    return m;
  };

  const readTag = (lt: number): Tag => {
    const closing = xml[lt + 1] === '/';
    let i = lt + (closing ? 2 : 1);
    const tagName = name(i);
    if (!tagName) return { end: i };
    i += tagName.length;
    const attrs: [string, string][] = [];
    for (;;) {
      const at = skipSpace(i);
      const attr = at > i ? name(at) : '';
      if (!attr) {
        const empty = xml[at] === '/';
        const gt = at + (empty ? 1 : 0);
        return xml[gt] === '>' ? { end: gt + 1, tag: { name: tagName, attrs, closing, empty } } : { end: gt };
      }
      const eq = skipSpace(at + attr.length);
      if (xml[eq] !== '=') return { end: eq };
      const open = skipSpace(eq + 1);
      const quote = xml[open];
      if (quote !== '"' && quote !== "'") return { end: open };
      const close = find(quote, open + 1);
      if (close < 0) return { end: open };
      if (attributes + attrs.length >= XML_MAX_ATTRS) throw new XmlError('The XML has too many attributes.');
      attrs.push([attr, xml.slice(open + 1, close)]);
      i = close + 1;
    }
  };

  let textStart = 0;
  let from = 0;
  for (;;) {
    const lt = xml.indexOf('<', from);
    if (lt < 0) break;
    const flush = () => addText(unxml(xml.slice(textStart, lt)));
    const skip = (opening: string, closer: string): boolean => {
      if (!xml.startsWith(opening, lt)) return false;
      const end = find(closer, lt + opening.length);
      if (end < 0) return false;
      flush();
      if (opening === '<![CDATA[') addText(xml.slice(lt + opening.length, end));
      textStart = from = end + closer.length;
      return true;
    };
    if (skip('<![CDATA[', ']]>') || skip('<!--', '-->') || skip('<?', '?>') || skip('<!DOCTYPE', '>')) continue;

    const { end, tag } = readTag(lt);
    if (!tag) {
      // Not a tag: drop the '<' and read the rest as text. Reading resumes where the tag failed,
      // so no stretch of the source is read as a tag twice.
      flush();
      textStart = lt + 1;
      from = end;
      continue;
    }
    flush();
    textStart = from = end;
    if (tag.closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    count();
    attributes += tag.attrs.length;
    const attrs: Record<string, string> = {};
    for (const [k, v] of tag.attrs) {
      // A namespace declaration is no attribute: xmlns:name="..." must not stand in for name.
      if (k !== 'xmlns' && !k.startsWith('xmlns:')) attrs[local(k)] = unxml(v);
    }
    const node: XNode = { name: local(tag.name), attrs, children: [], text: '', content: [] };
    const top = stack.at(-1)!;
    top.children.push(node);
    top.content!.push(node);
    if (!tag.empty) {
      if (stack.length > XML_MAX_DEPTH) throw new XmlError('The XML is nested too deeply.');
      stack.push(node);
    }
  }
  addText(unxml(xml.slice(textStart)));
  return root;
}

/** A measurement ("1in", "25.4mm", "72pt", "2cm", "10" points) in points. */
export function xfaLength(v: string | undefined, fallback = 0): number {
  if (!v) return fallback;
  // Trimmed and bounded first: the pattern then has only one place for spaces to go.
  const s = v.trim();
  if (s.length > 64) return fallback;
  const m = /^(-?[\d.]+)\s*(in|mm|cm|pt|px|mp)?$/.exec(s);
  const n = m ? Number(m[1]) : NaN;
  if (!Number.isFinite(n)) return fallback;
  switch (m![2]) {
    case 'in':
      return n * 72;
    case 'mm':
      return (n * 72) / 25.4;
    case 'cm':
      return (n * 72) / 2.54;
    case 'mp':
      return n / 1000;
    default:
      return n;
  }
}
