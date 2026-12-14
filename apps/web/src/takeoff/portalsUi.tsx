import { msg } from '@nb/i18n';
import { useEffect, useSyncExternalStore } from 'react';
import { pageTransform, withPageAligned, type MarkupDocument, type PortalFacet, type Point, type Portal } from '@nb/markup';
import type { PdfDocument } from '@nb/pdf-core';
import type { MarkupTools } from '../markup/MarkupTools';
import { PortalDialog, type PortalOtherDocument } from './PortalDialog';

// Portals: the app side. The sync itself is in @nb/markup (portals.ts, MarkupStore).

const NO_PORTALS: Portal[] = [];
const noop = () => () => {};

type PortalDocument = MarkupDocument & PortalFacet;

export function usePortals(store: PortalDocument | null): Portal[] {
  return useSyncExternalStore(store ? (l) => store.subscribe(l) : noop, () => store?.portals() ?? NO_PORTALS);
}

/** Outlines each pane's portals on their linked pages, and tells each store its page count (linked pages past the end are ignored). */
export function usePortalGuides(panes: readonly (readonly [{ tools: MarkupTools } | null | undefined, PortalDocument | null | undefined, number | undefined])[]) {
  const storeA = panes[0]?.[1] ?? null;
  const storeB = panes[1]?.[1] ?? null;
  const countA = panes[0]?.[2];
  const countB = panes[1]?.[2];
  useEffect(() => {
    if (storeA && countA) storeA.setPageCount(countA);
    if (storeB && countB) storeB.setPageCount(countB);
  }, [storeA, storeB, countA, countB]);
  const a = usePortals(storeA);
  const b = usePortals(storeB);
  const toolsA = panes[0]?.[0]?.tools;
  const toolsB = panes[1]?.[0]?.tools;
  useEffect(() => {
    // Each page's outline drawn where the drawing sits on it.
    toolsA?.setPortalGuides(guidesOf(a));
    toolsB?.setPortalGuides(guidesOf(b));
  }, [toolsA, toolsB, a, b]);
}

/** One guide per aligned page (each sits elsewhere), and one for the pages registered alike. */
function guidesOf(portals: readonly Portal[]): Portal[] {
  return portals.flatMap((p) => {
    if (!p.align) return [p];
    const plain = p.pages.filter((i) => !p.align![String(i)]);
    const shifted = p.pages.filter((i) => p.align![String(i)]).map((i) => ({ ...p, pages: [i], points: p.points.map(([x, y]) => applyT(pageTransform(p, i), x, y)) }));
    return plain.length ? [{ ...p, pages: plain }, ...shifted] : shifted;
  });
}

const applyT = (t: readonly number[], x: number, y: number): Point => [t[0]! * x + t[2]! * y + t[4]!, t[1]! * x + t[3]! * y + t[5]!];

/** An open PDF, as portals across documents see it. */
export interface PortalFile {
  file: { id: string; name: string };
  doc: PdfDocument;
  store: PortalDocument;
}

/**
 * Portals across documents: passes each document's changes to mirrored items on to the other open
 * documents holding the same portal (a different document key), so their copies follow.
 */
export function usePortalPeers(files: readonly PortalFile[]) {
  useEffect(() => {
    const stores = [...new Set(files.map((f) => f.store))];
    if (stores.length < 2) return;
    const offs = stores.map((from) =>
      from.onPortalPeerChanges((changes) => {
        const mine = new Map(from.portals().map((p) => [p.id, p.doc]));
        for (const to of stores) {
          if (to === from) continue;
          const theirs = new Map(to.portals().map((p) => [p.id, p.doc]));
          const forThem = changes.filter((c) => theirs.has(c.portalId) && theirs.get(c.portalId) !== mine.get(c.portalId));
          if (forThem.length) to.applyPortalPeerChanges(forThem);
        }
      }),
    );
    return () => offs.forEach((off) => off());
  }, [files]);
}

/** The key that names a document in its portals across documents (one it has already, else a new one). */
export function portalDocKey(store: PortalDocument): string {
  return store.portals().find((p) => p.doc)?.doc ?? crypto.randomUUID();
}

/**
 * Links a new portal's pages in other open documents: each gets the portal, with its own linked
 * pages, naming the others. All the portal's coordinates are this document's (its `home`).
 */
