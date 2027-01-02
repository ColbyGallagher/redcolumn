import { arcPoints } from './arc';
import { applyMatrix, type Matrix } from './export';
import { importAnnotations, type ImportableAnnotation } from './import';
import { flatten, markupShape } from './geometry';
import { boundsOf, isTextType, markupBounds, rotatePoint, rotationCentre, threadReplies, type Markup, type Point } from './model';
import { markupLines } from './textSelect';
import { sanitizePhotos } from './photos';
import { attachReplies, mergeAttached } from './replyAttach';
import { lineEnds, type LineEnding } from './style';
import { parseXml as parseXmlElement, type XmlElement } from './xml';

/**
 * Markups as XFDF, the XML form of PDF annotations that Acrobat, Revu and other PDF tools import
 * and export. Each annotation carries the standard attributes (so other tools read it) and, in
 * `nb-data`, the markup's full data, so this app gets it back exactly.
 */

const XFDF_ENDINGS: Record<LineEnding, string> = {
  none: 'None',
  openArrow: 'OpenArrow',
  closedArrow: 'ClosedArrow',
  filledArrow: 'ClosedArrow',
  reverseOpenArrow: 'ROpenArrow',
  reverseClosedArrow: 'RClosedArrow',
  filledReverseArrow: 'RClosedArrow',
  circle: 'Circle',
  filledCircle: 'Circle',
  square: 'Square',
  filledSquare: 'Square',
  diamond: 'Diamond',
  filledDiamond: 'Diamond',
  tick: 'Butt',
  slash: 'Slash',
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();
const isoDate = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
};

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function unbase64(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** The XFDF element and its type-specific attributes and children for a markup. */
function element(m: Markup, user: (p: Point) => Point): { tag: string; attrs: Record<string, string>; children: string[] } {
  const pts = (list: readonly Point[]) => list.map((p) => user(p).map(fmt).join(',')).join(';');
  const [start, end] = lineEnds(m);
  const ends = { head: XFDF_ENDINGS[start], tail: XFDF_ENDINGS[end] };
  switch (m.type) {
    case 'line':
    case 'arrow':
    case 'length':
    case 'dimension':
      return {
        tag: 'line',
        attrs: { start: pts([m.points[0]!]), end: pts([m.points[m.points.length - 1]!]), ...ends, ...(m.type === 'length' ? { IT: 'LineDimension' } : {}) },
        children: [],
      };
    case 'polyline':
    case 'polylength':
    case 'angle':
    case 'arc':
    case 'arcLength':
    case 'connector':
      return {
        tag: 'polyline',
        attrs: { ...ends, ...(m.type === 'polylength' || m.type === 'arcLength' ? { IT: 'PolyLineDimension' } : {}) },
        children: [`<vertices>${pts(m.type === 'arc' || m.type === 'arcLength' ? arcPoints(m.points, 24) : m.points)}</vertices>`],
      };
    case 'polygon':
    case 'area':
    case 'perimeter':
    case 'volume':
    case 'space':
      return { tag: 'polygon', attrs: m.type === 'area' || m.type === 'volume' ? { IT: 'PolygonDimension' } : {}, children: [`<vertices>${pts(m.points)}</vertices>`] };
    case 'flowShape': {
      // The shape's outline; its text goes in contents, as for other markups.
      const outline = flatten(markupShape(m)[0]?.path ?? [])[0] ?? m.points;
      const turned = m.rotation ? outline.map((p) => rotatePoint(p, rotationCentre(m), m.rotation!)) : outline;
      return { tag: 'polygon', attrs: {}, children: [`<vertices>${pts(turned)}</vertices>`] };
    }
    case 'cloud': {
      const b = boundsOf(m.points);
      return {
        tag: 'polygon',
        attrs: m.style.noCloud ? { IT: 'PolygonCloud' } : { style: 'cloudy', intensity: '1', IT: 'PolygonCloud' },
        children: [`<vertices>${pts([[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]])}</vertices>`],
      };
    }
    case 'rect':
    case 'redaction':
      return { tag: m.type === 'redaction' ? 'redact' : 'square', attrs: {}, children: [] };
    case 'ellipse':
    case 'diameter':
    case 'radius':
      return { tag: 'circle', attrs: {}, children: [] };
    case 'pen':
    case 'highlighter':
    case 'count':
      return { tag: 'ink', attrs: {}, children: [`<inklist><gesture>${pts(m.points)}</gesture></inklist>`] };
    case 'textHighlight':
    case 'underline':
    case 'strikeout':
    case 'squiggly':
    case 'replaceText': {
      const coords = markupLines(m.points).flatMap((r) => [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]].map((p) => user(p as Point).map(fmt).join(','))).join(',');
      const tag = { textHighlight: 'highlight', underline: 'underline', strikeout: 'strikeout', squiggly: 'squiggly', replaceText: 'strikeout' }[m.type];
      return { tag, attrs: { coords, ...(m.type === 'replaceText' ? { IT: 'StrikeOutTextEdit' } : {}) }, children: [] };
    }
    case 'text':
    case 'typewriter':
    case 'callout':
    case 'legend':
    case 'elevation':
    case 'manual':
      return {
        tag: 'freetext',
        attrs: m.type === 'typewriter' ? { IT: 'FreeTextTypeWriter' } : m.type === 'callout' ? { IT: 'FreeTextCallout' } : {},
        children: [`<defaultappearance>/Helv ${m.style.fontSize ?? 12} Tf</defaultappearance>`],
      };
    case 'note':
    case 'flag':
      return { tag: 'text', attrs: { icon: m.type === 'flag' ? 'Flag' : 'Comment' }, children: [] };
    case 'attachment':
      return { tag: 'fileattachment', attrs: { icon: 'Paperclip', ...(m.attachment ? { file: m.attachment.name } : {}) }, children: [] };
    case 'hyperlink':
      return { tag: 'link', attrs: {}, children: [] };
    default:
      // Stamps, images and signatures: a stamp annotation (their picture stays with this app's data).
      return { tag: 'stamp', attrs: { icon: m.type === 'signature' ? 'Signature' : 'Draft' }, children: [] };
  }
}

