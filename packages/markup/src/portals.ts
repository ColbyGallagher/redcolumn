import { boundsOf, rotatePoint, rotationCentre, type Markup, type Point } from './model';
import { markupSegments, pointInPolygon } from './geometry';
import { applyTransform, canClip, clipMarkup, composeTransforms, invertTransform, isIdentity, transformMarkup, transformScale, twoPointTransform, usableTransform, IDENTITY_TRANSFORM, MIN_TRANSFORM_SCALE, type PortalTransform } from './portalGeometry';

/**
 * Portals: an area that is the same on several sheets (a typical floor). A markup
 * drawn inside it on one of its pages is mirrored onto every other page, and the copies stay in
 * sync: each is a real markup on its page (so it counts once per page and exports as an ordinary
 * annotation), joined to the others by `Markup.portalLink`.
 *
 * Where the drawing sits on each page can differ (a typical floor plotted a little offset or at
 * another size): `align` says, per page, where the portal's coordinates land on it. A path, area
 * or count crossing the portal's edge is mirrored cut at the edge (the copies are `clipped`).
 * A portal can also link pages of other documents (`peers`); the app passes changes between them.
 *
 * This module is the pure part: which markups mirror, and what one edit means for the others.
 * `MarkupStore` runs it after each local edit, in the same undo step.
 */
export interface Portal {
  id: string;
  name: string;
  /** The outline, in the portal's coordinates (those of the page it was drawn on). */
  points: Point[];
  /** The linked pages (0-based), the page it was drawn on included. */
  pages: number[];
  /** The page it was drawn on: its scale is the one the others are checked against. */
  sourcePage: number;
  /**
   * Per linked page (keyed by page index), where the portal's coordinates land on that page, for
   * a sheet whose drawing is offset, scaled or turned. A page not listed is registered the same.
   */
  align?: Record<string, PortalTransform>;
  /** This document's key, for a portal that links pages of other documents. */
  doc?: string;
  /** The other documents it links: their keys and file names (each keeps its own linked pages). */
  peers?: PortalPeer[];
  /** The key of the document it was outlined in, whose `sourcePage` gives the portal's coordinates (unset: this one). */
  home?: string;
}

export interface PortalPeer {
  doc: string;
  name: string;
}

/** Joins the copies of one mirrored markup: the portal they are in, and an id they share. */
export interface PortalLink {
  portalId: string;
  linkId: string;
  /** This copy is the part inside the portal of a markup that crosses its edge. */
  clipped?: boolean;
}

/** Where the portal's coordinates land on a page. */
export function pageTransform(portal: Pick<Portal, 'align'>, page: number): PortalTransform {
  return portal.align?.[String(page)] ?? IDENTITY_TRANSFORM;
}

/** The portal's outline as it sits on a linked page (empty when the page's alignment is unusable). */
export function outlineOn(portal: Pick<Portal, 'points' | 'align'>, page: number): Point[] {
  const t = portal.align?.[String(page)];
  if (!t || isIdentity(t)) return portal.points;
  return usableTransform(t) ? portal.points.map((p) => applyTransform(t, p)) : [];
}

/** Whether a portal mirrors anything: two linked pages, or one and another document. */
export function portalLinks(portal: Pick<Portal, 'pages' | 'peers'>): boolean {
  return portal.pages.length > 1 || (portal.pages.length > 0 && !!portal.peers?.length);
}

/**
 * Fields each copy keeps for itself: identity and page, review (status, replies, checkmark,
 * flags), grouping on its page, and the link to the PDF annotation it was read from. Everything
 * else (geometry, style, text, subject, layer, label, assembly, columns...) is shared.
 */
export const PORTAL_LOCAL_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'seq',
  'pageIndex',
  'createdAt',
  'modifiedAt',
  'pdfAnnot',
  'portalLink',
  'groupId',
  'capture',
  'photos',
  'status',
  'statusHistory',
  'replies',
  'checked',
  'flagged',
  'author',
]);

/** Types whose points are a path (their bounds would overstate them); the rest are boxes. */
const PATH_TYPES: ReadonlySet<string> = new Set([
  'line', 'arrow', 'polyline', 'arc', 'polygon', 'pen', 'highlighter', 'length', 'polylength', 'area', 'perimeter', 'volume', 'count', 'angle', 'arcLength', 'space', 'diameter', 'radius', 'polygonCloud', 'dimension',
]);

/** Whether a markup can be mirrored at all: connectors (glued to other markups by id), signatures, attachments and grouped markups stay local. */
export function canMirror(m: Markup): boolean {
  return m.type !== 'connector' && !m.signature && !m.groupId && !m.attachment && m.points.length > 0;
}

function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const cross = (o: Point, p: Point, q: Point) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/**
 * Whether a markup lies wholly inside a portal's outline: its points, its drawn outline (arcs,
 * ellipses and rotation included) and, for box-shaped types, its box. One that crosses the edge
 * stays local to its page.
 */
