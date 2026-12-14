import { boundsOf, type Markup } from '@nb/markup';
import type { PageRegion } from '@nb/pdf-core';
import { findDocument, pageIndexOf, record, regionOf, type AssistantDocument, type AssistantEnv } from './assistant';

/**
 * Tools that work on what the person sees rather than on the document: a picture of the view
 * (screenshot_view), going somewhere (go_to) and pointing at something (highlight). None of them
 * changes the document, so the chat runs them without asking.
 */
export const VIEW_METHODS = ['screenshot_view', 'go_to', 'highlight'] as const;
export type ViewMethod = (typeof VIEW_METHODS)[number];

/** What the active pane shows. */
export interface ViewState {
  documentId: string;
  pageIndex: number;
  /** The visible part of the page in PDF points; null when the whole page is in view. */
  region: PageRegion | null;
  zoom: number;
}

/** The view of the active pane, supplied by the app. */
export interface AssistantView {
  visible(): ViewState | null;
  /** Shows a page (zoomed to `region` when given) of an open document in the active pane. False when it cannot. */
  goTo(documentId: string, pageIndex: number, region: PageRegion | null): boolean | Promise<boolean>;
  /** A fading outline around each region, with an optional caption. */
  highlight(documentId: string, pageIndex: number, regions: readonly PageRegion[], options: { label?: string; seconds: number }): void;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const roundRegion = (r: PageRegion) => ({ x: round1(r.x), y: round1(r.y), w: round1(r.w), h: round1(r.h) });

/** A markup by id, or by its number in the Markups list. */
function markupRef(doc: AssistantDocument, ref: unknown): Markup {
  const text = typeof ref === 'number' ? String(ref) : typeof ref === 'string' ? ref.trim().replace(/^#/, '') : '';
  const found = doc.store.get(text) ?? (/^\d+$/.test(text) ? doc.store.all().find((m) => m.seq === Number(text)) : undefined);
  if (!found) throw new Error(`No markup ${String(ref)} is on ${doc.name}.`);
  return found;
}

/** Room around a markup or region so the drawing around it shows too. */
export function framed(r: PageRegion, page: { width: number; height: number }): PageRegion {
  const min = Math.max(60, 0.06 * Math.max(page.width, page.height));
  const w = Math.max(r.w * 1.6, min);
  const h = Math.max(r.h * 1.6, min);
  return { x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h };
}

/** The smallest region around all of `regions`. */
export function union(regions: readonly PageRegion[]): PageRegion {
  const x0 = Math.min(...regions.map((r) => r.x));
  const y0 = Math.min(...regions.map((r) => r.y));
  const x1 = Math.max(...regions.map((r) => r.x + r.w));
  const y1 = Math.max(...regions.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** True when `inner` lies wholly inside `outer` (null `outer`: the whole page is in view). */
export function contains(outer: PageRegion | null, inner: PageRegion): boolean {
  if (!outer) return true;
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

function needView(env: AssistantEnv): AssistantView {
  if (!env.view) throw new Error('No drawing is on screen.');
  return env.view;
}

function docOnScreen(docs: readonly AssistantDocument[], view: AssistantView) {
  const state = view.visible();
  const doc = state ? docs.find((d) => d.id === state.documentId) : undefined;
  if (!state || !doc) throw new Error('No drawing is on screen.');
  return { state, doc };
}

async function screenshotView(docs: readonly AssistantDocument[], params: unknown, env: AssistantEnv) {
  const args = record(params);
  const { state, doc } = docOnScreen(docs, needView(env));
  const size = doc.pageSize?.(state.pageIndex) ?? null;
  const region = state.region ?? (size ? { x: 0, y: 0, w: size.width, h: size.height } : null);
  const maxSize = typeof args.maxSize === 'number' && args.maxSize >= 256 ? Math.min(2048, Math.round(args.maxSize)) : 1400;
  const withMarkups = args.markups !== false;
  const inView = (m: Markup) => m.pageIndex === state.pageIndex && (!region || intersects(region, boundsOf(m.points)));
  const markups = doc.store
    .all()
    .filter(inView)
    .slice(0, 200)
    .map((m) => ({ id: m.id, ...(m.seq !== undefined ? { number: m.seq } : {}), type: m.type, ...(m.subject ? { subject: m.subject } : {}), ...(m.text ? { text: m.text.slice(0, 80) } : {}) }));
  const words = doc.text && region ? (await doc.text(state.pageIndex)).filter((w) => intersects(region, { x: w.x0, y: w.y0, w: w.x1 - w.x0, h: w.y1 - w.y0 })) : [];
  const sheet = doc.store.allSheets()[state.pageIndex];
  const out: Record<string, unknown> = {
    document: doc.name,
    id: doc.id,
    page: state.pageIndex + 1,
    ...(sheet?.number ? { sheetNumber: sheet.number, sheetTitle: sheet.title ?? null } : {}),
    zoomPercent: Math.round(state.zoom * 100),
    wholePage: !state.region,
    ...(region ? { region: roundRegion(region) } : {}),
    markupsInView: markups,
    textInView: words
      .slice(0, 400)
      .map((w) => w.text)
      .join(' '),
  };
  if (doc.render && region) {
    const scale = Math.min(4, maxSize / Math.max(region.w, region.h));
    const image = await doc.render(state.pageIndex, region, scale, withMarkups);
    if (image) out.image = { mimeType: 'image/png', data: image.png };
  }
  return out;
}

function intersects(a: PageRegion, b: PageRegion): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

async function goTo(docs: readonly AssistantDocument[], params: unknown, env: AssistantEnv) {
  const args = record(params);
  const view = needView(env);
  const doc = findDocument(docs, args.document);
  let pageIndex: number;
  let region: PageRegion | null = null;
  let markup: Markup | null = null;
  if (args.markup !== undefined) {
    markup = markupRef(doc, args.markup);
    pageIndex = markup.pageIndex;
    const size = doc.pageSize?.(pageIndex);
    const b = boundsOf(markup.points);
    region = size ? framed(b, size) : b;
  } else if (typeof args.sheet === 'string' && args.sheet.trim()) {
    const want = args.sheet.toUpperCase().replace(/[\s.\-_]/g, '');
    pageIndex = Number(Object.entries(doc.store.allSheets()).find(([, s]) => !!s?.number && s.number.toUpperCase().replace(/[\s.\-_]/g, '') === want)?.[0] ?? -1);
    if (pageIndex < 0) throw new Error(`No sheet ${args.sheet} is in ${doc.name}.`);
  } else if (args.page !== undefined) pageIndex = pageIndexOf(doc, args.page);
  else pageIndex = doc.pageIndex;
  if (args.region !== undefined && args.region !== null && !markup) {
    const size = doc.pageSize?.(pageIndex);
    if (!size) throw new Error(`Page ${pageIndex + 1} of ${doc.name} has no size here.`);
    region = regionOf(args.region, size);
  }
  if (!(await view.goTo(doc.id, pageIndex, region))) throw new Error(`${doc.name} cannot be shown here.`);
  if (markup && args.select === true) env.toolsFor?.(doc.id)?.select([markup.id]);
  return { document: doc.name, page: pageIndex + 1, ...(region ? { region: roundRegion(region) } : {}), ...(markup ? { markup: markup.id } : {}) };
}

async function highlight(docs: readonly AssistantDocument[], params: unknown, env: AssistantEnv) {
  const args = record(params);
  const view = needView(env);
  const doc = findDocument(docs, args.document);
  const seconds = typeof args.seconds === 'number' && args.seconds > 0 ? Math.min(30, Math.max(1, args.seconds)) : 5;
  const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim().slice(0, 80) : undefined;
  const byPage = new Map<number, PageRegion[]>();
  const add = (page: number, r: PageRegion) => byPage.set(page, [...(byPage.get(page) ?? []), r]);
  if (Array.isArray(args.markups)) for (const ref of args.markups) {
    const m = markupRef(doc, ref);
    const b = boundsOf(m.points);
    // A point-like markup (a count) still gets a ring big enough to see.
    const pad = Math.max(4, 12 - Math.min(b.w, b.h) / 2);
    add(m.pageIndex, { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 });
  }
  if (Array.isArray(args.regions) && args.regions.length) {
    const page = args.page !== undefined ? pageIndexOf(doc, args.page) : doc.pageIndex;
    const size = doc.pageSize?.(page);
    if (!size) throw new Error(`Page ${page + 1} of ${doc.name} has no size here.`);
    for (const r of args.regions) add(page, regionOf(r, size));
  }
  if (!byPage.size) throw new Error('Say what to highlight: markups or regions.');
  const [first] = [...byPage.keys()];
  const regions = byPage.get(first!)!;
  const state = view.visible();
  const all = union(regions);
  // Scroll only when what is highlighted is not already in view.
  if (!state || state.documentId !== doc.id || state.pageIndex !== first || !contains(state.region, all)) {
    const size = doc.pageSize?.(first!);
    await view.goTo(doc.id, first!, size ? framed(all, size) : all);
  }
  for (const [page, list] of byPage) view.highlight(doc.id, page, list, { ...(label ? { label } : {}), seconds });
  return { document: doc.name, highlighted: [...byPage].map(([page, list]) => ({ page: page + 1, count: list.length })), seconds };
}

export function viewCall(docs: readonly AssistantDocument[], method: ViewMethod, params: unknown, env: AssistantEnv): Promise<unknown> {
  if (method === 'screenshot_view') return screenshotView(docs, params, env);
  if (method === 'go_to') return goTo(docs, params, env);
  return highlight(docs, params, env);
}