/**
 * The markups as an XFDF document. `matrixFor` maps each page's space to PDF user space (as
 * `pageMatrix` does); `fileName` names the PDF they belong to.
 */
export function markupsToXfdf(markups: readonly Markup[], matrixFor: (pageIndex: number) => Matrix, fileName = ''): string {
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">', '<annots>'];
  for (const m of [...markups].sort((a, b) => a.pageIndex - b.pageIndex || a.createdAt - b.createdAt)) {
    const matrix = matrixFor(m.pageIndex);
    const user = (p: Point) => applyMatrix(matrix, p);
    const b = markupBounds(m);
    const corners = [user([b.x, b.y]), user([b.x + b.w, b.y + b.h])];
    const rect = [Math.min(corners[0]![0], corners[1]![0]), Math.min(corners[0]![1], corners[1]![1]), Math.max(corners[0]![0], corners[1]![0]), Math.max(corners[0]![1], corners[1]![1])];
    const { tag, attrs, children } = element(m, user);
    const text = isTextType(m.type) || m.type === 'dimension' || m.type === 'replaceText' || m.type === 'connector' ? m.text : m.comment;
    const all: Record<string, string> = {
      page: String(m.pageIndex),
      rect: rect.map(fmt).join(','),
      color: m.style.stroke,
      ...(m.style.fill ? { 'interior-color': m.style.fill } : {}),
      width: fmt(m.style.width),
      opacity: fmt(m.style.opacity),
      name: m.id,
      title: m.author,
      ...(m.subject ? { subject: m.subject } : {}),
      creationdate: isoDate(m.createdAt),
      date: isoDate(m.modifiedAt),
      flags: [m.hidden ? 'hidden' : 'print', ...(m.locked ? ['locked'] : [])].join(','),
      ...attrs,
      // The full markup (without an attachment's bytes, which XFDF does not carry here).
      'nb-data': base64(JSON.stringify(m.attachment ? { ...m, attachment: { ...m.attachment, data: '' } } : m)),
    };
    const attrText = Object.entries(all)
      .map(([k, v]) => `${k}="${esc(v)}"`)
      .join(' ');
    const popup = m.popup ? [`<popup page="${m.pageIndex}" flags="print,nozoom,norotate" open="${m.popup.open ? 'yes' : 'no'}" rect="${userBox(user, m.popup.rect).map(fmt).join(',')}"/>`] : [];
    const body = [...children, ...(text ? [`<contents>${esc(text)}</contents>`] : []), ...popup];
    out.push(`<${tag} ${attrText}>${body.join('')}</${tag}>`);
    for (const { reply: r } of threadReplies(m.replies ?? [])) {
      out.push(`<text page="${m.pageIndex}" rect="${rect.map(fmt).join(',')}" name="${esc(r.id)}" title="${esc(r.author)}" date="${isoDate(r.createdAt)}" inreplyto="${esc(r.parentId ?? m.id)}" replyType="reply" flags="print,nozoom,norotate"><contents>${esc(r.text)}</contents></text>`);
    }
  }
  out.push('</annots>', fileName ? `<f href="${esc(fileName)}"/>` : '', '</xfdf>');
  return out.filter(Boolean).join('\n');
}