export function markupInside(m: Markup, outline: readonly Point[]): boolean {
  if (outline.length < 3) return false;
  // A turned callout keeps its points (and is outlined) in the frame of its box: judged where it is seen.
  const turned = m.type === 'callout' && !!m.rotation;
  const seen = (p: Point): Point => (turned ? rotatePoint(p, rotationCentre(m), m.rotation!) : p);
  const pts: Point[] = [...m.points.map(seen), ...(m.holes ?? []).flat()];
  if (!turned && !PATH_TYPES.has(m.type) && m.points.length >= 2) {
    const b = boundsOf(m.points);
    pts.push([b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]);
  }
  let segs: number[] = [];
  try {
    segs = markupSegments(m);
    for (let i = 0; turned && i + 1 < segs.length; i += 2) [segs[i], segs[i + 1]] = seen([segs[i]!, segs[i + 1]!]);
  } catch {
    // A shape that cannot be outlined is judged by its points.
  }
  for (let i = 0; i + 1 < segs.length; i += 2) pts.push([segs[i]!, segs[i + 1]!]);
  if (!pts.every((p) => pointInPolygon(p, outline))) return false;
  for (let i = 0; i + 3 < segs.length; i += 4) {
    const a: Point = [segs[i]!, segs[i + 1]!];
    const b: Point = [segs[i + 2]!, segs[i + 3]!];
    for (let j = 0, k = outline.length - 1; j < outline.length; k = j++) if (segmentsCross(a, b, outline[k]!, outline[j]!)) return false;
  }
  return true;
}

/** Fields that say where a markup is: on a page whose drawing sits elsewhere they are moved, not copied. */
const GEOMETRY_FIELDS: ReadonlySet<string> = new Set(['points', 'holes', 'bulges', 'holeBulges', 'curves', 'holeCurves', 'rotation', 'pointsTurn', 'arcAngles', 'measureScale']);

/** A markup in the portal's coordinates (undoing its page's alignment); null when that cannot be undone. */
export function toPortalCoords(m: Markup, portal: Pick<Portal, 'align'>): Markup | null {
  const t = pageTransform(portal, m.pageIndex);
  if (isIdentity(t)) return m;
  const back = invertTransform(t);
  return back ? transformMarkup(m, back) : null;
}

/** What of an item (in the portal's coordinates) the portal holds: all of it, or the pieces inside its edge. */
export interface PortalPieces {
  inside: boolean;
  /** In the portal's coordinates. */
  pieces: Markup[];
}

/** The item wholly inside, or (a path, area or count crossing the edge) cut at the edge; null when nothing of it is mirrored. */
export function piecesOf(item: Markup, portal: Pick<Portal, 'points'>): PortalPieces | null {
  if (!canMirror(item)) return null;
  if (markupInside(item, portal.points)) return { inside: true, pieces: [item] };
  const cut = clipMarkup(item, portal.points);
  if (!cut?.length) return null;
  return {
    inside: false,
    pieces: cut.map((c) => {
      const piece: Markup = { ...item, points: c.points };
      delete piece.bulges;
      delete piece.holeBulges;
      // Only straight sides are cut (canClip), so any curve lists left are empty and no longer fit.
      delete piece.curves;
      delete piece.holeCurves;
      if (c.holes?.length) piece.holes = c.holes;
      else delete piece.holes;
      return piece;
    }),
  };
}

/** A markup on a linked page, as the portal mirrors it (null when it does not). */
export function placementsOf(m: Markup, portal: Portal): PortalPieces | null {
  const item = toPortalCoords(m, portal);
  return item ? piecesOf(item, portal) : null;
}

/** The pieces where they sit on a page; null when the page's alignment cannot place them (leave that page alone). */
function placedOn(pieces: readonly Markup[], portal: Pick<Portal, 'align'>, page: number): Markup[] | null {
  const t = pageTransform(portal, page);
  const out: Markup[] = [];
  for (const p of pieces) {
    const placed = transformMarkup(p, t);
    if (!placed) return null;
    out.push({ ...placed, pageIndex: page });
  }
  return out;
}

/**
 * The portal a newly drawn markup is mirrored through: one linking its page (and another) that
 * holds it wholly, or that it crosses when it can be cut at the edge (a path, area or count).
 */
export function portalFor(m: Markup, portals: readonly Portal[]): Portal | null {
  if (!canMirror(m)) return null;
  const linked = portals.filter((p) => portalLinks(p) && p.pages.includes(m.pageIndex));
  return linked.find((p) => markupInside(m, outlineOn(p, m.pageIndex))) ?? linked.find((p) => canClip(m) && placementsOf(m, p) !== null) ?? null;
}

/**
 * The shared fields an edit changed, to copy to the other copies (a field set to undefined is
 * removed); null when the edit changed only the copy's own fields.
 */
export function sharedPatch(was: Markup, now: Markup): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  const a = was as unknown as Record<string, unknown>;
  const b = now as unknown as Record<string, unknown>;
  let any = false;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (PORTAL_LOCAL_FIELDS.has(k)) continue;
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      patch[k] = b[k];
      any = true;
    }
  }
  return any ? patch : null;
}

function applyPatch(m: Markup, patch: Record<string, unknown>, at: number): Markup {
  const next: Record<string, unknown> = { ...m };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = structuredClone(v);
  }
  next.modifiedAt = at;
  return next as unknown as Markup;
}

/** A copy of `src` for another page of its portal: the same shared fields, its own review state. */
export function mirrorCopy(src: Markup, pageIndex: number, id: string, link: PortalLink, at: number): Markup {
  const copy: Record<string, unknown> = structuredClone({ ...src });
  for (const k of ['pdfAnnot', 'groupId', 'capture', 'photos', 'statusHistory', 'replies', 'seq', 'checked', 'flagged']) delete copy[k];
  return { ...(copy as unknown as Markup), id, pageIndex, portalLink: { ...link }, createdAt: at, modifiedAt: at };
}