export function linkAcrossDocuments(self: PortalFile, portal: Portal, others: readonly { file: PortalFile; pages: number[] }[]) {
  const keys = new Map<PortalFile, string>([[self, portalDocKey(self.store)], ...others.map((o) => [o.file, portalDocKey(o.file.store)] as [PortalFile, string])]);
  const peersOf = (f: PortalFile) => [...keys].filter(([g]) => g !== f).map(([g, doc]) => ({ doc, name: g.file.name }));
  self.store.setPortal({ ...portal, doc: keys.get(self)!, peers: peersOf(self) });
  for (const o of others) o.file.store.setPortal({ ...portal, pages: o.pages, sourcePage: o.pages[0]!, doc: keys.get(o.file)!, peers: peersOf(o.file), home: keys.get(self)! });
}

/** The portal's own page, and the document it is in, that a page is aligned to. */
export function alignReference(self: PortalFile, portal: Portal, files: readonly PortalFile[]): { file: PortalFile; page: number; transform: number[] } | null {
  if (!portal.home || portal.home === portal.doc) return { file: self, page: portal.sourcePage, transform: pageTransform(portal, portal.sourcePage) };
  for (const f of files) {
    const there = f.store.portals().find((p) => p.id === portal.id && p.doc === portal.home);
    if (there) return { file: f, page: there.sourcePage, transform: pageTransform(there, there.sourcePage) };
  }
  return null;
}

/** Auto-align: where the reference page's drawing lands on the page, found by comparing the two drawings. */
export async function autoAlignTransform(ref: PdfDocument, refPage: number, doc: PdfDocument, page: number): Promise<number[]> {
  const { comparePages, DEFAULT_COMPARE } = await import('../compare/compare');
  const { transform: t } = await comparePages(ref, doc, { oldPage: refPage, newPage: page }, { ...DEFAULT_COMPARE, graphics: false, text: false, scaleToFit: true });
  return [...t];
}

/** What the Portals dialog is showing: a portal just outlined, or the document's portals. */
export interface PortalDialogState {
  pane: 'a' | 'b';
  draft?: { pageIndex: number; points: Point[] };
}

/** Align by two points, in progress: the portal and page being aligned, and the points picked on the portal's page. */
export interface PortalAlignState {
  pane: 'a' | 'b';
  portalId: string;
  page: number;
  onSource?: [Point, Point];
}

/** What saving a portal's linked pages did, in a sentence. */
export function relinkNotice(name: string, r: { copied: number; adopted: number; unlinked: number; moved?: number }): string {
  const parts = [
    r.copied ? msg('{count, plural, one {# markup} other {# markups}} copied to the newly linked pages', { count: r.copied }) : '',
    r.adopted ? msg('{count, plural, one {# matching markup} other {# matching markups}} already there linked instead of copied', { count: r.adopted }) : '',
    r.unlinked ? msg('{count, plural, one {# copy} other {# copies}} on unlinked pages kept as ordinary markups', { count: r.unlinked }) : '',
    r.moved ? msg('{count, plural, one {# copy} other {# copies}} moved to where the drawing sits', { count: r.moved }) : '',
  ].filter(Boolean);
  return parts.length ? msg('Portal "{name}" saved: {changes}.', { name, changes: parts.join('; ') }) : msg('Portal "{name}" saved.', { name });
}

/** Whether a selection holds a mirrored markup (Break Portal Link). */
export const anyLinked = (markups: readonly { portalLink?: unknown }[]) => markups.some((m) => !!m.portalLink);

/** The first portal that links a page other than its own page there (Align Portal Page works on it). */
export const portalToAlign = (portals: readonly Portal[], page: number) => portals.find((p) => p.pages.includes(page) && p.pages.length > 1 && p.sourcePage !== page && (!p.home || p.home === p.doc)) ?? null;

interface HostProps {
  state: PortalDialogState;
  self: PortalFile;
  /** Every open PDF (this one included), for linking and aligning across documents. */
  files: readonly PortalFile[];
  pageCount: number;
  pageLabel: (pageIndex: number) => string;
  /** Another document's page names. */
  pageLabelOf: (file: PortalFile, pageIndex: number) => string;
  onClose: () => void;
  onNotice: (text: string) => void;
  /** Starts Align by two points for a page. */
  onAlign: (portalId: string, page: number) => void;
}