/** A page-space box as [left, bottom, right, top] in user space. */
function userBox(user: (p: Point) => Point, r: { x: number; y: number; w: number; h: number }): number[] {
  const a = user([r.x, r.y]);
  const b = user([r.x + r.w, r.y + r.h]);
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
}

/** A markup's `<popup>` (a direct child): its box in page space and whether it is open. */
function popupOf(a: XmlNode, inv: Matrix | null): Markup['popup'] {
  const p = a.children.find((c) => c.name === 'popup');
  const n = (p?.attrs.rect ?? '').split(/[,\s]+/).filter(Boolean).map(Number);
  if (!p || !inv || n.length !== 4 || n.some((v) => !Number.isFinite(v))) return undefined;
  const c = [applyMatrix(inv, [n[0]!, n[1]!]), applyMatrix(inv, [n[2]!, n[3]!])];
  const x = Math.min(c[0]![0], c[1]![0]);
  const y = Math.min(c[0]![1], c[1]![1]);
  return { rect: { x, y, w: Math.max(c[0]![0], c[1]![0]) - x, h: Math.max(c[0]![1], c[1]![1]) - y }, open: p.attrs.open === 'yes' || p.attrs.open === 'true' };
}

/** A parsed XML element: its name, attributes, text and children. */
interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  text: string;
  children: XmlNode[];
}

/** The deepest nesting we read. Real XFDF is under ten levels; this keeps the walk below from overflowing the stack. */
const MAX_DEPTH = 256;

/**
 * Reads XFDF with the shared bounded XML reader (one linear scan, no regular expressions) and maps it to
 * the shape this file uses: tag names without a namespace prefix, lowercased; attribute names lowercased.
 * Text and CDATA are already joined and unescaped. The nodes hang under a `#root` node.
 */
function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#root', attrs: {}, text: '', children: [] };
  const todo: { from: XmlElement; into: XmlNode; depth: number }[] = [{ from: parseXmlElement(xml), into: root, depth: 1 }];
  while (todo.length) {
    const { from, into, depth } = todo.pop()!;
    if (depth > MAX_DEPTH) throw new Error('This XFDF file is nested too deeply.');
    const attrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(from.attrs)) attrs[k.toLowerCase()] = v;
    const node: XmlNode = { name: from.tagName.replace(/^.*:/, '').toLowerCase(), attrs, text: from.textContent, children: [] };
    into.children.push(node);
    // Pushed in reverse so the children come out in file order.
    for (let i = from.children.length - 1; i >= 0; i--) todo.push({ from: from.children[i]!, into: node, depth: depth + 1 });
  }
  return root;
}

function find(node: XmlNode, name: string): XmlNode | undefined {
  for (const c of node.children) {
    if (c.name === name) return c;
    const f = find(c, name);
    if (f) return f;
  }
  return undefined;
}

const SUBTYPES: Record<string, string> = {
  line: 'Line',
  polyline: 'PolyLine',
  polygon: 'Polygon',
  square: 'Square',
  circle: 'Circle',
  ink: 'Ink',
  highlight: 'Highlight',
  underline: 'Underline',
  strikeout: 'StrikeOut',
  squiggly: 'Squiggly',
  freetext: 'FreeText',
  text: 'Text',
  fileattachment: 'FileAttachment',
  stamp: 'Stamp',
  link: 'Link',
  redact: 'Redact',
};

/**
 * Markups from an XFDF document: annotations this app wrote come back exactly; others (from Acrobat,
 * Revu, ...) become the nearest markup type. `invertFor` maps PDF user space back to each page's
 * space (the inverse of `pageMatrix`). Replies attach to their markups, in the file or among
 * `existing` (the document's): those come back as copies with the replies added.
 */