/** An existing copy given a piece's shared fields and geometry; it keeps its own review state. */
function rebuilt(member: Markup, piece: Markup, link: PortalLink, at: number): Markup {
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(piece)) if (!PORTAL_LOCAL_FIELDS.has(k)) next[k] = structuredClone(v);
  for (const [k, v] of Object.entries(member)) if (PORTAL_LOCAL_FIELDS.has(k)) next[k] = v;
  return { ...(next as unknown as Markup), portalLink: { ...link }, modifiedAt: at };
}

const linkFor = (link: PortalLink, clipped: boolean): PortalLink => (clipped ? { portalId: link.portalId, linkId: link.linkId, clipped: true } : { portalId: link.portalId, linkId: link.linkId });
const byAge = (a: Markup, b: Markup) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

interface Writes {
  set: Map<string, Markup>;
  remove: Set<string>;
}

/**
 * One page's copies of an item made to match `targets` (the pieces as they sit on the page):
 * existing copies are reused in order, extra ones deleted and missing ones made.
 */
function fillPage(members: readonly Markup[], targets: readonly Markup[], clipped: boolean, link: PortalLink, page: number, newId: () => string, at: number, out: Writes) {
  const sorted = [...members].sort(byAge);
  const l = linkFor(link, clipped);
  targets.forEach((t, i) => {
    const m = sorted[i];
    if (m) out.set.set(m.id, rebuilt(out.set.get(m.id) ?? m, t, l, at));
    else {
      const copy = mirrorCopy(t, page, newId(), l, at);
      out.set.set(copy.id, copy);
    }
  });
  for (const m of sorted.slice(targets.length)) out.remove.add(m.id);
}

/** One markup's change in a local edit: `was` before it (unset when added), `now` after (unset when deleted). */
export interface MarkupChange {
  was?: Markup;
  now?: Markup;
}

/** What to write after an edit so every copy agrees: markups to set (new or changed) and ids to delete. */
export interface PortalSyncPlan {
  set: Markup[];
  remove: string[];
}

export interface PortalSyncInput {
  changes: readonly MarkupChange[];
  /** Every markup after the edit. */
  markups: Iterable<Markup>;
  portals: readonly Portal[];
  newId: () => string;
  at?: number;
  /** Whether this person may change a markup (others' markups are left as they are). */
  mayEdit?: (m: Markup) => boolean;
}

function groupByLink(markups: Iterable<Markup>): Map<string, Markup[]> {
  const byLink = new Map<string, Markup[]>();
  for (const m of markups) {
    const l = m.portalLink?.linkId;
    if (!l) continue;
    const list = byLink.get(l);
    if (list) list.push(m);
    else byLink.set(l, [m]);
  }
  return byLink;
}

/**
 * Works out how the other copies follow one local edit:
 * - a markup added inside a portal on one of its pages is copied to its other pages, where the
 *   portal's drawing sits on each (a pasted or duplicated copy of a linked markup starts a link of
 *   its own); a path, area or count crossing the edge is copied cut at the edge;
 * - an edit to a linked markup's shared fields is copied to its other copies (its shape placed,
 *   and cut, on each page);
 * - deleting a linked markup deletes its other copies;
 * - a linked markup moved to another page, out of the portal, or (a box) across its edge, and a
 *   cut copy reshaped by hand, leave the link; so does one whose link was removed (Break Link).
 * The plan's own writes are not edits (the store applies them under another origin), so they never
 * set off another round.
 */