export function PortalDialogHost({ state, self, files, pageCount, pageLabel, pageLabelOf, onClose, onNotice, onAlign }: HostProps) {
  const store = self.store;
  const portals = usePortals(store);
  const others = files.filter((f) => f.store !== store);
  const scaleKey = (i: number) => {
    if (!store.hasScale(i)) return 'none';
    const s = store.scaleFor(i);
    return `${s.metersPerPoint}|${s.yMetersPerPoint ?? ''}`;
  };
  const scaleText = (i: number) => (store.hasScale(i) ? (store.scaleFor(i).label ?? 'its scale') : 'no scale');
  const otherDocs: PortalOtherDocument[] = others.map((f) => ({ id: f.file.id, name: f.file.name, pageCount: f.doc.pages.length, pageLabel: (i) => pageLabelOf(f, i) }));
  const realign = (portalId: string, page: number, onPage: number[] | null, reference?: number[]) => {
    const portal = store.portals().find((p) => p.id === portalId);
    const next = portal && (onPage ? withPageAligned(portal, page, onPage, reference) : withPageAligned(portal, page, [1, 0, 0, 1, 0, 0], [1, 0, 0, 1, 0, 0]));
    if (!next) return;
    const r = store.setPortal(next);
    onNotice(onPage ? msg('{page} aligned: {count, plural, one {# copy} other {# copies}} moved to where the drawing sits.', { page: pageLabel(page), count: r.moved }) : msg('{page} is registered the same as the portal page again.', { page: pageLabel(page) }));
  };
  return (
    <PortalDialog
      pageCount={pageCount}
      pageLabel={pageLabel}
      scaleKey={scaleKey}
      scaleText={scaleText}
      portals={portals}
      draft={state.draft ?? null}
      others={otherDocs}
      peerOpen={(doc) => others.some((f) => f.store.portals().some((p) => p.doc === doc))}
      onSave={(p, chosen) => {
        const across = Object.entries(chosen).flatMap(([id, pages]) => {
          const file = others.find((f) => f.file.id === id);
          return file && pages.length ? [{ file, pages }] : [];
        });
        if (state.draft && across.length) {
          linkAcrossDocuments(self, p, across);
          onNotice(msg('Portal "{name}" links {count} pages here and pages in {names}. Markups drawn inside it are mirrored to each of them.', { name: p.name, count: p.pages.length, names: across.map((o) => o.file.file.name).join(', ') }));
        } else {
          const r = store.setPortal(p);
          onNotice(state.draft ? msg('Portal "{name}" links {count} pages. Markups drawn inside it are mirrored to each of them.', { name: p.name, count: p.pages.length }) : relinkNotice(p.name, r));
        }
        onClose();
      }}
      onRemove={(id) => {
        store.removePortal(id);
        // The other open documents it linked stop mirroring too.
        for (const f of others) if (f.store.portals().some((p) => p.id === id)) f.store.removePortal(id);
        onNotice(msg('Portal removed. Its mirrored markups stay, as ordinary markups on each page.'));
        onClose();
      }}
      onAlign={(portalId, page) => {
        const portal = portals.find((p) => p.id === portalId);
        if (portal?.home && portal.home !== portal.doc) {
          onNotice(msg('This portal was outlined in another document: use Auto-align here, or align its pages there.'));
          return;
        }
        onClose();
        onAlign(portalId, page);
      }}
      onAutoAlign={(portalId, page) => {
        const portal = portals.find((p) => p.id === portalId);
        const ref = portal && alignReference(self, portal, files);
        if (!portal || !ref) {
          onNotice(msg('Open the document this portal was outlined in to align its pages to it.'));
          return;
        }
        onClose();
        onNotice(msg('Aligning {page}…', { page: pageLabel(page) }));
        void autoAlignTransform(ref.file.doc, ref.page, self.doc, page)
          .then((t) => realign(portalId, page, t, ref.transform))
          .catch((err: unknown) => onNotice(msg('Auto-align failed: {value}', { value: err instanceof Error ? err.message : String(err) })));
      }}
      onResetAlign={(portalId, page) => realign(portalId, page, null)}
      onClose={onClose}
    />
  );
}