export function markupsFromXfdf(xml: string, invertFor: (pageIndex: number) => Matrix | null, existing: readonly Markup[] = []): Markup[] {
  const root = parseXml(xml);
  const annots = find(root, 'annots');
  if (!find(root, 'xfdf') && !annots) throw new Error('This is not an XFDF file (no <xfdf> or <annots>).');
  const out: Markup[] = [];
  const replies: { to: string; id: string; author: string; text: string; at: number; page: number }[] = [];
  const date = (s: string | undefined) => {
    const m = /D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(s ?? '');
    return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)) : Date.now();
  };
  (annots?.children ?? []).forEach((a, index) => {
    const pageIndex = Number(a.attrs.page ?? 0);
    const contents = find(a, 'contents')?.text ?? a.text.trim();
    if (a.attrs.inreplyto) {
      replies.push({ to: a.attrs.inreplyto, id: a.attrs.name || crypto.randomUUID(), author: a.attrs.title ?? '', text: contents, at: date(a.attrs.date), page: pageIndex });
      return;
    }
    if (a.attrs['nb-data']) {
      try {
        const { photos: rawPhotos, ...m } = JSON.parse(unbase64(a.attrs['nb-data'])) as Markup;
        // The file is not ours to trust: only well-formed photos come back.
        const photos = sanitizePhotos(rawPhotos);
        // The <popup> element wins: another tool may have moved or opened it since.
        const popup = popupOf(a, invertFor(pageIndex));
        out.push({ ...m, pageIndex, replies: [], ...(popup ? { popup } : {}), ...(photos ? { photos } : {}) });
        return;
      } catch {
        // Fall through to a standard import.
      }
    }
    const inv = invertFor(pageIndex);
    const subtype = SUBTYPES[a.name];
    if (!inv || !subtype) return;
    const toPage = (x: number, y: number): [number, number] => applyMatrix(inv, [x, y]);
    const pairs = (s: string | undefined) =>
      (s ?? '')
        .split(/[;,\s]+/)
        .filter(Boolean)
        .map(Number)
        .reduce<[number, number][]>((acc, n, i, arr) => (i % 2 === 0 && i + 1 < arr.length ? [...acc, toPage(n, arr[i + 1]!)] : acc), []);
    const r = pairs(a.attrs.rect);
    const xs = r.map((p) => p[0]);
    const ys = r.map((p) => p[1]);
    const rect = r.length === 2 ? { x: Math.min(...xs), y: Math.min(...ys), w: Math.abs(xs[1]! - xs[0]!), h: Math.abs(ys[1]! - ys[0]!) } : { x: 0, y: 0, w: 0, h: 0 };
    const coords = pairs(a.attrs.coords);
    const quads: [number, number][][] = [];
    // XFDF quads run upper-left, upper-right, lower-left, lower-right, as QuadPoints do.
    for (let i = 0; i + 3 < coords.length; i += 4) quads.push(coords.slice(i, i + 4));
    const flags = (a.attrs.flags ?? '').split(',');
    const annotation: ImportableAnnotation = {
      index,
      subtype,
      rect,
      color: a.attrs.color ?? null,
      interior: a.attrs['interior-color'] ?? null,
      opacity: a.attrs.opacity ? Number(a.attrs.opacity) : 1,
      borderWidth: a.attrs.width ? Number(a.attrs.width) : 1,
      contents,
      author: a.attrs.title ?? '',
      intent: a.attrs.it ?? (a.attrs.style === 'cloudy' ? 'PolygonCloud' : ''),
      cloudy: a.attrs.style === 'cloudy',
      da: find(a, 'defaultappearance')?.text ?? '',
      appData: '',
      flags: flags.includes('hidden') ? 2 : 4,
      vertices: pairs(find(a, 'vertices')?.text),
      ink: (find(a, 'inklist')?.children ?? []).map((g) => pairs(g.text)),
      line: a.attrs.start && a.attrs.end ? [toPage(...(a.attrs.start.split(',').map(Number) as [number, number])), toPage(...(a.attrs.end.split(',').map(Number) as [number, number]))] : null,
      ...(quads.length ? { quads } : {}),
      ...(a.name === 'fileattachment' ? { file: attachedFile(a) } : {}),
      link: null,
    };
    const found = importAnnotations(pageIndex, [annotation]).markups;
    // A stamp named by its icon (Approved, Draft, ...) has no appearance here: its wording is its name.
    if (!found.length && subtype === 'Stamp') found.push(...iconStamp(a, rect, pageIndex, index));
    for (const { pdfAnnot: _none, ...m } of found) {
      const popup = popupOf(a, inv);
      out.push({ ...m, id: a.attrs.name || m.id, createdAt: date(a.attrs.creationdate ?? a.attrs.date), modifiedAt: date(a.attrs.date), ...(a.attrs.subject ? { subject: a.attrs.subject } : {}), ...(popup ? { popup } : {}) });
    }
  });
  // A reply to a reply names that reply, which may itself be attached later in the file.
  const pending = [...replies];
  for (let guard = pending.length + 1; pending.length && guard--; ) {
    const later: typeof pending = [];
    for (const r of pending) {
      const m = out.find((x) => x.id === r.to);
      if (m) {
        m.replies = [...(m.replies ?? []), { id: r.id, author: r.author, text: r.text, createdAt: r.at }];
        continue;
      }
      const parent = out.find((x) => x.replies?.some((p) => p.id === r.to));
      if (parent) {
        parent.replies = [...(parent.replies ?? []), { id: r.id, author: r.author, text: r.text, createdAt: r.at, parentId: r.to }];
        continue;
      }
      later.push(r);
    }
    if (later.length === pending.length) break;
    pending.splice(0, pending.length, ...later);
  }
  // The rest answer markups the document already has (a consultant's replies to ours).
  const { updated } = attachReplies(existing, pending.map((r) => ({ to: r.to, pageIndex: r.page, reply: { id: r.id, author: r.author, text: r.text, createdAt: r.at } })));
  return mergeAttached(out, updated).map((m) => (m.replies?.length ? m : (({ replies: _r, ...rest }) => rest)(m) as Markup));
}