export function planPortalSync({ changes, markups, portals, newId, at = Date.now(), mayEdit = () => true }: PortalSyncInput): PortalSyncPlan {
  const out: Writes = { set: new Map(), remove: new Set() };
  if (!changes.length) return { set: [], remove: [] };
  const byLink = groupByLink(markups);
  // Markups the edit itself changed: theirs is the newer word, so they are not overwritten.
  const touched = new Set<string>();
  for (const c of changes) {
    if (c.was) touched.add(c.was.id);
    if (c.now) touched.add(c.now.id);
  }
  const byId = new Map(portals.map((p) => [p.id, p]));
  /** The portal a markup is a live copy in: its portal still exists and still links its page. */
  const liveIn = (m: Markup): Portal | null => {
    const p = m.portalLink ? byId.get(m.portalLink.portalId) : undefined;
    return p && p.pages.includes(m.pageIndex) ? p : null;
  };
  const unlinked = (m: Markup) => {
    const { portalLink: _drop, ...rest } = m;
    return rest as Markup;
  };
  // New markups carrying the same link (several copies of one mirrored item pasted together) are
  // mirrored as one item: one new link, a copy only on the linked pages none of them is on.
  const pastedGroups = new Map<string, Markup[]>();
  for (const { was, now } of changes) {
    if (!now || was || !now.portalLink) continue;
    const list = pastedGroups.get(now.portalLink.linkId);
    if (list) list.push(now);
    else pastedGroups.set(now.portalLink.linkId, [now]);
  }
  const grouped = new Set<string>();
  for (const group of pastedGroups.values()) {
    if (group.length < 2) continue;
    const first = group[0]!;
    const portal = portalFor(first, portals);
    const members = portal ? group.filter((m) => portal.pages.includes(m.pageIndex) && markupInside(m, outlineOn(portal, m.pageIndex))) : [];
    const onPages = new Set(members.map((m) => m.pageIndex));
    // Two pasted on one page are two items, not two copies of one: those are judged one by one.
    if (!portal || members.length !== group.length || onPages.size !== members.length) continue;
    const item = placementsOf(first, portal);
    if (!item) continue;
    const link: PortalLink = { portalId: portal.id, linkId: newId() };
    for (const m of members) {
      grouped.add(m.id);
      out.set.set(m.id, { ...m, portalLink: link });
    }
    for (const page of portal.pages) {
      if (onPages.has(page)) continue;
      for (const piece of placedOn(item.pieces, portal, page) ?? []) {
        const copy = mirrorCopy(piece, page, newId(), link, at);
        out.set.set(copy.id, copy);
      }
    }
  }
  for (const { was, now } of changes) {
    if (now && !was) {
      if (grouped.has(now.id)) continue;
      // New: a carried-over link (paste, duplicate) is not a copy of anything here.
      const portal = portalFor(now, portals);
      const item = portal ? placementsOf(now, portal) : null;
      if (portal && item) {
        const link: PortalLink = { portalId: portal.id, linkId: newId() };
        out.set.set(now.id, { ...now, portalLink: link });
        for (const page of portal.pages) {
          if (page === now.pageIndex) continue;
          for (const piece of placedOn(item.pieces, portal, page) ?? []) {
            const copy = mirrorCopy(piece, page, newId(), linkFor(link, !item.inside), at);
            out.set.set(copy.id, copy);
          }
        }
      } else if (now.portalLink) out.set.set(now.id, unlinked(now));
      continue;
    }
    if (was && !now) {
      const link = was.portalLink?.linkId;
      const portal = liveIn(was);
      if (!link || !portal) continue;
      for (const other of byLink.get(link) ?? []) if (other.id !== was.id && !touched.has(other.id) && liveIn(other) === portal && mayEdit(other)) out.remove.add(other.id);
      continue;
    }
    if (!was || !now) continue;
    const link = now.portalLink?.linkId;
    if (!link || was.portalLink?.linkId !== link) continue;
    const portal = liveIn(was);
    if (!portal) continue;
    if (was.pageIndex !== now.pageIndex) {
      // Moved to another page: no longer one of the copies. It moves alone.
      out.set.set(now.id, unlinked(now));
      continue;
    }
    const patch = sharedPatch(was, now);
    if (!patch) continue;
    const reshaped = Object.keys(patch).some((k) => GEOMETRY_FIELDS.has(k));
    const others = (byLink.get(link) ?? []).filter((o) => o.id !== now.id && !out.remove.has(o.id) && liveIn(o) === portal);
    if (!reshaped) {
      for (const other of others) if (!touched.has(other.id) && mayEdit(other)) out.set.set(other.id, applyPatch(out.set.get(other.id) ?? other, patch, at));
      continue;
    }
    // A cut copy is the part of another inside the edge: reshaped by hand, it is a markup of its own.
    const item = was.portalLink?.clipped ? null : placementsOf(now, portal);
    // Moved out of the portal (wholly, or a box across its edge): it leaves; the others stay.
    if (!item) {
      out.set.set(now.id, unlinked(now));
      continue;
    }
    // Every other page gets the item placed and, crossing the edge, cut there.
    const l = now.portalLink!;
    for (const page of portal.pages) {
      const onPage = others.filter((o) => o.pageIndex === page);
      if (onPage.some((o) => touched.has(o.id) || !mayEdit(o))) continue;
      const targets = page === now.pageIndex ? [] : placedOn(item.pieces, portal, page);
      if (targets) fillPage(onPage, targets, !item.inside, l, page, newId, at, out);
    }
  }
  for (const id of out.remove) out.set.delete(id);
  return { set: [...out.set.values()], remove: [...out.remove] };
}

/**
 * What changing a portal's linked pages or alignment does to its copies (Portals…): each linked
 * item is copied onto a page newly linked (when it has no copy there yet), copies on a page no
 * longer linked become ordinary markups, and copies on a page aligned anew move to where the
 * drawing now sits. `was` unset is a new portal (nothing to change).
 */
export interface RelinkPlan {
  /** Markups to write: new copies, adopted local markups, moved copies and unlinked copies. */
  set: Markup[];
  /** Copies no longer needed (a cut copy whose piece is gone after aligning). */
  remove: string[];
  /** New copies made on newly linked pages. */
  copied: number;
  /** Local markups on a newly linked page that already matched an item, joined to it instead of copied. */
  adopted: number;
  /** Copies on unlinked pages that became ordinary markups. */
  unlinked: number;
  /** Copies moved because their page was aligned anew. */
  moved: number;
}

/** How close two points must be (page points) for a hand-drawn markup to count as the same as a mirrored one. */
const SAME_PLACE = 0.5;

/** How far apart two markups' points are at most (page points); Infinity when their point counts differ. */
function pointDistance(a: Markup, b: Markup): number {
  if (a.points.length !== b.points.length) return Infinity;
  let d = 0;
  a.points.forEach((p, i) => (d = Math.max(d, Math.abs(p[0] - b.points[i]![0]), Math.abs(p[1] - b.points[i]![1]))));
  return d;
}

/**
 * Whether a local markup already stands for a mirrored item: the same geometry (within half a
 * point) and every shared field the same (type, subject, label, text, layer, style, rotation,
 * assembly, columns...: all a copy would take from the item).
 */
export function sameItem(a: Markup, b: Markup): boolean {
  if (pointDistance(a, b) > SAME_PLACE) return false;
  const patch = sharedPatch({ ...a, points: b.points }, b);
  return patch === null;
}

const sameTransform = (a: readonly number[], b: readonly number[]) => a.every((v, i) => Math.abs(v - b[i]!) < 1e-9);

