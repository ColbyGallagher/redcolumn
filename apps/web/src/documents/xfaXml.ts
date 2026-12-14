/** A small XML reader for XFA packets, and XFA measurements. */

export interface XNode {
  name: string;
  attrs: Record<string, string>;
  children: XNode[];
  text: string;
  /** Text and elements in document order (for rich text, where the order of runs matters). */
  content?: (string | XNode)[];
}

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

/** Elements (namespace prefixes dropped), attributes and text. */
export function parseXml(xml: string): XNode {
  const root: XNode = { name: '#root', attrs: {}, children: [], text: '', content: [] };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  for (const m of xml.matchAll(re)) {
    const top = stack.at(-1)!;
    if (m[1] !== undefined || m[6] !== undefined) {
      const t = m[1] ?? unxml(m[6]!);
      top.text += t;
      top.content!.push(t);
    } else if (m[3]) {
      if (m[2]) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const attrs: Record<string, string> = {};
      for (const a of (m[4] ?? '').matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]!.replace(/^.*:/, '')] = unxml(a[2] ?? a[3] ?? '');
      const node: XNode = { name: m[3].replace(/^.*:/, ''), attrs, children: [], text: '', content: [] };
      top.children.push(node);
      top.content!.push(node);
      if (!m[5]) stack.push(node);
    }
  }
  return root;
}

/** A measurement ("1in", "25.4mm", "72pt", "2cm", "10" points) in points. */
export function xfaLength(v: string | undefined, fallback = 0): number {
  if (!v) return fallback;
  const m = /^\s*(-?[\d.]+)\s*(in|mm|cm|pt|px|mp)?\s*$/.exec(v);
  if (!m) return fallback;
  const n = Number(m[1]);
  switch (m[2]) {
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