/** The most bytes of an attached file read from an XFDF file; larger ones are left out. */
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;

/** The value of a hex digit's character code, or -1 if it is not one. */
function hexDigit(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

/** An opacity attribute as a number from 0 to 1; 1 when absent or not a number. */
function opacityOf(s: string | undefined): number {
  const n = s ? Number(s) : 1;
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
}

/**
 * A `fileattachment`'s file from its `data` element (XFDF: hex or plain bytes). Null when there is
 * none, or it is compressed (`filter`), which this synchronous reader does not undo.
 */
function attachedFile(a: XmlNode): { name: string; data: Uint8Array } | null {
  const d = a.children.find((c) => c.name === 'data');
  if (!d || d.attrs.filter) return null;
  const encoding = (d.attrs.encoding ?? 'hex').toLowerCase();
  let data: Uint8Array;
  if (encoding === 'hex') {
    // Two characters a byte: refuse an oversized body before copying or allocating anything for it.
    if (d.text.length > MAX_ATTACHMENT_BYTES * 2) return null;
    const body = d.text.replace(/\s+/g, '');
    if (body.length % 2) return null;
    data = new Uint8Array(body.length / 2);
    for (let i = 0; i < data.length; i++) {
      const hi = hexDigit(body.charCodeAt(i * 2));
      const lo = hexDigit(body.charCodeAt(i * 2 + 1));
      if (hi < 0 || lo < 0) return null;
      data[i] = hi * 16 + lo;
    }
  } else if (encoding === 'raw' || encoding === 'ascii') {
    if (d.text.length > MAX_ATTACHMENT_BYTES) return null;
    data = Uint8Array.from(d.text, (c) => c.charCodeAt(0) & 255);
  } else return null;
  return { name: a.attrs.file || 'attachment', data };
}

/**
 * A standard stamp from its icon name (`NotApproved` reads NOT APPROVED), in a box the size of the
 * stamp. XFDF turns a stamp counterclockwise and its rect holds the turned stamp; ours turns clockwise.
 */
function iconStamp(a: XmlNode, rect: { x: number; y: number; w: number; h: number }, pageIndex: number, index: number): Markup[] {
  const icon = (a.attrs.icon ?? '').replace(/^S[BH](?=[A-Z])/, '');
  const words = icon.replace(/([a-z])([A-Z])/g, '$1 $2').toUpperCase().trim() || (a.attrs.subject ?? 'STAMP').toUpperCase();
  const degrees = Number(a.attrs.rotation ?? 0);
  const turn = ((Math.round(Number.isFinite(degrees) ? degrees / 90 : 0) % 4) + 4) % 4;
  const [w, h] = turn % 2 ? [rect.h, rect.w] : [rect.w, rect.h];
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const comment = find(a, 'contents')?.text ?? '';
  return [
    {
      id: `pdf-${pageIndex}-${index}`,
      type: 'stamp',
      pageIndex,
      points: [
        [cx - w / 2, cy - h / 2],
        [cx + w / 2, cy + h / 2],
      ],
      style: { stroke: a.attrs.color ?? '#ff0000', fill: null, width: 2, opacity: opacityOf(a.attrs.opacity) },
      stamp: { lines: [words], frame: 'rounded' },
      ...(turn ? { rotation: (360 - turn * 90) % 360 } : {}),
      ...(comment ? { comment } : {}),
      status: 'none',
      author: a.attrs.title ?? '',
      createdAt: 0,
      modifiedAt: 0,
    },
  ];
}

/** The inverse of an affine matrix (page space ← user space), or null if it is singular. */
export function invertMatrix(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}