export function relinkPlan(was: Portal | undefined, now: Portal, markups: Iterable<Markup>, newId: () => string, at = Date.now(), mayEdit: (m: Markup) => boolean = () => true): RelinkPlan {
  const plan: RelinkPlan = { set: [], remove: [], copied: 0, adopted: 0, unlinked: 0, moved: 0 };
  if (!was) return plan;
  const added = now.pages.filter((p) => !was.pages.includes(p));
  const dropped = new Set(was.pages.filter((p) => !now.pages.includes(p)));
  const realigned = new Set(now.pages.filter((p) => was.pages.includes(p) && !sameTransform(pageTransform(was, p), pageTransform(now, p))));
  if (!added.length && !dropped.size && !realigned.size) return plan;
  const groups = new Map<string, Markup[]>();
  /** Unlinked markups on newly linked pages that could be adopted, by page. */
  const local = new Map<number, Markup[]>();
  for (const m of markups) {
    if (!m.portalLink) {
      if (added.includes(m.pageIndex) && mayEdit(m) && canMirror(m)) {
        const list = local.get(m.pageIndex);
        if (list) list.push(m);
        else local.set(m.pageIndex, [m]);
      }
      continue;
    }
    if (m.portalLink.portalId !== now.id) continue;
    if (dropped.has(m.pageIndex)) {
      // A copy this person may not edit is left as it is.
      if (!mayEdit(m)) continue;
      const { portalLink: _drop, ...rest } = m;
      plan.set.push({ ...(rest as Markup), modifiedAt: at });
      plan.unlinked++;
      continue;
    }
    if (!was.pages.includes(m.pageIndex)) continue;
    const list = groups.get(m.portalLink.linkId);
    if (list) list.push(m);
    else groups.set(m.portalLink.linkId, [m]);
  }
  const taken = new Set<string>();
  const out: Writes = { set: new Map(), remove: new Set() };
  for (const group of groups.values()) {
    // The item as drawn: a whole copy (not one cut at the edge), on the portal's own page if it can.
    const wholes = group.filter((m) => !m.portalLink!.clipped);
    const from = wholes.find((m) => m.pageIndex === now.sourcePage && !realigned.has(m.pageIndex)) ?? wholes.find((m) => !realigned.has(m.pageIndex)) ?? wholes[0];
    if (!from) continue;
    // Where it is in the portal's coordinates, by the alignment it was placed with.
    const whole = toPortalCoords(from, was);
    const item = whole ? piecesOf(whole, now) : null;
    if (!whole || !item) continue;
    const link = from.portalLink!;
    for (const page of realigned) {
      const onPage = group.filter((m) => m.pageIndex === page);
      if (!onPage.length || onPage.some((m) => !mayEdit(m))) continue;
      // The item's own page keeps it whole; the others hold what is inside the edge.
      const own = page === from.pageIndex;
      const targets = placedOn(own ? [whole] : item.pieces, now, page);
      if (!targets) continue;
      fillPage(onPage, targets, own ? false : !item.inside, link, page, newId, at, out);
      plan.moved += onPage.length;
    }
    for (const page of added) {
      if (group.some((m) => m.pageIndex === page)) continue;
      const targets = placedOn(item.pieces, now, page);
      if (!targets) continue;
      // The same item drawn there by hand already: it joins the item rather than being doubled.
      // The nearest of several matches.
      let match: Markup | undefined;
      if (item.inside) for (const m of local.get(page) ?? []) if (!taken.has(m.id) && sameItem(m, targets[0]!) && (!match || pointDistance(m, targets[0]!) < pointDistance(match, targets[0]!))) match = m;
      if (match) {
        taken.add(match.id);
        out.set.set(match.id, { ...match, portalLink: { portalId: link.portalId, linkId: link.linkId }, modifiedAt: at });
        plan.adopted++;
      } else {
        for (const t of targets) {
          const copy = mirrorCopy(t, page, newId(), linkFor(link, !item.inside), at);
          out.set.set(copy.id, copy);
          plan.copied++;
        }
      }
    }
  }
  for (const id of out.remove) out.set.delete(id);
  plan.set.push(...out.set.values());
  plan.remove = [...out.remove];
  return plan;
}

/**
 * Links that lead nowhere: markups whose portal is gone, or no longer links their page. They
 * become ordinary markups (returned without their link).
 */
export function orphanedLinks(markups: Iterable<Markup>, portals: readonly Portal[]): Markup[] {
  const byId = new Map(portals.map((p) => [p.id, p]));
  const out: Markup[] = [];
  for (const m of markups) {
    if (!m.portalLink) continue;
    const link = sanitizePortalLink(m.portalLink);
    if (link && byId.get(link.portalId)?.pages.includes(m.pageIndex)) continue;
    const { portalLink: _drop, ...rest } = m;
    out.push(rest as Markup);
  }
  return out;
}

/** The other copies of a linked markup (not itself). */
export function linkedCopies(m: Pick<Markup, 'id' | 'portalLink'>, markups: Iterable<Markup>): Markup[] {
  const link = m.portalLink?.linkId;
  if (!link) return [];
  const out: Markup[] = [];
  for (const o of markups) if (o.id !== m.id && o.portalLink?.linkId === link) out.push(o);
  return out;
}

/** Linked pages whose scale differs from the portal's own page (their quantities would not match). */
export function scaleMismatches(portal: Pick<Portal, 'pages' | 'sourcePage'>, scaleKey: (pageIndex: number) => string): number[] {
  const own = scaleKey(portal.sourcePage);
  return portal.pages.filter((p) => p !== portal.sourcePage && scaleKey(p) !== own);
}

// ---- Portals across documents -------------------------------------------------------------------

/**
 * A change to one mirrored item, passed to the other documents a portal links. `item` is in the
 * portal's coordinates: a whole copy (placed, and cut, on each of their pages) or, when only a cut
 * copy changed, one whose shared fields (not its shape) are taken; null when the item was deleted.
 */
export interface PortalPeerChange {
  portalId: string;
  linkId: string;
  item: Markup | null;
  whole: boolean;
}

/**
 * What a local edit (with its portal sync done) means for the other documents: each mirrored item
 * it touched, as it is now. A copy unlinked (moved out, Break Link) tells them nothing.
 * `changes`' `now` must be the markups as they are after the sync (with their new links).
 */
export function peerChangesFor(changes: readonly MarkupChange[], markups: Iterable<Markup>, portals: readonly Portal[]): PortalPeerChange[] {
  const shared = new Map(portals.filter((p) => p.peers?.length).map((p) => [p.id, p]));
  if (!shared.size) return [];
  const links = new Map<string, { portal: Portal; deleted: boolean; changed: Set<string> }>();
  for (const { was, now } of changes)
    for (const m of [was, now]) {
      const portal = m?.portalLink ? shared.get(m.portalLink.portalId) : undefined;
      if (!m || !portal) continue;
      const entry = links.get(m.portalLink!.linkId) ?? { portal, deleted: false, changed: new Set<string>() };
      entry.changed.add(m.id);
      if (was && !now) entry.deleted = true;
      links.set(m.portalLink!.linkId, entry);
    }
  if (!links.size) return [];
  const byLink = groupByLink(markups);
  const out: PortalPeerChange[] = [];
  for (const [linkId, { portal, deleted, changed }] of links) {
    const members = (byLink.get(linkId) ?? []).filter((m) => m.portalLink!.portalId === portal.id && portal.pages.includes(m.pageIndex));
    if (!members.length) {
      if (deleted) out.push({ portalId: portal.id, linkId, item: null, whole: false });
      continue;
    }
    const rep = members.find((m) => changed.has(m.id) && !m.portalLink!.clipped) ?? members.find((m) => !m.portalLink!.clipped) ?? members.find((m) => changed.has(m.id)) ?? members[0]!;
    const whole = !rep.portalLink!.clipped;
    const item = whole ? toPortalCoords(rep, portal) : rep;
    // A null item means "deleted" to the other documents: one that cannot be placed is not sent.
    if (item) out.push({ portalId: portal.id, linkId, item, whole });
  }
  return out;
}

/** How this document's copies follow changes made in another document the portal links. */
export function planPeerChanges(incoming: readonly PortalPeerChange[], markups: Iterable<Markup>, portals: readonly Portal[], newId: () => string, at = Date.now(), mayEdit: (m: Markup) => boolean = () => true): PortalSyncPlan {
  const out: Writes = { set: new Map(), remove: new Set() };
  const byLink = groupByLink(markups);
  const byId = new Map(portals.map((p) => [p.id, p]));
  for (const ch of incoming) {
    // Another document's file supplied this: a malformed change is ignored, not applied.
    if (!isId(ch.linkId) || (ch.item && !placeable(ch.item))) continue;
    const portal = byId.get(ch.portalId);
    if (!portal?.pages.length) continue;
    const members = (byLink.get(ch.linkId) ?? []).filter((m) => m.portalLink!.portalId === portal.id && portal.pages.includes(m.pageIndex));
    if (!ch.item) {
      for (const m of members) if (mayEdit(m)) out.remove.add(m.id);
      continue;
    }
    if (!ch.whole) {
      // Only a cut copy changed there: its shared fields, not its shape.
      for (const m of members) {
        if (!mayEdit(m)) continue;
        const patch = sharedPatch(m, ch.item);
        if (!patch) continue;
        for (const k of GEOMETRY_FIELDS) delete patch[k];
        if (Object.keys(patch).length) out.set.set(m.id, applyPatch(m, patch, at));
      }
      continue;
    }
    const item = piecesOf({ ...ch.item, pageIndex: -1 }, portal);
    const link: PortalLink = { portalId: portal.id, linkId: ch.linkId };
    for (const page of portal.pages) {
      const onPage = members.filter((m) => m.pageIndex === page);
      if (onPage.some((m) => !mayEdit(m))) continue;
      const targets = item ? placedOn(item.pieces, portal, page) : [];
      if (targets) fillPage(onPage, targets, !item?.inside, link, page, newId, at, out);
    }
  }
  for (const id of out.remove) out.set.delete(id);
  return { set: [...out.set.values()], remove: [...out.remove] };
}

/**
 * The portal with a page aligned to the drawing where it sits there: `onPage` maps points of the
 * reference page (the portal's own page, whose alignment is `reference`) to the same points on the
 * page. Null when it is not a usable alignment.
 */
export function withPageAligned(portal: Portal, page: number, onPage: readonly number[], reference: readonly number[] = pageTransform(portal, portal.sourcePage)): Portal | null {
  if (onPage.length !== 6 || !usableTransform(onPage) || reference.length !== 6 || !usableTransform(reference)) return null;
  const t = tidy(composeTransforms(onPage, reference));
  if (!isAlignment(t)) return null;
  const align: Record<string, PortalTransform> = { ...portal.align };
  if (isIdentity(t)) delete align[String(page)];
  else align[String(page)] = t;
  const next: Portal = { ...portal, align };
  if (!Object.keys(align).length) delete next.align;
  return next;
}

/** Two-point alignment: two features picked on the portal's page, and the same two on the page being aligned. */
export function alignedByPoints(portal: Portal, page: number, onSource: readonly [Point, Point], onPage: readonly [Point, Point]): Portal | null {
  const t = twoPointTransform(onSource, onPage);
  return t ? withPageAligned(portal, page, t) : null;
}

/**
 * A page's alignment after its drawing moved on the page; null when the result cannot be stored
 * (the move and what the page had already add up to no usable alignment).
 */
export function movedAlignment(portal: Pick<Portal, 'align'>, page: number, move: PortalTransform): PortalTransform | null {
  const t = tidy(composeTransforms(move, pageTransform(portal, page)));
  return isAlignment(t) ? t : null;
}

/** Linked pages whose drawing moved on the page (`moves`: page → how): their alignment follows it. */
export function realignedPortals(portals: readonly Portal[], moves: ReadonlyMap<number, PortalTransform>): Portal[] {
  return portals.map((p) => {
    if (!p.pages.some((i) => moves.has(i))) return p;
    const align: Record<string, PortalTransform> = { ...p.align };
    for (const i of p.pages) {
      const m = moves.get(i);
      const t = m && movedAlignment(p, i, m);
      if (!t) continue;
      if (isIdentity(t)) delete align[String(i)];
      else align[String(i)] = t;
    }
    const next: Portal = { ...p, align };
    if (!Object.keys(align).length) delete next.align;
    return next;
  });
}

/** How a page operation turns a page: a key that is the same for pages turned alike, and the turn itself. */
export interface PageTurns {
  /** Equal for two pages whose points the operation moves the same way ('' when not turned). */
  key: (page: number) => string;
  /** Where a point on the page (old index) ends up. */
  point: (page: number, p: Point) => Point;
}

/** The turn of a page as a transform, from where it sends three points. */
function turnTransform(turns: PageTurns, page: number): PortalTransform {
  const o = turns.point(page, [0, 0]);
  const x = turns.point(page, [1, 0]);
  const y = turns.point(page, [0, 1]);
  return [x[0] - o[0], x[1] - o[1], y[0] - o[0], y[1] - o[1], o[0], o[1]];
}

/**
 * Follows page operations: each linked page moves to its new index (`to` gives null for deleted
 * pages), and its alignment with it. With `turns`, a rotation turns the outline with its pages; a
 * linked page turned differently from the portal's page leaves the portal (its copies no longer
 * sit where the others do). A portal left linking nothing (one page, and no other document) is dropped.
 * The other documents hold the outline's coordinates too, so a portal with peers keeps them, and a
 * rotation goes into its pages' alignment instead.
 */
export function remapPortals(portals: readonly Portal[], to: (page: number) => number | null, turns?: PageTurns): Portal[] {
  return portals.flatMap((p) => {
    const kept = p.pages.filter((i) => to(i) !== null);
    // The portal's page, or (deleted) the linked page that comes first now.
    const ref = kept.includes(p.sourcePage) ? p.sourcePage : [...kept].sort((a, b) => to(a)! - to(b)!)[0];
    if (ref === undefined) return [];
    const alike = turns ? kept.filter((i) => turns.key(i) === turns.key(ref)) : kept;
    const pages = [...new Set(alike.map((i) => to(i)!))].sort((a, b) => a - b);
    if (!portalLinks({ pages, peers: p.peers })) return [];
    const turned = !!(turns && turns.key(ref));
    const rebased = turned && !p.peers?.length;
    const points = rebased ? p.points.map((pt): Point => { const [x, y] = turns!.point(ref, pt); return [x + 0, y + 0]; }) : p.points;
    // Each page's alignment follows it: R(page) ∘ T(page), then ∘ R(ref)⁻¹ when the outline turned.
    const back = rebased ? invertTransform(turnTransform(turns!, ref)) : null;
    // A turn with no inverse places nothing: the portal cannot follow it.
    if (rebased && !back) return [];
    const align: Record<string, PortalTransform> = {};
    for (const i of alike) {
      let t = pageTransform(p, i);
      if (turned) t = composeTransforms(turnTransform(turns!, i), t);
      if (back) t = composeTransforms(t, back);
      t = tidy(t);
      if (!isIdentity(t)) align[String(to(i)!)] = t;
    }
    const next: Portal = { ...p, points, pages, sourcePage: to(ref)! };
    if (Object.keys(align).length) next.align = align;
    else delete next.align;
    return [next];
  });
}

/**
 * Limits on what a file or a peer may hand over. More portals are left out; an id or document key
 * longer than `id`, or a coordinate (points, alignment offsets) past `coordinate`, is malformed.
 */
export const PORTAL_LIMITS = { portals: 200, points: 2000, pages: 5000, peers: 50, id: 100, coordinate: 1e7 } as const;

/** Finite, and not -0 (which JSON does not keep, so a saved file would not read back the same). */
const isNumber = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && !Object.is(n, -0);
const isCoordinate = (n: unknown): n is number => isNumber(n) && Math.abs(n) <= PORTAL_LIMITS.coordinate;
const isPoint = (v: unknown): v is Point => Array.isArray(v) && v.length === 2 && v.every(isCoordinate);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= PORTAL_LIMITS.id;
const isPageIndex = (n: unknown): n is number => isNumber(n) && Number.isSafeInteger(n) && n >= 0;
const shortText = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
/** A transform rounded for storing; `+ 0` turns a negative zero into 0. */
const tidy = (t: readonly number[]) => t.map((v) => Math.round(v * 1e9) / 1e9 + 0) as PortalTransform;

/**
 * Whether a page's alignment can be used: a usable transform (see portalGeometry) that only moves,
 * turns and scales alike in every direction (no shear or mirroring), of a sensible size.
 */
function isAlignment(v: unknown): v is PortalTransform {
  if (!Array.isArray(v) || v.length !== 6 || !v.every(isNumber) || !usableTransform(v)) return false;
  const [a, b, c, d, e, f] = v as PortalTransform;
  const k = transformScale(v);
  // Room for the rounding `tidy` does.
  const slack = 1e-6 * k + 2e-9;
  return k <= 1 / MIN_TRANSFORM_SCALE && isCoordinate(e) && isCoordinate(f) && Math.abs(a - d) <= slack && Math.abs(b + c) <= slack;
}

/** A markup from another document whose geometry can be placed. */
function placeable(m: Markup): boolean {
  const near = (p: unknown) => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number' && Math.abs(n) <= PORTAL_LIMITS.coordinate);
  const ring = (r: unknown) => Array.isArray(r) && r.every(near);
  // A curve is its two control points; null is a straight side.
  const curves = (l: unknown) => Array.isArray(l) && l.every((c) => c === null || (ring(c) && (c as unknown[]).length === 2));
  return (
    ring(m.points) &&
    (m.holes === undefined || (Array.isArray(m.holes) && m.holes.every(ring))) &&
    (m.curves === undefined || curves(m.curves)) &&
    (m.holeCurves === undefined || (Array.isArray(m.holeCurves) && m.holeCurves.every((h) => h === null || curves(h))))
  );
}

/** A markup's portal link as read from a file: both ids must be sound; null otherwise. */
export function sanitizePortalLink(raw: unknown): PortalLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const { portalId, linkId, clipped } = raw as Record<string, unknown>;
  if (!isId(portalId) || !isId(linkId)) return null;
  return clipped === true ? { portalId, linkId, clipped: true } : { portalId, linkId };
}

/** The markup with its portal link checked: a malformed one is removed, stray fields in it dropped. */
export function withSafeLink(m: Markup): Markup {
  if (m.portalLink === undefined) return m;
  const link = sanitizePortalLink(m.portalLink);
  const raw = m.portalLink as unknown as Record<string, unknown>;
  if (link && Object.keys(raw).length === Object.keys(link).length && raw.clipped === link.clipped) return m;
  const { portalLink: _drop, ...rest } = m;
  return link ? { ...(rest as Markup), portalLink: link } : (rest as Markup);
}

/**
 * Portals read from a file or a peer: anything malformed is left out. A portal is dropped for a bad
 * or repeated id, an outline with any bad corner, fewer than 3 or more than PORTAL_LIMITS.points
 * corners, more than PORTAL_LIMITS.pages pages, an `align` that is not an object, or when it links
 * nothing (fewer than two pages and no other document). A bad page index is dropped, as are (with
 * `pageCount`) pages past the document's end, and pages whose alignment is unusable: copies must not
 * be placed where the drawing is not. At most PORTAL_LIMITS.portals are kept. `keepUnlinked` keeps
 * an otherwise sound portal that links nothing, for telling that apart from a malformed one.
 */
export function sanitizePortals(raw: unknown, pageCount?: number, keepUnlinked = false): Portal[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Portal[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (out.length >= PORTAL_LIMITS.portals) break;
    if (!r || typeof r !== 'object') continue;
    const id = r.id;
    if (!isId(id) || seen.has(id)) continue;
    if (!Array.isArray(r.points) || r.points.length < 3 || r.points.length > PORTAL_LIMITS.points || !(r.points as unknown[]).every(isPoint)) continue;
    if (!Array.isArray(r.pages) || r.pages.length > PORTAL_LIMITS.pages) continue;
    if (r.align !== undefined && (!r.align || typeof r.align !== 'object' || Array.isArray(r.align))) continue;
    const given = (r.align ?? {}) as Record<string, unknown>;
    const align: Record<string, PortalTransform> = {};
    const pages = [...new Set((r.pages as unknown[]).filter((n): n is number => isPageIndex(n) && (pageCount === undefined || n < pageCount)))]
      .filter((page) => {
        const key = String(page);
        if (!Object.hasOwn(given, key)) return true;
        const t = given[key];
        if (!isAlignment(t)) return false;
        if (!isIdentity(t)) align[key] = [...t] as PortalTransform;
        return true;
      })
      .sort((a, b) => a - b);
    const doc = isId(r.doc) ? r.doc : '';
    const peers: PortalPeer[] = [];
    if (doc && Array.isArray(r.peers))
      for (const q of (r.peers as Record<string, unknown>[]).slice(0, PORTAL_LIMITS.peers)) {
        const key = q && typeof q === 'object' && isId(q.doc) ? q.doc : '';
        if (key && key !== doc && !peers.some((x) => x.doc === key)) peers.push({ doc: key, name: shortText(q.name, 300) });
      }
    if (!keepUnlinked && !portalLinks({ pages, peers })) continue;
    const sourcePage = isPageIndex(r.sourcePage) && pages.includes(r.sourcePage) ? r.sourcePage : pages[0]!;
    seen.add(id);
    const portal: Portal = { id, name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 200) : 'Portal', points: (r.points as Point[]).map((p) => [p[0], p[1]]), pages, sourcePage };
    if (Object.keys(align).length) portal.align = align;
    if (doc && peers.length) {
      portal.doc = doc;
      portal.peers = peers;
      if (isId(r.home) && r.home !== doc && peers.some((q) => q.doc === r.home)) portal.home = r.home;
    }
    out.push(portal);
  }
  return out;
}
